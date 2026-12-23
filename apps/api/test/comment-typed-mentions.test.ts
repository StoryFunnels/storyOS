import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { and, eq } from 'drizzle-orm';
import { createTestApp } from './helpers/app';
import { connectTestDb } from './helpers/db';
import { signUpUser } from './helpers/users';
import { call, joinAs, setRestricted } from './helpers/members';
import { comments, databases, notifications } from '../src/db/schema';

/**
 * Ticket #1481 - a mention written over the API/MCP reaches the person's My work > Waiting list, and "@Full Name" typed as plain words
 * is read as a mention only when it is certain who is meant.
 *
 * Fixtures: an owner (admin); Ada (the person who gets mentioned); TWO members both named "John Benito"; Rex, a MEMBER with no grant on a
 * restricted database; a GUEST with a partial grant (Tasks only, can comment); a guest who is merely viewed. A test without the guest
 * and the grant-less member proves nothing about "never mention someone who cannot open the record".
 */
const { db: raw } = connectTestDb();
let app: NestFastifyApplication;
let owner: { token: string; id: string };
let ada: { token: string; id: string };
let john1: { token: string; id: string };
let john2: { token: string; id: string };
let rex: { token: string; id: string };
let bea: { token: string; id: string };
let guest: { token: string; id: string };
let ws: string, tasks: string, secret: string;
const as = (token: string, method: string, url: string, payload?: unknown) => call(app, token, method, url, payload);
const mk = async (name: string, dbId = tasks, token = owner.token) => {
  const res = await as(token, 'POST', `/workspaces/${ws}/databases/${dbId}/records`, { values: { name } });
  expect(res.statusCode, res.body).toBe(201);
  return res.json().id as string;
};
const post = (token: string, rec: string, body: unknown, dbId = tasks) => as(token, 'POST', `/workspaces/${ws}/databases/${dbId}/records/${rec}/comments`, { body });
const patch = (token: string, rec: string, id: string, body: unknown, dbId = tasks) =>
  as(token, 'PATCH', `/workspaces/${ws}/databases/${dbId}/records/${rec}/comments/${id}`, { body });
const text = (t: string) => [{ type: 'text', text: t }];
const waiting = async (token: string): Promise<string[]> => {
  const res = await as(token, 'GET', `/workspaces/${ws}/my-work?tab=waiting`);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json().mentions.items as Array<{ record: { id: string } }>).map((m) => m.record.id);
};
const mentionNotes = async (userId: string, rec: string) =>
  raw.select().from(notifications).where(and(eq(notifications.userId, userId), eq(notifications.recordId, rec), eq(notifications.type, 'mentioned')));
const storedMentions = async (commentId: string) => (await raw.select().from(comments).where(eq(comments.id, commentId)))[0]!.mentions;

beforeAll(async () => {
  app = await createTestApp();
  const o = await signUpUser(app, 'Owen Owner');
  owner = { token: o.token, id: (await as(o.token, 'GET', '/me')).json().id };
  ws = (await as(owner.token, 'POST', '/workspaces', { name: 'Mention WS' })).json().id;
  const space = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  tasks = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Tasks' })).json().id;
  secret = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { space_id: space, name: 'Secret' })).json().id;
  ada = await joinAs(app, owner.token, ws, 'Ada Lovelace', 'member');
  john1 = await joinAs(app, owner.token, ws, 'John Benito', 'member');
  john2 = await joinAs(app, owner.token, ws, 'John Benito', 'member');
  rex = await joinAs(app, owner.token, ws, 'Rex Outsider', 'member');
  bea = await joinAs(app, owner.token, ws, 'Bea Private', 'member');
  guest = await joinAs(app, owner.token, ws, 'Gus Guest', 'guest', [{ database_id: tasks, role: 'commenter' }]);
  await setRestricted(app, owner.token, ws, 'database', secret);
  // Ada may see the restricted database; Rex may not.
  const { grant } = await import('./helpers/members');
  await grant(app, owner.token, ws, ada.id, { database_id: secret }, 'editor');
}, 240_000);
afterAll(async () => {
  await app.close();
});

describe('a mention written over the API reaches Waiting (the explicit segment the MCP now sends for [@Name](user:<id>))', () => {
  it('lists the record in Ada\'s Waiting and sends her the same notification a typed-in-the-app mention does', async () => {
    const rec = await mk('explicit');
    const res = await post(owner.token, rec, [{ type: 'text', text: 'over to you ' }, { type: 'mention', user_id: ada.id }]);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().mentions).toEqual([{ user_id: ada.id, name: 'Ada Lovelace', converted: false }]);
    expect(res.json().mention_warnings).toBeUndefined();
    expect(await waiting(ada.token)).toContain(rec);
    expect(await mentionNotes(ada.id, rec)).toHaveLength(1);
    expect(await waiting(owner.token)).not.toContain(rec);
  });

  it('works under a bearer token (how the MCP calls it), not only a session', async () => {
    const tok = (await as(owner.token, 'POST', '/me/tokens', { name: 'mcp', workspace_id: ws, scope: 'write' })).json().token as string;
    const rec = await mk('via token');
    const res = await post(tok, rec, [{ type: 'mention', user_id: ada.id }, { type: 'text', text: ' ping' }]);
    expect(res.statusCode, res.body).toBe(201);
    expect(await waiting(ada.token)).toContain(rec);
  });

  it('a mention of someone who is not a member is still refused (unchanged)', async () => {
    const rec = await mk('non-member id');
    const res = await post(owner.token, rec, [{ type: 'mention', user_id: 'nobody-here-123' }]);
    expect(res.statusCode).toBe(422);
  });
});

describe('typed "@Full Name" converts when exactly one member who can see the record is meant', () => {
  it('converts, reports it, notifies, and lists it in Waiting exactly like an explicit mention', async () => {
    const rec = await mk('typed');
    const res = await post(owner.token, rec, text('Hi @ada lovelace, can you check this? Thanks'));
    expect(res.statusCode, res.body).toBe(201);
    const out = res.json();
    expect(out.mentions).toEqual([{ user_id: ada.id, name: 'Ada Lovelace', converted: true }]);
    expect(out.mention_warnings).toBeUndefined();
    expect(out.body).toEqual([
      { type: 'text', text: 'Hi ' },
      { type: 'mention', user_id: ada.id },
      { type: 'text', text: ', can you check this? Thanks' },
    ]);
    expect(await storedMentions(out.id)).toEqual([ada.id]);
    expect(await waiting(ada.token)).toContain(rec);
    expect(await mentionNotes(ada.id, rec)).toHaveLength(1);
    // the comment reads back as a mention, with her live name
    const list = (await as(owner.token, 'GET', `/workspaces/${ws}/databases/${tasks}/records/${rec}/comments`)).json().data;
    expect(list[0].body).toEqual(out.body);
  });

  it('a BlockNote body (what the web editor sends) is converted too, keeping its structure', async () => {
    const rec = await mk('blocknote typed');
    const res = await post(owner.token, rec, { format: 'blocknote', doc: [{ type: 'paragraph', content: [{ type: 'text', text: 'cc @Ada Lovelace now', styles: {} }] }] });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().mentions).toEqual([{ user_id: ada.id, name: 'Ada Lovelace', converted: true }]);
    expect(await waiting(ada.token)).toContain(rec);
  });

  it('an edit (update_comment) reads typed names the same way and lists the record in Waiting', async () => {
    const rec = await mk('edited');
    const first = await post(owner.token, rec, text('first draft'));
    expect(first.json().mentions).toBeUndefined();
    expect(await waiting(ada.token)).not.toContain(rec);
    const res = await patch(owner.token, rec, first.json().id, text('second draft for @Ada Lovelace'));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().mentions).toEqual([{ user_id: ada.id, name: 'Ada Lovelace', converted: true }]);
    expect(await storedMentions(first.json().id)).toEqual([ada.id]);
    expect(await waiting(ada.token)).toContain(rec);
    // an edit has never sent a notification, and still does not (called out in the tool description)
    expect(await mentionNotes(ada.id, rec)).toHaveLength(0);
  });

  it('an edit with a name that does not convert answers with the warning', async () => {
    const rec = await mk('edited warning');
    const first = await post(owner.token, rec, text('draft'));
    const res = await patch(owner.token, rec, first.json().id, text('hey @Grace Hopper'));
    expect(res.statusCode).toBe(200);
    expect(res.json().mention_warnings).toHaveLength(1);
    expect(res.json().mentions).toBeUndefined();
  });
});

describe('what is NOT converted, and the warning that says so', () => {
  it('two members with the same name: left as text, reason ambiguous, nobody mentioned or notified', async () => {
    const rec = await mk('ambiguous');
    const res = await post(owner.token, rec, text('@John Benito are you there?'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().body).toEqual(text('@John Benito are you there?'));
    expect(res.json().mentions).toBeUndefined();
    expect(res.json().mention_warnings).toEqual([expect.objectContaining({ text: '@John Benito', reason: 'ambiguous' })]);
    expect(await storedMentions(res.json().id)).toEqual([]);
    for (const j of [john1, john2]) {
      expect(await waiting(j.token)).not.toContain(rec);
      expect(await mentionNotes(j.id, rec)).toHaveLength(0);
    }
  });

  it('a first name alone, and a full name nobody has, are left as text with the warning (no new person invented)', async () => {
    const rec = await mk('no match');
    const res = await post(owner.token, rec, text('@Ada, and @Grace Hopper too'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().mentions).toBeUndefined();
    const warnings = res.json().mention_warnings as Array<{ text: string; reason: string; message: string }>;
    expect(warnings.map((w) => [w.text, w.reason])).toEqual([['@Ada', 'not_matched'], ['@Grace Hopper', 'not_matched']]);
    expect(await waiting(ada.token)).not.toContain(rec);
  });

  it('a member who cannot open the record is not mentioned, and the warning for it is the one a stranger gets (no leak)', async () => {
    const rec = await mk('restricted', secret);
    const hidden = await post(owner.token, rec, text('@Rex Outsider please look'), secret);
    const stranger = await post(owner.token, rec, text('@Sam Stranger please look'), secret);
    expect(hidden.statusCode, hidden.body).toBe(201);
    expect(hidden.json().mentions).toBeUndefined();
    expect(await storedMentions(hidden.json().id)).toEqual([]);
    expect(await waiting(rex.token)).not.toContain(rec);
    expect(await mentionNotes(rex.id, rec)).toHaveLength(0);
    const a = hidden.json().mention_warnings[0];
    const b = stranger.json().mention_warnings[0];
    expect(a.reason).toBe('not_matched');
    expect(a.message.replace('@Rex Outsider', '@X')).toBe(b.message.replace('@Sam Stranger', '@X'));
    expect(JSON.stringify(hidden.json())).not.toContain(rex.id);
    // control: Ada holds a grant on the same restricted database, so the same sentence DOES convert for her
    const ok = await post(owner.token, rec, text('@Ada Lovelace please look'), secret);
    expect(ok.json().mentions).toEqual([{ user_id: ada.id, name: 'Ada Lovelace', converted: true }]);
    expect(await waiting(ada.token)).toContain(rec);
  });

  it('an email address is not a mention', async () => {
    const rec = await mk('email');
    const res = await post(owner.token, rec, text('write to ada@Ada Lovelace.example or x.y@Ada Lovelace.org'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().mentions).toBeUndefined();
    expect(res.json().mention_warnings).toBeUndefined();
    expect(await waiting(ada.token)).not.toContain(rec);
  });

  it('inside a code span or a quoted line it is not a mention and is not warned about', async () => {
    const rec = await mk('code');
    const res = await post(owner.token, rec, text('type `@Ada Lovelace` to mention\n> @Ada Lovelace said so'));
    expect(res.json().mentions).toBeUndefined();
    expect(res.json().mention_warnings).toBeUndefined();
    expect(await waiting(ada.token)).not.toContain(rec);
  });

  it('a GUEST is not mentionable: typing a guest\'s full name is left as text', async () => {
    const rec = await mk('guest target');
    const res = await post(owner.token, rec, text('@Gus Guest fyi'));
    expect(res.json().mentions).toBeUndefined();
    expect(res.json().mention_warnings).toEqual([expect.objectContaining({ text: '@Gus Guest', reason: 'not_matched' })]);
  });

  it('a GUEST author (partial access, may comment) converts nothing and learns nothing: even a real member reads as "not matched"', async () => {
    const rec = await mk('guest author');
    const res = await post(guest.token, rec, text('@Ada Lovelace and @John Benito'));
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().mentions).toBeUndefined();
    const warnings = res.json().mention_warnings as Array<{ reason: string }>;
    expect(warnings.map((w) => w.reason)).toEqual(['not_matched', 'not_matched']); // never 'ambiguous': it would reveal two Johns
    expect(await waiting(ada.token)).not.toContain(rec);
    expect(await mentionNotes(ada.id, rec)).toHaveLength(0);
  });
});

describe('a record in someone\'s personal space never notifies (suppressed when the comment is written)', () => {
  it('typed and explicit mentions of another member on a personal record notify nobody and list nowhere', async () => {
    const space = (await as(bea.token, 'POST', `/workspaces/${ws}/spaces/personal`)).json().id as string;
    const ownerSpace = (await as(owner.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
    // The API refuses a database in a personal space, so the fixture re-homes one directly (as my-work-waiting.test.ts does).
    const personalDb = (await as(owner.token, 'POST', `/workspaces/${ws}/databases`, { name: 'Bea private', space_id: ownerSpace })).json().id as string;
    await raw.update(databases).set({ spaceId: space } as never).where(eq(databases.id, personalDb));
    const rec = await mk('private note', personalDb, bea.token);
    const typed = await post(bea.token, rec, text('@Ada Lovelace what do you think?'), personalDb);
    expect(typed.statusCode, typed.body).toBe(201);
    expect(typed.json().mentions).toBeUndefined();
    expect(typed.json().mention_warnings).toEqual([expect.objectContaining({ reason: 'not_matched' })]);
    const explicit = await post(bea.token, rec, [{ type: 'mention', user_id: ada.id }], personalDb);
    expect(explicit.statusCode, explicit.body).toBe(201);
    expect(await mentionNotes(ada.id, rec)).toHaveLength(0);
    expect(await waiting(ada.token)).not.toContain(rec);
  });
});

describe('existing comments and the response shape', () => {
  it('a comment that already says "@Ada Lovelace" in plain words is not rewritten by anything that happens to its thread', async () => {
    const rec = await mk('old comment');
    const [row] = await raw.insert(comments).values({ recordId: rec, authorId: owner.id, body: text('old: @Ada Lovelace'), mentions: [], source: 'human' } as never).returning();
    await post(owner.token, rec, text('a newer, unrelated comment'));
    const stored = (await raw.select().from(comments).where(eq(comments.id, row!.id)))[0]!;
    expect(stored.body).toEqual(text('old: @Ada Lovelace'));
    expect(stored.mentions).toEqual([]);
    expect(await waiting(ada.token)).not.toContain(rec);
  });

  it('an ordinary comment answers with exactly the fields it always did (the change is additive)', async () => {
    const rec = await mk('plain');
    const res = await post(owner.token, rec, text('just a note, no mentions'));
    expect(res.statusCode).toBe(201);
    expect(Object.keys(res.json()).sort()).toEqual(['agent_id', 'agent_name', 'body', 'created_at', 'id', 'source']);
    const edit = await patch(owner.token, rec, res.json().id, text('edited note'));
    expect(Object.keys(edit.json()).sort()).toEqual(['body', 'edited_at', 'id']);
  });

  it('the person you answer still clears Waiting (a later comment by Ada, unchanged rule)', async () => {
    const rec = await mk('answered');
    await post(owner.token, rec, text('@Ada Lovelace question?'));
    expect(await waiting(ada.token)).toContain(rec);
    await post(ada.token, rec, text('answer'));
    expect(await waiting(ada.token)).not.toContain(rec);
  });
});
