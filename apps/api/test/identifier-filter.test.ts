import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';

/**
 * Ticket #1479 — filtering by identifier finds EVERY record of a prefixed database, however it was created.
 *
 * Linear-imported issues carry ISSUE-n in an ordinary text field named `identifier`; records created in StoryOS never had it, so a
 * filter on `identifier` found the old ones and silently missed the new. The filter now answers from the record's built-in identifier
 * (prefix + number), the one value that cannot drift. Pinewood-style fake data throughout.
 *
 * The issues database is built with the REAL shape of an imported Engineering board — every field type the import creates, not the
 * first few — because a fixture that is a prefix of reality passes for exactly the cases it omits.
 */
let app: NestFastifyApplication;
let owner: { token: string; email: string };
let ws: string, space: string;
let issuesDb: string, plainDb: string, bareDb: string, noFieldDb: string;
let guest: Person;
const rec: Record<string, string> = {};

const adm = (m: string, u: string, p?: unknown) => call(app, owner.token, m, u, p);
const must = async (m: string, u: string, p?: unknown) => {
  const r = await adm(m, u, p);
  if (r.statusCode >= 300) throw new Error(`fixture ${m} ${u}: ${r.statusCode} ${r.body}`);
  return r.json();
};
const addField = (db: string, body: Record<string, unknown>) => must('POST', `/workspaces/${ws}/databases/${db}/fields`, body);
const create = async (db: string, values: Record<string, unknown>) => (await must('POST', `/workspaces/${ws}/databases/${db}/records`, { values })) as { id: string; number: number };
const queryAs = (token: string, db: string, filter: unknown) => call(app, token, 'POST', `/workspaces/${ws}/databases/${db}/records/query`, { filter });
/** Record numbers matching `filter`, ascending. */
const nums = async (db: string, filter: unknown, token = owner.token): Promise<number[]> => {
  const res = await queryAs(token, db, filter);
  expect(res.statusCode, res.body).toBe(201);
  return (res.json().data as Array<{ number: number }>).map((r) => r.number).sort((a, b) => a - b);
};
const ident = (op: string, value?: unknown) => ({ field: 'identifier', op, ...(value === undefined ? {} : { value }) });

beforeAll(async () => {
  app = await createTestApp();
  owner = await signUpUser(app, 'IdentFilter Owner');
  ws = (await adm('POST', '/workspaces', { name: 'Pinewood Identifier Filter' })).json().id;
  space = (await adm('GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  issuesDb = (await must('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Roastery issues' })).id;
  plainDb = (await must('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Plain notes' })).id;
  bareDb = (await must('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Bare list' })).id;
  noFieldDb = (await must('POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Native board' })).id;

  // The real shape of an imported board: the legacy Identifier text field next to every other kind of column.
  await addField(issuesDb, { display_name: 'Identifier', type: 'text' });
  await addField(issuesDb, { display_name: 'Description', type: 'text' });
  await addField(issuesDb, { display_name: 'Estimate', type: 'number' });
  await addField(issuesDb, { display_name: 'Due', type: 'date' });
  await addField(issuesDb, { display_name: 'Blocked', type: 'checkbox' });
  await addField(issuesDb, { display_name: 'Source URL', type: 'url' });
  await addField(issuesDb, { display_name: 'Reporter email', type: 'email' });
  await addField(issuesDb, { display_name: 'Priority', type: 'select', options: [{ label: 'Low' }, { label: 'Urgent' }] });
  await addField(issuesDb, { display_name: 'Labels', type: 'multi_select', options: [{ label: 'grinder' }, { label: 'billing' }] });
  await addField(issuesDb, { display_name: 'Assignee', type: 'user' });
  await addField(issuesDb, { display_name: 'Linear id', type: 'text' });

  await addField(plainDb, { display_name: 'Identifier', type: 'text' });
  await addField(bareDb, { display_name: 'Notes', type: 'text' });

  expect((await adm('PATCH', `/workspaces/${ws}/databases/${issuesDb}`, { identifier_prefix: 'ISSUE' })).statusCode).toBe(200);
  expect((await adm('PATCH', `/workspaces/${ws}/databases/${noFieldDb}`, { identifier_prefix: 'BREW' })).statusCode).toBe(200);

  // #1 imported (text agrees with the number); #2 created in StoryOS (text empty); #3 whose stored text DISAGREES with its number;
  // #4 whose stored text names another prefix altogether.
  rec['imported'] = (await create(issuesDb, { name: 'Grinder jams', identifier: 'ISSUE-1', description: 'ISSUE-2 is the same fault' })).id;
  rec['fresh'] = (await create(issuesDb, { name: 'Steam wand leaks' })).id;
  rec['drifted'] = (await create(issuesDb, { name: 'Hopper sensor', identifier: 'ISSUE-2' })).id;
  rec['foreign'] = (await create(issuesDb, { name: 'Invoice rounding', identifier: 'LEGACY-9' })).id;

  await create(plainDb, { name: 'Opening checklist', identifier: 'NOTE-1' });
  await create(plainDb, { name: 'Closing checklist' });
  await create(bareDb, { name: 'Milk order', notes: 'ISSUE-1' });
  await create(noFieldDb, { name: 'Pour-over cart' });
  await create(noFieldDb, { name: 'Cold brew keg' });

  guest = await joinAs(app, owner.token, ws, 'IdentFilter Guest', 'guest', [{ database_id: issuesDb, role: 'viewer' }]);
}, 120_000);
afterAll(async () => {
  await app.close();
});

describe('eq finds imported and new records alike', () => {
  it('the imported record (text set and agreeing), and a record created in StoryOS (text empty)', async () => {
    expect(await nums(issuesDb, ident('eq', 'ISSUE-1'))).toEqual([1]);
    expect(await nums(issuesDb, ident('eq', 'ISSUE-2'))).toEqual([2]);
  });

  it('a bare condition and a grouped one answer the same', async () => {
    expect(await nums(issuesDb, { and: [ident('eq', 'ISSUE-2')] })).toEqual([2]);
    expect(await nums(issuesDb, { or: [ident('eq', 'ISSUE-1'), ident('eq', 'ISSUE-2')] })).toEqual([1, 2]);
  });

  it('a number nobody has, and another database\'s prefix, find nothing', async () => {
    expect(await nums(issuesDb, ident('eq', 'ISSUE-999'))).toEqual([]);
    expect(await nums(issuesDb, ident('eq', 'BREW-1'))).toEqual([]);
  });
});

describe('a record whose stored text disagrees with its number resolves to ONE answer: the number', () => {
  it('#3 stores "ISSUE-2" but is ISSUE-3: ISSUE-2 finds #2 only, ISSUE-3 finds #3', async () => {
    expect(await nums(issuesDb, ident('eq', 'ISSUE-2'))).toEqual([2]);
    expect(await nums(issuesDb, ident('eq', 'ISSUE-3'))).toEqual([3]);
  });

  it('a stored text that names no real identifier answers nothing: the stored text is not a second value to filter on', async () => {
    expect(await nums(issuesDb, ident('eq', 'LEGACY-9'))).toEqual([]);
    expect(await nums(issuesDb, ident('contains', 'LEGACY'))).toEqual([]);
  });

  it('the opposite also holds: neq excludes by the built-in value', async () => {
    expect(await nums(issuesDb, ident('neq', 'ISSUE-2'))).toEqual([1, 3, 4]);
  });
});

describe('the other text operators', () => {
  it('contains is case-insensitive over the built-in value, as it is over a text field', async () => {
    expect(await nums(issuesDb, ident('contains', 'issue'))).toEqual([1, 2, 3, 4]);
    expect(await nums(issuesDb, ident('contains', '-3'))).toEqual([3]);
  });

  it('eq is exact, as it is over a text field: a lower-case identifier finds nothing', async () => {
    expect(await nums(issuesDb, ident('eq', 'issue-1'))).toEqual([]);
  });

  it('not_contains keeps every record that does not contain it', async () => {
    expect(await nums(issuesDb, ident('not_contains', '-1'))).toEqual([2, 3, 4]);
  });

  it('not_empty keeps every record (each has a number), is_empty keeps none', async () => {
    expect(await nums(issuesDb, ident('not_empty'))).toEqual([1, 2, 3, 4]);
    expect(await nums(issuesDb, ident('is_empty'))).toEqual([]);
  });

  it('a value that is not a string is refused, not matched against nothing', async () => {
    const res = await queryAs(owner.token, issuesDb, ident('eq', 5921));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('expects a string value');
  });

  it('an operator a text field does not have is refused, naming the allowed ones', async () => {
    const res = await queryAs(owner.token, issuesDb, ident('gt', 'ISSUE-1'));
    expect(res.statusCode).toBe(422);
    expect(res.body).toContain('allowed:');
  });
});

describe('what must KEEP working', () => {
  it('a filter on any other text field is unchanged (the identifier in the DESCRIPTION text is not an identifier match)', async () => {
    expect(await nums(issuesDb, { field: 'description', op: 'contains', value: 'ISSUE-2' })).toEqual([1]);
    expect(await nums(issuesDb, { field: 'name', op: 'eq', value: 'Steam wand leaks' })).toEqual([2]);
  });

  it('a database with the text field but NO prefix filters that text exactly as before', async () => {
    expect(await nums(plainDb, ident('eq', 'NOTE-1'))).toEqual([1]);
    expect(await nums(plainDb, ident('is_empty'))).toEqual([2]);
  });

  it('a filter on a different field of a database with no prefix is untouched', async () => {
    expect(await nums(bareDb, { field: 'notes', op: 'eq', value: 'ISSUE-1' })).toEqual([1]);
  });

  it('a prefixed database with no `identifier` field filters by `number`, and the refusal says so', async () => {
    expect(await nums(noFieldDb, { field: 'number', op: 'eq', value: 2 })).toEqual([2]);
    const res = await queryAs(owner.token, noFieldDb, ident('eq', 'BREW-2'));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('filter on "number"');
  });

  it('get_record by identifier still opens the record (the route the filter must agree with)', async () => {
    const res = await adm('GET', `/workspaces/${ws}/records/by-identifier/ISSUE-2`);
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(rec['fresh']);
    expect(await nums(issuesDb, ident('eq', res.json().identifier))).toEqual([res.json().number]);
  });

  it('sorting by number and by the legacy text field still works on a prefixed database', async () => {
    const byNumber = await call(app, owner.token, 'POST', `/workspaces/${ws}/databases/${issuesDb}/records/query`, { sorts: [{ field: 'number', direction: 'desc' }] });
    expect(byNumber.statusCode, byNumber.body).toBe(201);
    expect((byNumber.json().data as Array<{ number: number }>).map((r) => r.number)).toEqual([4, 3, 2, 1]);
    const byText = await call(app, owner.token, 'POST', `/workspaces/${ws}/databases/${issuesDb}/records/query`, { sorts: [{ field: 'identifier', direction: 'asc' }] });
    expect(byText.statusCode, byText.body).toBe(201);
    expect(byText.json().data).toHaveLength(4);
  });
});

describe('the text column reads as the same one value the filter matches', () => {
  const identifierOf = async (db: string, recId: string) => (await adm('GET', `/workspaces/${ws}/databases/${db}/records/${recId}`)).json().values.identifier;

  it('a record created in StoryOS shows its identifier in the column, and a drifted one shows its NUMBER, not the stale text', async () => {
    expect(await identifierOf(issuesDb, rec['imported']!)).toBe('ISSUE-1');
    expect(await identifierOf(issuesDb, rec['fresh']!)).toBe('ISSUE-2');
    expect(await identifierOf(issuesDb, rec['drifted']!)).toBe('ISSUE-3');
    expect(await identifierOf(issuesDb, rec['foreign']!)).toBe('ISSUE-4');
  });

  it('the listing and the query agree with get', async () => {
    const res = await queryAs(owner.token, issuesDb, ident('not_empty'));
    const byNumber = Object.fromEntries((res.json().data as Array<{ number: number; values: { identifier: string } }>).map((r) => [r.number, r.values.identifier]));
    expect(byNumber).toEqual({ 1: 'ISSUE-1', 2: 'ISSUE-2', 3: 'ISSUE-3', 4: 'ISSUE-4' });
  });

  it('without a prefix the column is the stored text again (empty stays empty)', async () => {
    const res = await queryAs(owner.token, plainDb, { field: 'name', op: 'contains', value: 'checklist' });
    const byNumber = Object.fromEntries((res.json().data as Array<{ number: number; values: { identifier?: string } }>).map((r) => [r.number, r.values.identifier]));
    expect(byNumber).toEqual({ 1: 'NOTE-1', 2: undefined });
  });
});

describe('no identifier to filter on: a hint, not a silent empty', () => {
  it('names why, and what to filter on instead', async () => {
    const res = await queryAs(owner.token, bareDb, ident('eq', 'ISSUE-1'));
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('unknown field "identifier"');
    expect(res.json().error.message).toContain('no identifier prefix');
    expect(res.json().error.message).toContain('filter on "number"');
  });

  it('another unknown field gets the ordinary message, without the identifier hint', async () => {
    const res = await queryAs(owner.token, bareDb, { field: 'colour', op: 'eq', value: 'x' });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.message).toContain('unknown field "colour"');
    expect(res.json().error.message).not.toContain('filter on "number"');
  });
});

describe('every surface that compiles a filter agrees', () => {
  it('count (aggregate) counts the new record too', async () => {
    const res = await adm('POST', `/workspaces/${ws}/databases/${issuesDb}/records/aggregate`, { op: 'count', filter: ident('eq', 'ISSUE-2') });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().value).toBe(1);
    const all = await adm('POST', `/workspaces/${ws}/databases/${issuesDb}/records/aggregate`, { op: 'count', filter: ident('contains', 'ISSUE-') });
    expect(all.json().value).toBe(4);
  });

  it('a saved view filtering on identifier is accepted, keeps the condition, and its stored filter finds the new record', async () => {
    const created = await adm('POST', `/workspaces/${ws}/databases/${issuesDb}/views`, {
      name: 'One issue',
      type: 'table',
      config: { filters: ident('eq', 'ISSUE-2'), sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {} },
    });
    expect(created.statusCode, created.body).toBe(201);
    const stored = (await adm('GET', `/workspaces/${ws}/databases/${issuesDb}`)).json().views.find((v: { id: string }) => v.id === created.json().id);
    expect(stored.config.filters).toEqual(ident('eq', 'ISSUE-2'));
    expect(await nums(issuesDb, stored.config.filters)).toEqual([2]);
  });

  it('a guest with a grant on the database gets the same answers', async () => {
    expect(await nums(issuesDb, ident('eq', 'ISSUE-2'), guest.token)).toEqual([2]);
    expect(await nums(issuesDb, ident('eq', 'ISSUE-3'), guest.token)).toEqual([3]);
  });
});
