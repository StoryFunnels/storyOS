import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call } from './helpers/members';
import { connectTestDb } from './helpers/db';
import { DomainEventsService } from '../src/events/domain-events.service';
import type { DomainEvent } from '../src/events/domain-events.service';
import { LinearDuplicateStateSubscriber, duplicateRoleOf, explicitlyStoryosOwned, isLinkWrite, newDuplicates } from '../src/integrations/linear-duplicate-state';

/**
 * Ticket #1387 - in a team StoryOS owns, linking "Duplicate of" moves the issue to the team's Duplicate state; unlinking does not move
 * it back; a team still mirrored from Linear (or a database that is no mirror) moves nothing. One test per branch.
 *
 * Every negative asserts on the subscriber's OWN answer for the captured event (`handle()` returns the ids it moved), not on "the state
 * had not changed yet", so a hook that is merely slow cannot pass as a hook that is correctly silent. Linear is never contacted.
 */
const { db: rawDb } = connectTestDb();
let app: NestFastifyApplication;
let admin: { token: string };
let ws: string;
let space: string;
let subscriber: LinearDuplicateStateSubscriber;
const captured: DomainEvent[] = [];

interface Team { db: string; state: string; opts: Record<string, string>; dupOf: string; dups: string; blocks: string }
let eng: Team;
let plain: Team;
let noDup: Team;

const adm = (m: string, u: string, p?: unknown) => call(app, admin.token, m, u, p);
const setLinear = (entry: unknown) =>
  rawDb.execute(sql`UPDATE workspaces SET settings = jsonb_set(coalesce(settings, '{}'::jsonb), '{linear}', ${JSON.stringify(entry)}::jsonb) WHERE id = ${ws}`);
const own = (owner: unknown) => ({ team_keys: ['ENG'], team_spaces: { ENG: { space_id: space } }, team_ownership: { ENG: { owner, changed_at: '2026-12-01T00:00:00.000Z', changed_by: 'u' } } });
const stamp = (fieldId: string, role: string) => rawDb.execute(sql`UPDATE fields SET config = config || ${JSON.stringify({ linear_relation: role })}::jsonb WHERE id = ${fieldId}`);

async function mkTeam(name: string, withLinearId: boolean, duplicateOption: boolean): Promise<Team> {
  const id = (await adm('POST', `/workspaces/${ws}/databases`, { space_id: space, name })).json().id as string;
  if (withLinearId) expect((await adm('POST', `/workspaces/${ws}/databases/${id}/fields`, { display_name: 'Linear ID', type: 'text', config: {} })).statusCode).toBe(201);
  const options = [{ label: 'Todo' }, { label: 'Done' }, ...(duplicateOption ? [{ label: 'Duplicate', category: 'canceled' }] : [])];
  const f = (await adm('POST', `/workspaces/${ws}/databases/${id}/fields`, { display_name: 'State', type: 'select', config: {}, options })).json();
  const rel = async (cardinality: string, a: string, b: string, roleA: string, roleB: string) => {
    const r = await adm('POST', `/workspaces/${ws}/relations`, { database_a_id: id, database_b_id: id, cardinality, field_a_name: a, field_b_name: b });
    expect(r.statusCode, r.body).toBe(201);
    const body = r.json();
    await stamp(body.field_a.id, roleA);
    await stamp(body.field_b.id, roleB);
    return [body.field_a.api_name as string, body.field_b.api_name as string] as const;
  };
  const [dupOf, dups] = await rel('one_to_many', 'Duplicate of', 'Duplicates', 'duplicate_of', 'duplicates');
  const [blocks] = await rel('many_to_many', 'Blocks', 'Blocked by', 'blocks', 'blocked_by');
  return { db: id, state: f.apiName as string, opts: Object.fromEntries(f.options.map((o: { label: string; id: string }) => [o.label, o.id])), dupOf, dups, blocks };
}

const mkIssue = async (t: Team, title: string) => ((await adm('POST', `/workspaces/${ws}/databases/${t.db}/records`, { values: { name: title, [t.state]: t.opts['Todo'] } })).json().id as string);
const stateOf = async (t: Team, id: string) => (await adm('GET', `/workspaces/${ws}/databases/${t.db}/records/${id}`)).json().values[t.state] as string | undefined;
const linkUrl = (t: Team, rec: string, apiName: string) => `/workspaces/${ws}/databases/${t.db}/records/${rec}/links/${apiName}`;
/** The subscriber's own answer for every link-write event since `from`: the ids it moved. */
async function handled(from: number): Promise<string[]> {
  const moved: string[] = [];
  for (const e of captured.slice(from).filter(isLinkWrite)) moved.push(...(await subscriber.handle(e)));
  return moved;
}

beforeAll(async () => {
  app = await createTestApp();
  admin = await signUpUser(app, 'Duplicate State Admin');
  ws = (await adm('POST', '/workspaces', { name: 'Duplicate State WS' })).json().id;
  space = (await adm('GET', `/workspaces/${ws}/spaces`)).json()[0].id as string;
  eng = await mkTeam('Issues', true, true);
  plain = await mkTeam('Notes', false, true);
  noDup = await mkTeam('Bare Issues', true, false);
  subscriber = app.get(LinearDuplicateStateSubscriber);
  app.get(DomainEventsService).subscribe((e) => captured.push(e));
  await setLinear(own('storyos'));
}, 120_000);
afterAll(async () => { await app.close(); });

describe('the pure parts', () => {
  it('only the two duplicate roles are duplicate links', () => {
    expect(duplicateRoleOf({ linear_relation: 'duplicate_of' })).toBe('duplicate_of');
    expect(duplicateRoleOf({ linear_relation: 'duplicates' })).toBe('duplicates');
    for (const config of [{ linear_relation: 'blocks' }, { linear_relation: 'related' }, {}, null, undefined]) expect(duplicateRoleOf(config)).toBeNull();
  });

  it('"Duplicate of" makes the record itself the duplicate; "Duplicates" makes the records on the other end the duplicates', () => {
    const link = { otherDatabaseId: 'd', otherRecordIds: ['a', 'b'] };
    expect(newDuplicates('duplicate_of', 'me', 'd', link)).toEqual([{ databaseId: 'd', recordId: 'me' }]);
    expect(newDuplicates('duplicates', 'me', 'd', link)).toEqual([{ databaseId: 'd', recordId: 'a' }, { databaseId: 'd', recordId: 'b' }]);
  });

  it('only a link being written counts: not an unlink, not a mixed set, not an import run', () => {
    const linkedRelations = [{ relationId: 'r', fieldId: 'f', otherDatabaseId: 'd', otherRecordIds: ['x'] }];
    expect(isLinkWrite({ type: 'record_linked', linkDirection: 'link', linkedRelations })).toBe(true);
    expect(isLinkWrite({ type: 'record_created', linkedRelations })).toBe(true);
    expect(isLinkWrite({ type: 'record_linked', linkDirection: 'unlink', linkedRelations })).toBe(false);
    expect(isLinkWrite({ type: 'record_linked', linkedRelations })).toBe(false);
    expect(isLinkWrite({ type: 'record_updated', linkedRelations })).toBe(false);
    expect(isLinkWrite({ type: 'record_linked', linkDirection: 'link', linkedRelations, importRun: 'incremental' as never })).toBe(false);
  });

  it('a damaged ownership entry is NOT StoryOS-owned here, though the shared reader would call it storyos', () => {
    expect(explicitlyStoryosOwned({ team_ownership: { ENG: { owner: 'storyos' } as never } }, 'eng')).toBe(true);
    for (const entry of [{ owner: 'linear' }, { owner: 'bogus' }, {}, null, 'storyos']) expect(explicitlyStoryosOwned({ team_ownership: { ENG: entry as never } }, 'ENG')).toBe(false);
    expect(explicitlyStoryosOwned({}, 'ENG')).toBe(false);
    expect(explicitlyStoryosOwned(null, 'ENG')).toBe(false);
  });
});

describe('a team StoryOS owns', () => {
  it('linking "Duplicate of" through the Links API moves the issue to Duplicate', async () => {
    await setLinear(own('storyos'));
    const original = await mkIssue(eng, 'Pinewood: kiln door sticks');
    const copy = await mkIssue(eng, 'Pinewood: kiln door jams');
    const from = captured.length;
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    await vi.waitFor(async () => expect(await stateOf(eng, copy)).toBe(eng.opts['Duplicate']));
    expect(await stateOf(eng, original), 'the original is left where it was').toBe(eng.opts['Todo']);
    expect(await handled(from), 'already there: nothing more to move').toEqual([]);
  });

  it('setting "Duplicates" on the original moves the issue on the OTHER end', async () => {
    const original = await mkIssue(eng, 'Pinewood: lathe belt squeals');
    const copy = await mkIssue(eng, 'Pinewood: lathe belt noise');
    expect((await adm('POST', linkUrl(eng, original, eng.dups), { record_ids: [copy] })).statusCode).toBe(201);
    await vi.waitFor(async () => expect(await stateOf(eng, copy)).toBe(eng.opts['Duplicate']));
    expect(await stateOf(eng, original)).toBe(eng.opts['Todo']);
  });

  it('a relation set inline on a record update moves it too', async () => {
    const original = await mkIssue(eng, 'Pinewood: planer jams');
    const copy = await mkIssue(eng, 'Pinewood: planer stalls');
    expect((await adm('PATCH', `/workspaces/${ws}/databases/${eng.db}/records/${copy}`, { values: { [eng.dupOf]: [original] } })).statusCode).toBe(200);
    await vi.waitFor(async () => expect(await stateOf(eng, copy)).toBe(eng.opts['Duplicate']));
  });

  it('a record created already marked a duplicate lands in Duplicate', async () => {
    const original = await mkIssue(eng, 'Pinewood: bandsaw drifts');
    const res = await adm('POST', `/workspaces/${ws}/databases/${eng.db}/records`, { values: { name: 'Pinewood: bandsaw wanders', [eng.state]: eng.opts['Todo'], [eng.dupOf]: [original] } });
    expect(res.statusCode, res.body).toBe(201);
    await vi.waitFor(async () => expect(await stateOf(eng, res.json().id)).toBe(eng.opts['Duplicate']));
  });

  it('unlinking does NOT move it back', async () => {
    const original = await mkIssue(eng, 'Pinewood: drill press wobbles');
    const copy = await mkIssue(eng, 'Pinewood: drill press shakes');
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    await vi.waitFor(async () => expect(await stateOf(eng, copy)).toBe(eng.opts['Duplicate']));
    // A person decides it is a real issue after all and puts it in Done, then drops the link.
    expect((await adm('PATCH', `/workspaces/${ws}/databases/${eng.db}/records/${copy}`, { values: { [eng.state]: eng.opts['Done'] } })).statusCode).toBe(200);
    const from = captured.length;
    expect((await adm('DELETE', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(200);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(eng, copy)).toBe(eng.opts['Done']);
  });

  it('a link that is not a duplicate link moves nothing', async () => {
    const a = await mkIssue(eng, 'Pinewood: sander clogs');
    const b = await mkIssue(eng, 'Pinewood: dust bag tears');
    const from = captured.length;
    expect((await adm('POST', linkUrl(eng, a, eng.blocks), { record_ids: [b] })).statusCode).toBe(201);
    expect(captured.slice(from).some(isLinkWrite), 'a link write really happened').toBe(true);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(eng, a)).toBe(eng.opts['Todo']);
    expect(await stateOf(eng, b)).toBe(eng.opts['Todo']);
  });

  it('the move is attributed to the member who linked, badged as a rule, not typed by them', async () => {
    const original = await mkIssue(eng, 'Pinewood: router bit chips');
    const copy = await mkIssue(eng, 'Pinewood: router bit snaps');
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    await vi.waitFor(async () => expect(await stateOf(eng, copy)).toBe(eng.opts['Duplicate']));
    const rows = await rawDb.execute(sql`SELECT source, actor_user_id FROM record_field_changes WHERE record_id = ${copy} ORDER BY created_at DESC LIMIT 1`);
    const row = (rows as unknown as { rows?: Array<{ source: string; actor_user_id: string | null }> }).rows?.[0] ?? (rows as unknown as Array<{ source: string; actor_user_id: string | null }>)[0];
    expect(row?.source).toBe('automation');
    expect(row?.actor_user_id, 'a member, never an agent identity').toBeTruthy();
  });
});

describe('where nothing moves', () => {
  it('a team still in the linear state: the link is written and the issue stays put', async () => {
    await setLinear(own('linear'));
    const original = await mkIssue(eng, 'Pinewood: jointer fence slips');
    const copy = await mkIssue(eng, 'Pinewood: jointer fence creeps');
    const from = captured.length;
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    expect(captured.slice(from).some(isLinkWrite), 'the link really was written').toBe(true);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(eng, copy)).toBe(eng.opts['Todo']);
  });

  it('a team with NO ownership entry reads as linear: nothing moves', async () => {
    await setLinear({ team_keys: ['ENG'], team_spaces: { ENG: { space_id: space } } });
    const original = await mkIssue(eng, 'Pinewood: tablesaw fence drifts');
    const copy = await mkIssue(eng, 'Pinewood: tablesaw fence moves');
    const from = captured.length;
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(eng, copy)).toBe(eng.opts['Todo']);
  });

  it('a DAMAGED ownership entry is not "StoryOS owns it": nothing moves', async () => {
    await setLinear(own('bogus'));
    const original = await mkIssue(eng, 'Pinewood: chisel set rusts');
    const copy = await mkIssue(eng, 'Pinewood: chisels rust');
    const from = captured.length;
    expect((await adm('POST', linkUrl(eng, copy, eng.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(eng, copy)).toBe(eng.opts['Todo']);
  });

  it('a database that is not a Linear mirror is not touched, whatever the ownership says', async () => {
    await setLinear(own('storyos'));
    const original = await mkIssue(plain, 'Pinewood note: order glue');
    const copy = await mkIssue(plain, 'Pinewood note: buy glue');
    const from = captured.length;
    expect((await adm('POST', linkUrl(plain, copy, plain.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(plain, copy)).toBe(plain.opts['Todo']);
  });

  it('a team with no Duplicate option: the link is written, the issue stays, nothing throws', async () => {
    // A second mirrored database in the same (storyos-owned) team has no Duplicate state to move to.
    const original = await mkIssue(noDup, 'Pinewood: clamp slips');
    const copy = await mkIssue(noDup, 'Pinewood: clamp loosens');
    const from = captured.length;
    expect((await adm('POST', linkUrl(noDup, copy, noDup.dupOf), { record_ids: [original] })).statusCode).toBe(201);
    expect(await handled(from)).toEqual([]);
    expect(await stateOf(noDup, copy)).toBe(noDup.opts['Todo']);
  });
});
