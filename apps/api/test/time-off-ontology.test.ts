import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { eq, inArray } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs } from './helpers/members';
import type { Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { activityEvents, recordFieldChanges, recordVersions } from '../src/db/schema';
import { MembersProjectionSubscriber } from '../src/members/members-projection.subscriber';
import { TimeOffProjectionSubscriber } from '../src/time-off/time-off-projection.subscriber';
import { READ_ONLY_SYSTEM_REFUSAL } from '../src/common/system-databases';

/**
 * Ticket #1421 — Time off in the workspace's people model. While Time off is on, the space that holds Members has a read-only "Time
 * off" database: one record per vacation and one per swapped day off, each linked to the person's Members row, with Table, Calendar
 * and Timeline views. `time_off_bookings` stays the one source of truth; nobody writes the database by hand, admins included.
 *
 * Called the way people call it: the switch is PATCH /workspaces/:ws (Settings → General), days are marked through /time-off, the
 * database is read and (unsuccessfully) written through the ordinary database, record, field and link routes. The projection runs
 * after the write that caused it, so each check first waits for the workspace's queued runs (`settle`, the Members tests' pattern).
 * People: an admin, two members, a guest.
 */
let app: NestFastifyApplication;
let db: Db;
let admin: Person;
let member: Person;
let other: Person;
let guest: Person;
let ws: string;

type Rec = { id: string; title: string; values: Record<string, unknown> };
type Database = { id: string; name: string; spaceId: string; isSystem: boolean; systemKey: string | null; my_access: string | null };

const as = (who: Person, method: string, url: string, payload?: unknown) => call(app, who.token, method, url, payload);
const settle = async () => {
  await app.get(TimeOffProjectionSubscriber).settle(ws);
  await app.get(MembersProjectionSubscriber).settle(ws);
};
const setSwitch = async (on: boolean) => {
  expect((await as(admin, 'PATCH', `/workspaces/${ws}`, { time_off: on })).statusCode).toBe(200);
  await settle();
};
const book = async (who: Person, body: unknown) => {
  const res = await as(who, 'POST', `/workspaces/${ws}/time-off/bookings`, body);
  expect(res.statusCode, res.body).toBe(201);
  await settle();
  return res.json().id as string;
};
const databases = async (who: Person = admin) => (await as(who, 'GET', `/workspaces/${ws}/databases`)).json() as Database[];
const timeOffDb = async (who: Person = admin) => (await databases(who)).find((d) => d.systemKey === 'time_off');
const membersDb = async () => (await databases()).find((d) => d.systemKey === 'members')!;
const recordsOf = async (dbId: string, who: Person = admin) => {
  const res = await as(who, 'GET', `/workspaces/${ws}/databases/${dbId}/records?limit=200`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().data as Rec[];
};
const memberRow = async (who: Person) => (await recordsOf((await membersDb()).id)).find((r) => r.values['user_id'] === who.id)!;
const chipIds = (v: unknown) => ((v as Array<{ id: string }> | undefined) ?? []).map((c) => c.id);
const versionsOf = async (ids: string[]) => (ids.length ? (await db.select().from(recordVersions).where(inArray(recordVersions.recordId, ids))).length : 0);
/** An unauthenticated request: the public form path. */
const pub = (method: string, url: string, payload?: unknown) => app.inject({ method: method as never, url: `/api/v1${url}`, payload: payload as never });
/** The CSV import's multipart body (the shape test/import.test.ts sends). */
function multipart(fields: Record<string, string>, csv: string) {
  const boundary = 'X-TIME-OFF-BOUNDARY';
  const parts = Object.entries(fields).map(([name, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="data.csv"\r\nContent-Type: text/csv\r\n\r\n${csv}\r\n--${boundary}--\r\n`);
  return { payload: parts.join(''), headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

async function signUpPerson(name: string): Promise<Person> {
  const u = await signUpUser(app, name);
  return { ...u, id: (await call(app, u.token, 'GET', '/me')).json().id };
}

beforeAll(async () => {
  app = await createTestApp();
  db = app.get<Db>(DB);
  admin = await signUpPerson('Onto Admin');
  ws = (await as(admin, 'POST', '/workspaces', { name: 'Time Off Ontology WS' })).json().id;
  member = await joinAs(app, admin.token, ws, 'Onto Member', 'member');
  other = await joinAs(app, admin.token, ws, 'Onto Other', 'member');
  const spaceId = ((await as(admin, 'GET', `/workspaces/${ws}/spaces`)).json() as Array<{ id: string }>)[0]!.id;
  guest = await joinAs(app, admin.token, ws, 'Onto Guest', 'guest', [{ space_id: spaceId, role: 'viewer' }]);
  await settle();
});

afterAll(async () => {
  await app.close();
});

describe('the switch decides whether the database exists', () => {
  it('a workspace that never turned Time off on has no Time off database', async () => {
    expect(await timeOffDb()).toBeUndefined();
  });

  it('turning it on puts a Time off database beside Members, with Table, Calendar and Timeline views', async () => {
    await setSwitch(true);
    const timeOff = await timeOffDb();
    expect(timeOff).toMatchObject({ name: 'Time off', isSystem: true, spaceId: (await membersDb()).spaceId });
    const full = (await as(admin, 'GET', `/workspaces/${ws}/databases/${timeOff!.id}`)).json();
    expect(full.views.map((v: { type: string }) => v.type).sort()).toEqual(['calendar', 'table', 'timeline']);
    const person = full.fields.find((f: { apiName: string }) => f.apiName === 'person');
    expect(person).toMatchObject({ type: 'relation' });
    // Members gets the reverse field, so a person's record can list their days.
    const members = (await as(admin, 'GET', `/workspaces/${ws}/databases/${(await membersDb()).id}`)).json();
    expect(members.fields.map((f: { apiName: string }) => f.apiName)).toContain('time_off');
  });
});

describe('the bookings, projected', () => {
  let vacation: string;

  it('a vacation is one record: Start, End, its working days, and the person linked to their Members row', async () => {
    vacation = await book(member, { kind: 'vacation', start: '2027-03-01', end: '2027-03-07' });
    const rows = await recordsOf((await timeOffDb())!.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ title: 'Onto Member · Vacation' });
    expect(rows[0]!.values).toMatchObject({ start: '2027-03-01', end: '2027-03-07', working_days: 5 });
    expect(chipIds(rows[0]!.values['person'])).toEqual([(await memberRow(member)).id]);
  });

  it("the person's Members record lists their Time off records", async () => {
    const row = await memberRow(member);
    const theirs = (await recordsOf((await timeOffDb())!.id)).map((r) => r.id);
    expect(chipIds(row.values['time_off'])).toEqual(theirs);
  });

  it('a swap is one record per day off, Start and End that day; the kind and the day worked instead are not projected (ticket #1458: Away)', async () => {
    await book(other, { kind: 'swap', pairs: [{ off: '2027-03-12', work: '2027-03-13' }, { off: '2027-03-19', work: '2027-03-20' }] });
    const days = (await recordsOf((await timeOffDb())!.id)).filter((r) => r.title === 'Onto Other · Away');
    expect(days.map((r) => [r.values['start'], r.values['end'], r.values['worked_on'] ?? null]).sort()).toEqual([
      ['2027-03-12', '2027-03-12', null],
      ['2027-03-19', '2027-03-19', null],
    ]);
    expect(chipIds(days[0]!.values['person'])).toEqual([(await memberRow(other)).id]);
  });

  it('changing the dates updates the same record; removing the booking removes the record and its history', async () => {
    const dbId = (await timeOffDb())!.id;
    const before = (await recordsOf(dbId)).find((r) => r.title === 'Onto Member · Vacation')!;
    expect((await as(member, 'PUT', `/workspaces/${ws}/time-off/bookings/${vacation}`, { kind: 'vacation', start: '2027-04-05', end: '2027-04-06' })).statusCode).toBe(200);
    await settle();
    const after = (await recordsOf(dbId)).find((r) => r.title === 'Onto Member · Vacation')!;
    expect(after.id).toBe(before.id);
    expect(after.values).toMatchObject({ start: '2027-04-05', end: '2027-04-06', working_days: 2 });
    expect((await db.select().from(recordVersions).where(eq(recordVersions.recordId, before.id))).length).toBeGreaterThan(0);

    expect((await as(member, 'DELETE', `/workspaces/${ws}/time-off/bookings/${vacation}`)).statusCode).toBe(204);
    await settle();
    expect((await recordsOf(dbId)).map((r) => r.id)).not.toContain(before.id);
    expect(await db.select().from(recordVersions).where(eq(recordVersions.recordId, before.id))).toEqual([]);
    expect(await db.select().from(activityEvents).where(eq(activityEvents.recordId, before.id))).toEqual([]);
  });
});

describe('nobody writes it by hand', () => {
  let dbId: string;
  let row: Rec;

  beforeAll(async () => {
    await book(member, { kind: 'vacation', start: '2027-05-03', end: '2027-05-04' });
    dbId = (await timeOffDb())!.id;
    row = (await recordsOf(dbId)).find((r) => r.title === 'Onto Member · Vacation')!;
  });

  it('admins and members read it and may comment, nothing more', async () => {
    expect((await timeOffDb(admin))!.my_access).toBe('commenter');
    expect((await timeOffDb(member))!.my_access).toBe('commenter');
    const comment = await as(member, 'POST', `/workspaces/${ws}/databases/${dbId}/records/${row.id}/comments`, { body: [{ type: 'text', text: 'Enjoy it' }] });
    expect(comment.statusCode, comment.body).toBe(201);
  });

  it('a second run with nothing changed writes nothing', async () => {
    const ids = (await recordsOf(dbId)).map((r) => r.id);
    const before = await versionsOf(ids);
    app.get(TimeOffProjectionSubscriber).dispatch(ws);
    await settle();
    expect(await versionsOf(ids)).toBe(before);
  });

  it('creating, changing or deleting a record is refused, for an admin too, in words that say why', async () => {
    for (const who of [admin, member]) {
      const created = await as(who, 'POST', `/workspaces/${ws}/databases/${dbId}/records`, { values: { name: 'Sneaked in' } });
      expect(created.statusCode).toBe(403);
      expect(created.body).toContain(READ_ONLY_SYSTEM_REFUSAL);
      expect((await as(who, 'PATCH', `/workspaces/${ws}/databases/${dbId}/records/${row.id}`, { values: { end: '2027-05-31' } })).statusCode).toBe(403);
      expect((await as(who, 'DELETE', `/workspaces/${ws}/databases/${dbId}/records/${row.id}`)).statusCode).toBe(403);
    }
    expect((await recordsOf(dbId)).find((r) => r.id === row.id)!.values).toMatchObject({ end: '2027-05-04' });
  });

  it('its fields, its name and the database itself are refused', async () => {
    expect((await as(admin, 'POST', `/workspaces/${ws}/databases/${dbId}/fields`, { display_name: 'Notes', type: 'text' })).statusCode).toBe(403);
    expect((await as(admin, 'PATCH', `/workspaces/${ws}/databases/${dbId}`, { name: 'Holidays' })).statusCode).toBe(403);
    expect((await as(admin, 'DELETE', `/workspaces/${ws}/databases/${dbId}`, { confirm: 'Time off', sever_relations: true })).statusCode).toBe(403);
    expect((await timeOffDb())).toMatchObject({ id: dbId, name: 'Time off' });
  });

  it("a Members row's Time off links cannot be changed, by a record write or through the links routes", async () => {
    const members = (await membersDb()).id;
    const person = await memberRow(member);
    expect((await as(admin, 'PATCH', `/workspaces/${ws}/databases/${members}/records/${person.id}`, { values: { time_off: [] } })).statusCode).toBe(403);
    const field = (await as(admin, 'GET', `/workspaces/${ws}/databases/${members}`)).json().fields.find((f: { apiName: string }) => f.apiName === 'time_off');
    const otherRow = await memberRow(other);
    const linkUrl = `/workspaces/${ws}/databases/${members}/records/${otherRow.id}/links/${field.id}`;
    expect((await as(admin, 'POST', linkUrl, { record_ids: [row.id] })).statusCode).toBe(403);
    expect((await as(admin, 'PUT', `/workspaces/${ws}/databases/${members}/records/${person.id}/links/${field.id}`, { record_ids: [] })).statusCode).toBe(403);
    expect((await as(admin, 'DELETE', `/workspaces/${ws}/databases/${members}/records/${person.id}/links/${field.id}`, { record_ids: [row.id] })).statusCode).toBe(403);
    const fresh = await as(admin, 'POST', `/workspaces/${ws}/databases/${members}/records`, { values: { name: 'Hand-made', time_off: [row.id] } });
    expect(fresh.statusCode).toBe(403);
    expect(chipIds((await memberRow(member)).values['time_off'])).toContain(row.id);
  });

  it('a public form cannot write into it: not a personal form on Time off, not the Members Time off field on a shared one', async () => {
    const formConfig = (fields: Array<{ field_id: string }>) => ({
      sorts: [], hidden_field_ids: [], card_field_ids: [], column_widths: {},
      form: { title: 'Days', access: 'public', fields },
    });
    const own = await as(member, 'POST', `/workspaces/${ws}/databases/${dbId}/views/personal`, { name: 'My form', type: 'form', config: formConfig([]) });
    const ownToken = own.json()?.config?.form?.public_token as string | undefined;
    if (own.statusCode === 201 && ownToken) {
      const sent = await pub('POST', `/public/forms/${ownToken}`, { values: { name: 'Sneaked in' } });
      expect(sent.statusCode, sent.body).toBeGreaterThanOrEqual(400);
    }
    const members = (await membersDb()).id;
    const field = (await as(admin, 'GET', `/workspaces/${ws}/databases/${members}`)).json().fields.find((f: { apiName: string }) => f.apiName === 'time_off');
    const shared = await as(admin, 'POST', `/workspaces/${ws}/databases/${members}/views`, { name: 'Who', type: 'form', config: formConfig([{ field_id: field.id }]) });
    expect(shared.statusCode, shared.body).toBe(201);
    const token = shared.json().config.form.public_token as string;
    expect((await pub('GET', `/public/forms/${token}/relations/${field.id}?q=Vacation`)).statusCode).toBe(404);
    expect((await pub('POST', `/public/forms/${token}/relations/${field.id}`, { title: 'Sneaked in' })).statusCode).toBe(404);
    const sent = await pub('POST', `/public/forms/${token}`, { values: { name: 'Form person', time_off: [row.id] } });
    expect(sent.statusCode, sent.body).toBeGreaterThanOrEqual(400);
    expect((await recordsOf(dbId)).map((r) => r.title)).not.toContain('Sneaked in');
  });

  it("a member's CSV import cannot add a relation into it", async () => {
    const own = await as(member, 'POST', `/workspaces/${ws}/databases`, { space_id: (await membersDb()).spaceId, name: 'Notes' });
    expect(own.statusCode, own.body).toBe(201);
    const mapping = JSON.stringify([
      { column: 'name', to: { kind: 'title' } },
      { column: 'days', to: { kind: 'relation', target_database_id: dbId, field_name: 'Days' } },
    ]);
    const { payload, headers } = multipart({ mapping, dry_run: 'false' }, 'name;days\nA note;Onto Member · Vacation');
    const res = await app.inject({ method: 'POST', url: `/api/v1/workspaces/${ws}/databases/${own.json().id}/import`, headers: { authorization: `Bearer ${member.token}`, ...headers }, payload });
    // The import answers 422 ("nothing was imported") around the refusal, and says why in the refusal's own words.
    expect(res.statusCode, res.body).toBe(422);
    expect(res.body).toContain(READ_ONLY_SYSTEM_REFUSAL);
    const fields = (await as(admin, 'GET', `/workspaces/${ws}/databases/${dbId}`)).json().fields.map((f: { apiName: string }) => f.apiName);
    expect(fields).not.toContain('notes');
  });

  it('a guest does not see it', async () => {
    expect(await timeOffDb(guest)).toBeUndefined();
    expect((await as(guest, 'GET', `/workspaces/${ws}/databases/${dbId}/records`)).statusCode).toBe(404);
  });

  it('MUST KEEP WORKING: links and writes on every other database, including into Members', async () => {
    const created = await as(admin, 'POST', `/workspaces/${ws}/databases`, { space_id: (await membersDb()).spaceId, name: 'Projects' });
    expect(created.statusCode, created.body).toBe(201);
    const projects = created.json().id as string;
    const rel = await as(admin, 'POST', `/workspaces/${ws}/relations`, {
      database_a_id: projects,
      database_b_id: (await membersDb()).id,
      cardinality: 'many_to_many',
      field_a_name: 'People',
      field_b_name: 'Projects',
    });
    expect(rel.statusCode, rel.body).toBe(201);
    const rec = await as(member, 'POST', `/workspaces/${ws}/databases/${projects}/records`, { values: { name: 'Launch', people: [(await memberRow(member)).id] } });
    expect(rec.statusCode, rec.body).toBe(201);
    const launch = (await recordsOf(projects)).find((r) => r.id === rec.json().id)!;
    expect(chipIds(launch.values['people'])).toEqual([(await memberRow(member)).id]);
  });
});

describe('off removes it, on rebuilds it', () => {
  it('turning Time off off removes the database and the Members Time off field; the bookings stay', async () => {
    await setSwitch(false);
    expect(await timeOffDb()).toBeUndefined();
    const members = (await as(admin, 'GET', `/workspaces/${ws}/databases/${(await membersDb()).id}`)).json();
    expect(members.fields.map((f: { apiName: string }) => f.apiName)).not.toContain('time_off');
  });

  it('turning it on again rebuilds them from the bookings', async () => {
    await setSwitch(true);
    const rows = await recordsOf((await timeOffDb())!.id);
    expect(rows.map((r) => r.title).sort()).toEqual(['Onto Member · Vacation', 'Onto Other · Away', 'Onto Other · Away']);
    expect(chipIds((await memberRow(member)).values['time_off'])).toHaveLength(1);
  });
});

describe('erasure', () => {
  it("an erased member's records go with their bookings, history included", async () => {
    const dbId = (await timeOffDb())!.id;
    const theirs = (await recordsOf(dbId)).filter((r) => r.title.startsWith('Onto Other')).map((r) => r.id);
    expect(theirs).toHaveLength(2);
    const membership = ((await as(admin, 'GET', `/workspaces/${ws}/members`)).json() as Array<{ id: string; user_id?: string; userId?: string }>).find(
      (m) => (m.user_id ?? m.userId) === other.id,
    )!;
    expect((await as(admin, 'POST', `/workspaces/${ws}/members/${membership.id}/gdpr/anonymize`)).statusCode).toBe(200);
    const left = (await recordsOf(dbId)).map((r) => r.id);
    expect(left.filter((id) => theirs.includes(id))).toEqual([]);
    expect(await db.select().from(recordVersions).where(inArray(recordVersions.recordId, theirs))).toEqual([]);
  });
});

describe('erasure of a whole account', () => {
  it("a person who erases their own account leaves no Time off record or history behind", async () => {
    const leaver = await joinAs(app, admin.token, ws, 'Onto Leaver', 'member');
    await settle();
    await book(leaver, { kind: 'vacation', start: '2027-06-07', end: '2027-06-08' });
    const dbId = (await timeOffDb())!.id;
    const theirs = (await recordsOf(dbId)).filter((r) => r.title.startsWith('Onto Leaver')).map((r) => r.id);
    expect(theirs).toHaveLength(1);
    const res = await as(leaver, 'POST', '/me/gdpr/erase', { confirm: true });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect((await recordsOf(dbId)).map((r) => r.id)).not.toContain(theirs[0]);
    expect(await versionsOf(theirs)).toBe(0);
    expect(await db.select().from(recordFieldChanges).where(inArray(recordFieldChanges.recordId, theirs))).toEqual([]);
  });
});
