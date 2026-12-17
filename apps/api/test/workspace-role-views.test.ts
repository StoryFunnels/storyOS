import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createTestApp } from './helpers/app';
import { signUpUser } from './helpers/users';
import { call, joinAs, type Person } from './helpers/members';
import { DB } from '../src/db/db.module';
import type { Db } from '../src/db/client';
import { workspaces } from '../src/db/schema';

/**
 * Ticket #1446 - `GET /workspaces` and `GET /workspaces/:ws` returned the whole workspaces row to every role, guests included:
 * the Linear sync status (with skipped issue titles), team cutover history, GitHub delivery counts, "[redacted]" placeholders that
 * say which secrets exist, and internal columns. The answer is now one of three ALLOWLISTED views, chosen by the caller's role.
 *
 * What this file pins, and why each assertion is shaped the way it is:
 *  - The EXACT key set per role, not "does not contain X". A denylist test passes for every key nobody thought of; an exact set
 *    fails the day anyone adds a key to a view without choosing a role for it.
 *  - The seeded workspace carries every kind of thing that must NOT leak (integration blobs, a skipped title, a cutover, a sealed
 *    secret, internal columns), written straight into the row with FAKE Pinewood data, so the exact-set assertion has something to
 *    catch. A fixture with an empty `settings` would pass for a view that forgot to filter.
 *  - Every route that returns the row: the list, the single read, PATCH, and POST /workspaces with an invite token.
 */
let app: NestFastifyApplication;
let admin: Person;
let member: Person;
let guest: Person;
let ws: string;
let space: string;

const SKIPPED_TITLE = 'Pinewood confidential roadmap: skipped by the sync';
const FAKE_GITHUB_TOKEN = 'ghp_PINEWOODFAKE0000000000000000000000';
const FAKE_LINEAR_KEY = 'lin_api_PINEWOODFAKE';

/** What each role may be told. The keys here ARE the contract: change one only by changing the ticket's decision. */
const GUEST_TOP = ['id', 'name', 'role', 'settings', 'slug'];
const MEMBER_TOP = ['description', 'id', 'name', 'role', 'settings', 'slug'];
const ADMIN_TOP = ['createdAt', 'description', 'id', 'name', 'role', 'settings', 'slug', 'updatedAt'];
const GUEST_SETTINGS = ['branding'];
const MEMBER_SETTINGS = ['branding', 'default_agent_model', 'sample_record_count', 'time_off'];

const keys = (o: unknown) => Object.keys(o as object).sort();

/** Words that must appear in NO non-admin response, whatever the key holding them is called. */
const FORBIDDEN_FOR_NON_ADMIN = [
  'linear', 'github', 'slack', 'cutover', 'cut_over', 'team_ownership', 'sync_status', 'skipped', SKIPPED_TITLE, '[redacted]',
  'webhook_signing_secret', 'private_attachments', 'agents_may_publish_skills', 'sample_record_ids', FAKE_GITHUB_TOKEN, FAKE_LINEAR_KEY,
  'onboardingNudge', 'salesSignal', 'activatedAt',
];

beforeAll(async () => {
  app = await createTestApp();
  const owner = await signUpUser(app, 'Views Admin');
  ws = (await call(app, owner.token, 'POST', '/workspaces', { name: 'Pinewood Roasters' })).json().id;
  const me = (await call(app, owner.token, 'GET', '/me')).json();
  admin = { token: owner.token, email: owner.email, id: me.id };
  space = (await call(app, admin.token, 'GET', `/workspaces/${ws}/spaces`)).json()[0].id;
  member = await joinAs(app, admin.token, ws, 'Views Member', 'member');
  guest = await joinAs(app, admin.token, ws, 'Views Guest', 'guest', [{ space_id: space, role: 'viewer' }]);

  // The real settings routes, so what is stored has the shape the product stores.
  const patch = await call(app, admin.token, 'PATCH', `/workspaces/${ws}`, {
    description: 'Roasts and ships coffee',
    time_off: true,
    default_agent_model: 'claude-sonnet-pinewood',
    agents_may_publish_skills: false,
    private_attachments: true,
    branding: { logo_url: 'https://pinewood.example/logo.png', accent_color: '#336699' },
  });
  expect(patch.statusCode, patch.body).toBe(200);

  // What the integrations and housekeeping write into the same jsonb bag and the same row. FAKE data only.
  const db = app.get<Db>(DB);
  const row = await db.query.workspaces.findFirst({ where: eq(workspaces.id, ws) });
  await db
    .update(workspaces)
    .set({
      settings: {
        ...((row!.settings as Record<string, unknown>) ?? {}),
        linear: {
          api_key: FAKE_LINEAR_KEY,
          team_keys: ['PIN'],
          team_ownership: { PIN: { owner: 'storyos', cut_over_at: '2026-12-01T00:00:00.000Z', changed_by: 'Pinewood Admin' } },
          sync_status: { state: 'ok', skipped: [{ identifier: 'PIN-7', title: SKIPPED_TITLE }] },
        },
        github: { token: FAKE_GITHUB_TOKEN, webhook_secret: 'whsec_PINEWOODFAKE', ignored_deliveries: { push: 41 } },
        slack: { bot_token: 'xoxb-PINEWOODFAKE' },
        webhook_signing_secret: 'sign_PINEWOODFAKE',
        sample_record_ids: ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002'],
      },
      salesSignalReason: 'fifth_database',
      activatedAt: new Date('2026-12-02T00:00:00Z'),
      onboardingNudgeGuestInvitedSentAt: new Date('2026-12-03T00:00:00Z'),
    })
    .where(eq(workspaces.id, ws));
}, 120_000);
afterAll(async () => {
  await app.close();
});

const single = async (p: Person) => (await call(app, p.token, 'GET', `/workspaces/${ws}`)).json();
const listed = async (p: Person) => ((await call(app, p.token, 'GET', '/workspaces')).json() as Array<{ id: string; settings: Record<string, unknown> }>).find((w) => w.id === ws)!;

describe('ticket #1446 - GET /workspaces/:ws by role', () => {
  it('a guest is shown the guest view: identity and branding, nothing else', async () => {
    const w = await single(guest);
    expect(keys(w)).toEqual(GUEST_TOP);
    expect(keys(w.settings)).toEqual(GUEST_SETTINGS);
    expect(w).toMatchObject({ id: ws, name: 'Pinewood Roasters', role: 'guest', settings: { branding: { logo_url: 'https://pinewood.example/logo.png', accent_color: '#336699' } } });
  });

  it('a member is shown the member view: the guest view plus what a member acts on', async () => {
    const w = await single(member);
    expect(keys(w)).toEqual(MEMBER_TOP);
    expect(keys(w.settings)).toEqual(MEMBER_SETTINGS);
    expect(w).toMatchObject({ role: 'member', description: 'Roasts and ships coffee' });
    expect(w.settings).toMatchObject({ time_off: true, default_agent_model: 'claude-sonnet-pinewood', sample_record_count: 2 });
  });

  it('an admin keeps what Settings needs: every setting, with secrets still redacted', async () => {
    const w = await single(admin);
    expect(keys(w)).toEqual(ADMIN_TOP);
    expect(w).toMatchObject({ role: 'admin' });
    expect(w.settings).toMatchObject({
      time_off: true,
      default_agent_model: 'claude-sonnet-pinewood',
      agents_may_publish_skills: false,
      private_attachments: true,
      branding: { logo_url: 'https://pinewood.example/logo.png', accent_color: '#336699' },
      sample_record_count: 2,
    });
    // The integration state an admin manages is still theirs to read ...
    expect(w.settings.linear.team_ownership.PIN.owner).toBe('storyos');
    expect(w.settings.github.ignored_deliveries).toEqual({ push: 41 });
    // ... but a secret is never served, exactly as before.
    expect(w.settings.linear.api_key).toBe('[redacted]');
    expect(w.settings.github.token).toBe('[redacted]');
    expect(w.settings.slack.bot_token).toBe('[redacted]');
    expect(w.settings.webhook_signing_secret).toBe('[redacted]');
    const body = JSON.stringify(w);
    for (const secret of [FAKE_GITHUB_TOKEN, FAKE_LINEAR_KEY, 'xoxb-PINEWOODFAKE', 'sign_PINEWOODFAKE', 'whsec_PINEWOODFAKE']) expect(body).not.toContain(secret);
  });

  it('the admin view drops the internal columns too: nudge, sales-signal and activation bookkeeping are nobody\'s API', async () => {
    const body = JSON.stringify(await single(admin));
    for (const internal of ['onboardingNudge', 'salesSignal', 'activatedAt']) expect(body).not.toContain(internal);
  });

  it('nothing a non-admin is shown contains integration, cutover, secret-placeholder or internal text, whatever the key is called', async () => {
    for (const [who, p] of [['guest', guest], ['member', member]] as const) {
      const body = JSON.stringify(await single(p));
      for (const word of FORBIDDEN_FOR_NON_ADMIN) expect(body, `${who} must not be shown "${word}"`).not.toContain(word);
    }
  });
});

describe('ticket #1446 - GET /workspaces (the list) by role', () => {
  it('lists the same view per role as the single read', async () => {
    expect(keys(await listed(guest))).toEqual(GUEST_TOP);
    expect(keys((await listed(guest)).settings)).toEqual(GUEST_SETTINGS);
    expect(keys(await listed(member))).toEqual(MEMBER_TOP);
    expect(keys((await listed(member)).settings)).toEqual(MEMBER_SETTINGS);
    expect(keys(await listed(admin))).toEqual(ADMIN_TOP);
  });

  it('the list carries no forbidden text for a guest or a member', async () => {
    for (const p of [guest, member]) {
      const body = (await call(app, p.token, 'GET', '/workspaces')).body;
      for (const word of FORBIDDEN_FOR_NON_ADMIN) expect(body, `"${word}"`).not.toContain(word);
    }
  });

  it('one person who is an admin in one workspace and a guest in another is shown each by that workspace\'s role', async () => {
    const other = (await call(app, guest.token, 'POST', '/workspaces', { name: 'Their own shop' })).json().id as string;
    const all = (await call(app, guest.token, 'GET', '/workspaces')).json() as Array<{ id: string; role: string; settings: object }>;
    expect(keys(all.find((w) => w.id === ws)!)).toEqual(GUEST_TOP);
    expect(keys(all.find((w) => w.id === other)!)).toEqual(ADMIN_TOP);
  });
});

describe('ticket #1446 - every other route that returns the row', () => {
  it('PATCH /workspaces/:ws answers with the admin view, secrets still redacted', async () => {
    const res = await call(app, admin.token, 'PATCH', `/workspaces/${ws}`, { name: 'Pinewood Roasters' });
    expect(res.statusCode, res.body).toBe(200);
    expect(keys(res.json())).toEqual(ADMIN_TOP);
    expect(res.json().role).toBe('admin');
    expect(res.json().settings.github.token).toBe('[redacted]');
    expect(res.body).not.toContain('onboardingNudge');
  });

  it('POST /workspaces creates and answers with the admin view of the NEW workspace', async () => {
    const maker = await signUpUser(app, 'Views Maker');
    const res = await call(app, maker.token, 'POST', '/workspaces', { name: 'Fresh Pinewood' });
    expect(res.statusCode, res.body).toBe(201);
    expect(keys(res.json())).toEqual(ADMIN_TOP);
    expect(res.json().role).toBe('admin');
  });

  it('POST /workspaces with an invite token answers with the view of the role the person JOINED as, never the full row', async () => {
    const person = await signUpUser(app, 'Views Joiner');
    const inv = await call(app, admin.token, 'POST', `/workspaces/${ws}/invites`, { email: person.email, role: 'guest', grants: [{ space_id: space, role: 'viewer' }] });
    expect(inv.statusCode, inv.body).toBe(201);
    const token = new URL(inv.json().accept_url).searchParams.get('token')!;
    const res = await call(app, person.token, 'POST', '/workspaces', { invite_token: token });
    expect(res.statusCode, res.body).toBe(201);
    expect(keys(res.json()).filter((k) => k !== 'joined_via_invite')).toEqual(GUEST_TOP);
    expect(res.json().joined_via_invite).toBe(true);
    for (const word of FORBIDDEN_FOR_NON_ADMIN) expect(res.body, `"${word}"`).not.toContain(word);
  });
});

describe('ticket #1446 - tokens and agents are never shown more than their member role', () => {
  it('a personal access token sees exactly its member\'s view: a member\'s token is the member view, an admin\'s is the admin view', async () => {
    const memberPat = (await call(app, member.token, 'POST', '/me/tokens', { name: 'member token', workspace_id: ws })).json().token as string;
    const adminPat = (await call(app, admin.token, 'POST', '/me/tokens', { name: 'admin token', workspace_id: ws })).json().token as string;
    expect(keys(await single({ ...member, token: memberPat }))).toEqual(MEMBER_TOP);
    expect(keys(await single({ ...admin, token: adminPat }))).toEqual(ADMIN_TOP);
    expect(keys(await listed({ ...member, token: memberPat }))).toEqual(MEMBER_TOP);
  });

  it('a token bound to particular spaces or databases is a guest on the list too, whatever role its owner holds', async () => {
    const bound = await call(app, admin.token, 'POST', '/me/tokens', { name: 'bound admin', workspace_id: ws, scope: 'read', resource_scope: { space_ids: [space], database_ids: [] } });
    expect(bound.statusCode, bound.body).toBe(201);
    const res = await call(app, bound.json().token as string, 'GET', '/workspaces');
    expect(res.statusCode, res.body).toBe(200);
    const w = (res.json() as Array<{ id: string }>).find((x) => x.id === ws)!;
    expect(keys(w)).toEqual(GUEST_TOP);
    for (const word of FORBIDDEN_FOR_NON_ADMIN) expect(res.body, `"${word}"`).not.toContain(word);
  });
});

describe('ticket #1446 - what the views must KEEP', () => {
  it('an unset workspace still answers the keys a role needs, as the empty value, not as an absent key', async () => {
    const maker = await signUpUser(app, 'Views Blank');
    const blank = (await call(app, maker.token, 'POST', '/workspaces', { name: 'Blank Pinewood' })).json().id as string;
    const m = await joinAs(app, maker.token, blank, 'Blank Member', 'member');
    const w = (await call(app, m.token, 'GET', `/workspaces/${blank}`)).json();
    expect(w.settings).toEqual({ branding: { logo_url: null, accent_color: null }, default_agent_model: null, sample_record_count: 0, time_off: false });
    expect(w.description).toBeNull();
  });

  it('a non-member still gets the same 404 as before, and nothing of the workspace', async () => {
    const stranger = await signUpUser(app, 'Views Stranger');
    const res = await call(app, stranger.token, 'GET', `/workspaces/${ws}`);
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('Pinewood');
  });
});
