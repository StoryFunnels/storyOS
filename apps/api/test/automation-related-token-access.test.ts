import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call as rawCall, grant, joinAs, setRestricted } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { accessGrants, automationJobs, automations, memberships, notifications, records } from '../src/db/schema';
import { AutomationActionsService } from '../src/automations/actions.service';
import { AutomationsService } from '../src/automations/automations.service';
import { RecordsService } from '../src/records/records.service';

/**
 * Ticket #1429 — an automation token that reaches ACROSS a relation (`{Group}`, `{Group Tier}`, `{linked.Title}`) must read the related
 * record the way the rule's OWNER could read it, never the way the server can. Before this, the executor was handed the host record
 * projected for nobody, so every relation chip carried the related record's title whether or not the owner could open that database, and
 * the comment, the notification, the outbound request or the created record then showed it to people who could not open it either.
 *
 * Fixture (Pinewood fake data): Foundation (the host database, where the rules live) related to Groups. Both are RESTRICTED, so only a
 * grant gives anyone access, which is what lets a MEMBER (not only a guest) hold "can open Foundation, cannot open Groups".
 *
 * "Empty" is what an empty relation already renders (an em dash, or nothing for a lookup): the hidden case must be INDISTINGUISHABLE from
 * a record with no links at all, or the hiding would itself tell a reader there is something there.
 */
let app: NestFastifyApplication;
let db: Db;
let engine: AutomationsService;
let actions: AutomationActionsService;
let recordsService: RecordsService;
let admin: { token: string; email: string };
let wsId: string;
let spaceId: string;
let adminId: string;

const as = (token: string, method: string, url: string, payload?: unknown) => rawCall(app, token, method, url, payload);
const asAdmin = (method: string, url: string, payload?: unknown) => as(admin.token, method, url, payload);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  engine = app.get(AutomationsService);
  actions = app.get(AutomationActionsService);
  recordsService = app.get(RecordsService);
  admin = await signUpUser(app, 'Pinewood Admin');
  wsId = (await asAdmin('POST', '/workspaces', { name: 'Pinewood related token WS' })).json().id;
  spaceId = (await asAdmin('GET', `/workspaces/${wsId}/spaces`)).json()[0].id;
  adminId = (await asAdmin('GET', '/me')).json().id;
});

afterAll(async () => {
  await app?.close();
});

const GROUP_TITLE = 'CEDAR-GROUP-7731';
const GROUP_TIER = 'GOLD-TIER-7731';
const OTHER_GROUP_TITLE = 'BIRCH-GROUP-7731';
const FUND_TITLE = 'Pinewood Foundation Fund';

interface Fx {
  foundation: string;
  groups: string;
  notesField: string;
  notesApi: string;
  regionApi: string;
  relField: string;
  /** Foundation side relation field's api name (the `{Group}` token's key). */
  groupApi: string;
  tierApi: string;
}

/** Foundation (Notes, Region, Group, Group Tier lookup) related to Groups (Tier). `groupsSpace` puts Groups in its own RESTRICTED space instead. */
async function fixture(opts: { groupsInOwnSpace?: boolean } = {}): Promise<Fx & { groupsSpace: string }> {
  let groupsSpace = spaceId;
  if (opts.groupsInOwnSpace) {
    groupsSpace = (await asAdmin('POST', `/workspaces/${wsId}/spaces`, { name: `Groups space ${randomUUID()}` })).json().id as string;
    await setRestricted(app, admin.token, wsId, 'space', groupsSpace);
  }
  const foundation = (await asAdmin('POST', `/workspaces/${wsId}/databases`, { space_id: spaceId, name: `Foundation ${randomUUID()}` })).json().id as string;
  const groups = (await asAdmin('POST', `/workspaces/${wsId}/databases`, { space_id: groupsSpace, name: `Groups ${randomUUID()}` })).json().id as string;
  const notes = (await asAdmin('POST', `/workspaces/${wsId}/databases/${foundation}/fields`, { display_name: 'Notes', type: 'text', config: {} })).json();
  const region = (await asAdmin('POST', `/workspaces/${wsId}/databases/${foundation}/fields`, { display_name: 'Region', type: 'text', config: {} })).json();
  const tier = (await asAdmin('POST', `/workspaces/${wsId}/databases/${groups}/fields`, { display_name: 'Tier', type: 'text', config: {} })).json();
  const rel = (
    await asAdmin('POST', `/workspaces/${wsId}/relations`, { database_a_id: foundation, database_b_id: groups, cardinality: 'many_to_many', field_a_name: 'Group', field_b_name: 'Fund' })
  ).json();
  await asAdmin('POST', `/workspaces/${wsId}/databases/${foundation}/fields`, {
    display_name: 'Group Tier',
    type: 'lookup',
    config: { relation_field_id: rel.field_a.id, target_field_api_name: tier.apiName },
  });
  await setRestricted(app, admin.token, wsId, 'database', foundation);
  if (!opts.groupsInOwnSpace) await setRestricted(app, admin.token, wsId, 'database', groups);
  return {
    foundation,
    groups,
    groupsSpace,
    notesField: notes.id,
    notesApi: notes.apiName,
    regionApi: region.apiName,
    relField: rel.field_a.id,
    groupApi: rel.field_a.apiName ?? 'group',
    tierApi: tier.apiName,
  };
}

/** A member who can build rules on Foundation. `readGroups`: also holds a viewer grant on Groups. */
const owner = async (f: Fx & { groupsSpace: string }, name: string, readGroups: boolean): Promise<Person> => {
  const p = await joinAs(app, admin.token, wsId, name, 'member', [{ database_id: f.foundation, role: 'creator' }]);
  if (readGroups) {
    if (f.groupsSpace !== spaceId) await grant(app, admin.token, wsId, p.id, { space_id: f.groupsSpace }, 'viewer');
    else await grant(app, admin.token, wsId, p.id, { database_id: f.groups }, 'viewer');
  }
  return p;
};

/** A Foundation fund linked to a Cedar group (Tier set), and an UNLINKED fund for the "no links at all" comparison. */
async function seed(f: Fx) {
  const group = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.groups}/records`, { values: { name: GROUP_TITLE, [f.tierApi]: GROUP_TIER } })).json().id as string;
  const linked = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records`, { values: { name: FUND_TITLE, [f.regionApi]: 'north' } })).json().id as string;
  const unlinked = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records`, { values: { name: `${FUND_TITLE} (no group)`, [f.regionApi]: 'north' } })).json().id as string;
  const l = await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records/${linked}/links/${f.relField}`, { record_ids: [group] });
  expect(l.statusCode, l.body).toBe(201);
  return { group, linked, unlinked };
}

async function newRule(person: Person | 'admin', f: Fx, actionList: unknown[], trigger: unknown = { type: 'record_updated', field_id: f.notesField }) {
  const send = person === 'admin' ? asAdmin : (m: string, u: string, p?: unknown) => as(person.token, m, u, p);
  const res = await send('POST', `/workspaces/${wsId}/databases/${f.foundation}/automations`, { name: `Rule ${randomUUID()}`, trigger, actions: actionList });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string };
}

/** Touch Notes so a record_updated rule fires, then wait for the run to leave 'running'. */
async function fire(f: Fx, recordId: string) {
  const res = await asAdmin('PATCH', `/workspaces/${wsId}/databases/${f.foundation}/records/${recordId}`, { values: { [f.notesApi]: randomUUID() } });
  expect(res.statusCode, res.body).toBeLessThan(300);
  await engine.settle(recordId);
  await wait(60);
}

const commentTexts = async (f: Fx, recordId: string): Promise<string[]> =>
  ((await asAdmin('GET', `/workspaces/${wsId}/databases/${f.foundation}/records/${recordId}/comments`)).json().data as Array<{ body: Array<{ text?: string }> }>)
    .map((c) => c.body.map((b) => b.text ?? '').join(''));

const TEMPLATE = 'G=[{Group}] T=[{Group Tier}] R=[{Region}] N=[{title}]';

describe('a related record the rule owner cannot read renders empty in a comment (ticket #1429)', () => {
  it('owner without access to Groups: no title, no looked-up value; the own-database tokens still render; looks the same as a record with no group', async () => {
    const f = await fixture();
    const { linked, unlinked } = await seed(f);
    const person = await owner(f, 'Owner no groups', false);
    await newRule(person, f, [{ type: 'add_comment', body_template: TEMPLATE }]);

    await fire(f, linked);
    await fire(f, unlinked);
    const [hidden] = await commentTexts(f, linked);
    const [none] = await commentTexts(f, unlinked);

    if (hidden === undefined) throw new Error('the rule did not comment on the linked record');
    if (none === undefined) throw new Error('the rule did not comment on the unlinked record');
    expect(hidden).not.toContain(GROUP_TITLE);
    expect(hidden).not.toContain(GROUP_TIER);
    // What must be KEPT: the record's own tokens.
    expect(hidden).toContain('R=[north]');
    expect(hidden).toContain(`N=[${FUND_TITLE}]`);
    // No oracle: hidden reads exactly like "no group linked" (only the record's own title differs).
    expect(hidden.replace(FUND_TITLE, 'X')).toBe(none.replace(`${FUND_TITLE} (no group)`, 'X'));
  });

  it('owner WITH access to Groups: the title and the looked-up value still show (what the fix must keep)', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Owner reads groups', true);
    await newRule(person, f, [{ type: 'add_comment', body_template: TEMPLATE }]);
    await fire(f, linked);
    const [text] = await commentTexts(f, linked);
    expect(text).toContain(`G=[${GROUP_TITLE}]`);
    expect(text).toContain(`T=[${GROUP_TIER}]`);
  });

  it('a rule an ADMIN owns reads every group (admins read everything; unchanged)', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    await newRule('admin', f, [{ type: 'add_comment', body_template: TEMPLATE }]);
    await fire(f, linked);
    const [text] = await commentTexts(f, linked);
    expect(text).toContain(`G=[${GROUP_TITLE}]`);
    expect(text).toContain(`T=[${GROUP_TIER}]`);
  });

  it('an owner who LATER loses Groups gets empty from the next run on, and one who is given it back reads it again', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Owner demoted later', true);
    await newRule(person, f, [{ type: 'add_comment', body_template: TEMPLATE }]);

    await fire(f, linked);
    expect((await commentTexts(f, linked))[0]).toContain(GROUP_TITLE); // positive control

    await db.delete(accessGrants).where(and(eq(accessGrants.userId, person.id), eq(accessGrants.databaseId, f.groups)));
    await fire(f, linked);
    const afterLoss = await commentTexts(f, linked);
    expect(afterLoss).toHaveLength(2);
    expect(afterLoss.filter((t) => t.includes(GROUP_TITLE))).toHaveLength(1); // only the first, pre-demotion comment
    expect(afterLoss.filter((t) => t.includes(GROUP_TIER))).toHaveLength(1);

    await grant(app, admin.token, wsId, person.id, { database_id: f.groups }, 'viewer');
    await fire(f, linked);
    expect((await commentTexts(f, linked)).filter((t) => t.includes(GROUP_TITLE))).toHaveLength(2);
  });

  it('a Groups database inside a RESTRICTED SPACE the owner is not in is hidden too (space-level, not only database-level)', async () => {
    const f = await fixture({ groupsInOwnSpace: true });
    const { linked } = await seed(f);
    const person = await owner(f, 'Owner outside groups space', false);
    await newRule(person, f, [{ type: 'add_comment', body_template: TEMPLATE }]);
    await fire(f, linked);
    const [text] = await commentTexts(f, linked);
    expect(text).toBeTruthy();
    expect(text).not.toContain(GROUP_TITLE);
    expect(text).not.toContain(GROUP_TIER);

    const inSpace = await owner(f, 'Owner inside groups space', true);
    await newRule(inSpace, f, [{ type: 'add_comment', body_template: `IN ${TEMPLATE}` }]);
    await fire(f, linked);
    expect((await commentTexts(f, linked)).some((t) => t.startsWith('IN ') && t.includes(GROUP_TITLE))).toBe(true);
  });
});

describe('every other place a token is rendered reads through the owner too (ticket #1429)', () => {
  it('notify_user: the notification snippet holds no hidden title, and shows it for an owner who can read the group', async () => {
    for (const reads of [false, true]) {
      const f = await fixture();
      const { linked } = await seed(f);
      const person = await owner(f, `Notifier ${reads}`, reads);
      await newRule(person, f, [{ type: 'notify_user', user: `@member:${adminId}`, message: 'Fund in [{Group}] tier [{Group Tier}]' }]);
      await fire(f, linked);
      const rows = await db.select().from(notifications).where(and(eq(notifications.userId, adminId), eq(notifications.recordId, linked)));
      const snippets = rows.map((r) => r.snippet ?? '').filter((s) => s.includes('Fund in'));
      expect(snippets.length, 'the notification was sent').toBeGreaterThan(0);
      for (const s of snippets) {
        if (reads) expect(s).toContain(GROUP_TITLE);
        else {
          expect(s).not.toContain(GROUP_TITLE);
          expect(s).not.toContain(GROUP_TIER);
        }
      }
    }
  });

  it('create_record: a related title in a value of the created record is not copied when the owner cannot read it', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Creator no groups', false);
    // Foundation -> Foundation: the created record's NAME is built from the related group's title.
    const marker = `Mirror ${randomUUID()}`;
    await newRule(person, f, [{ type: 'create_record', database_id: f.foundation, values: { name: `${marker} of {Group}` } }]);
    await fire(f, linked);
    const made = (await db.select({ title: records.title }).from(records).where(eq(records.databaseId, f.foundation))).map((r) => r.title).filter((t) => t.startsWith(marker));
    expect(made.length, 'the record was created').toBe(1);
    expect(made[0]).not.toContain(GROUP_TITLE);
  });

  it('http_request: the url and body queued for the outside world carry no hidden title', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Requester no groups', false);
    const rule = await newRule(person, f, [
      { type: 'http_request', method: 'POST', url: 'https://example.invalid/hook?g={Group}', body_template: '{"group":"{Group}","tier":"{Group Tier}","region":"{Region}"}', require_approval: false },
    ]);
    await fire(f, linked);
    const jobs = await db.select().from(automationJobs).where(eq(automationJobs.ruleId, rule.id));
    expect(jobs.length, 'the request was queued').toBe(1);
    const text = JSON.stringify(jobs[0]!.payload);
    expect(text).not.toContain(GROUP_TITLE);
    expect(text).not.toContain(GROUP_TIER);
    expect(text).toContain('north');
  });

  it('a test request is rendered as the person testing it, so it does not carry the hidden chip either', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Webhook no groups', false);
    const record = await recordsService.get(f.foundation, linked);
    expect(JSON.stringify(record.values)).toContain(GROUP_TITLE); // the un-narrowed projection DOES carry it: that is the thing under test
    const ctx = { workspaceId: wsId, databaseId: f.foundation, record, actorId: person.id, ruleId: randomUUID() };
    const rendered = await actions.renderForTest(f.foundation, { type: 'http_request', method: 'POST', url: 'https://example.invalid/x?g={Group}' } as never, ctx);
    expect(JSON.stringify(rendered)).not.toContain(GROUP_TITLE);
  });

  it('a button press runs as the PRESSER: a presser who cannot read Groups gets empty, one who can gets the title', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const button = (
      await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/fields`, {
        display_name: 'Announce',
        type: 'button',
        config: { actions: [{ type: 'add_comment', body_template: 'PRESSED {Group}/{Group Tier}' }] },
      })
    ).json().id as string;
    const blind = await joinAs(app, admin.token, wsId, 'Presser blind', 'member', [{ database_id: f.foundation, role: 'editor' }]);
    const sighted = await joinAs(app, admin.token, wsId, 'Presser sighted', 'member', [
      { database_id: f.foundation, role: 'editor' },
      { database_id: f.groups, role: 'viewer' },
    ]);
    for (const p of [blind, sighted]) {
      const res = await as(p.token, 'POST', `/workspaces/${wsId}/databases/${f.foundation}/records/${linked}/buttons/${button}/press`);
      expect(res.statusCode, res.body).toBeLessThan(300);
    }
    const texts = (await commentTexts(f, linked)).filter((t) => t.startsWith('PRESSED'));
    expect(texts).toHaveLength(2);
    expect(texts.filter((t) => t.includes(GROUP_TITLE))).toHaveLength(1);
    expect(texts.filter((t) => t.includes(GROUP_TIER))).toHaveLength(1);
  });
});

describe('nobody at all (ticket #1429)', () => {
  it('a record read for NO member shows nothing across a relation: not the chip, not the lookup built from it', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const full = await recordsService.get(f.foundation, linked);
    expect(JSON.stringify(full.values)).toContain(GROUP_TITLE);
    expect(JSON.stringify(full.values)).toContain(GROUP_TIER);
    const none = await recordsService.getForReader(f.foundation, linked, null);
    expect(JSON.stringify(none.values)).not.toContain(GROUP_TITLE);
    expect(JSON.stringify(none.values)).not.toContain(GROUP_TIER);
    expect(JSON.stringify(none.computed_values ?? {})).not.toContain(GROUP_TIER);
    expect(none.values[f.regionApi]).toBe('north');
    expect(await recordsService.canReadRecord(null, f.foundation, linked)).toBe(false);
  });
});

describe('{linked.…} on a record_linked trigger (ticket #1429)', () => {
  it('the linked record in a database the owner cannot read renders empty; one they can read renders as before', async () => {
    for (const reads of [false, true]) {
      const f = await fixture();
      const person = await owner(f, `Linker ${reads}`, reads);
      await newRule(person, f, [{ type: 'add_comment', body_template: 'LINKED [{linked.Title}] tier [{linked.Tier}]' }], {
        type: 'record_linked',
        relation_field_id: f.relField,
      });
      const group = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.groups}/records`, { values: { name: GROUP_TITLE, [f.tierApi]: GROUP_TIER } })).json().id as string;
      const fund = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records`, { values: { name: FUND_TITLE } })).json().id as string;
      const l = await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records/${fund}/links/${f.relField}`, { record_ids: [group] });
      expect(l.statusCode, l.body).toBe(201);
      await engine.settle(fund);
      await wait(80);
      const texts = (await commentTexts(f, fund)).filter((t) => t.startsWith('LINKED'));
      expect(texts, 'the rule ran').toHaveLength(1);
      if (reads) expect(texts[0]).toBe(`LINKED [${GROUP_TITLE}] tier [${GROUP_TIER}]`);
      else expect(texts[0]).toBe('LINKED [—] tier [—]');
    }
  });
});

describe('partial access: a guest who may read ONE of two linked groups (ticket #1429)', () => {
  it('only the readable group shows, through the executor, exactly as the record read route would show it', async () => {
    const f = await fixture();
    const readable = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.groups}/records`, { values: { name: GROUP_TITLE, [f.tierApi]: GROUP_TIER } })).json().id as string;
    const hidden = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.groups}/records`, { values: { name: OTHER_GROUP_TITLE } })).json().id as string;
    const fund = (await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records`, { values: { name: FUND_TITLE } })).json().id as string;
    const l = await asAdmin('POST', `/workspaces/${wsId}/databases/${f.foundation}/records/${fund}/links/${f.relField}`, { record_ids: [readable, hidden] });
    expect(l.statusCode, l.body).toBe(201);

    const guest = await joinAs(app, admin.token, wsId, 'Partial guest', 'guest', [{ database_id: f.foundation, role: 'creator' }]);
    const [m] = await db.select().from(memberships).where(and(eq(memberships.userId, guest.id), eq(memberships.workspaceId, wsId)));
    expect(m!.role).toBe('guest');
    await db.insert(accessGrants).values({ workspaceId: wsId, userId: guest.id, recordId: readable, role: 'viewer' });

    // What the guest's own read route shows is the yardstick.
    const viaRoute = (await as(guest.token, 'GET', `/workspaces/${wsId}/databases/${f.foundation}/records/${fund}`)).json().values[f.groupApi] as Array<{ title: string }>;
    expect(viaRoute.map((c) => c.title)).toEqual([GROUP_TITLE]);

    const record = await recordsService.get(f.foundation, fund);
    const effects = await actions.execute([{ type: 'add_comment', body_template: 'G=[{Group}]' }], { workspaceId: wsId, databaseId: f.foundation, record, actorId: guest.id });
    expect(effects[0]!.type).toBe('add_comment');
    const text = (await commentTexts(f, fund)).find((t) => t.startsWith('G='))!;
    expect(text).toContain(GROUP_TITLE);
    expect(text).not.toContain(OTHER_GROUP_TITLE);
  });
});

describe('what must not change (ticket #1429)', () => {
  it('a rule with no relation token, and a record with no links, behave exactly as before', async () => {
    const f = await fixture();
    const { unlinked } = await seed(f);
    const person = await owner(f, 'Owner plain', false);
    await newRule(person, f, [{ type: 'add_comment', body_template: 'plain R=[{Region}] N=[{title}]' }]);
    await fire(f, unlinked);
    expect(await commentTexts(f, unlinked)).toEqual([`plain R=[north] N=[${FUND_TITLE} (no group)]`]);
  });

  it('an owner who has LEFT the workspace is still refused outright (ticket #1353), not rendered empty', async () => {
    const f = await fixture();
    const { linked } = await seed(f);
    const person = await owner(f, 'Owner who leaves', true);
    const rule = await newRule(person, f, [{ type: 'add_comment', body_template: TEMPLATE }]);
    await db.delete(memberships).where(and(eq(memberships.userId, person.id), eq(memberships.workspaceId, wsId)));
    await fire(f, linked);
    expect(await commentTexts(f, linked)).toHaveLength(0);
    const [row] = await db.select().from(automations).where(eq(automations.id, rule.id));
    expect(row!.failureStreak).toBeGreaterThanOrEqual(1);
  });
});
