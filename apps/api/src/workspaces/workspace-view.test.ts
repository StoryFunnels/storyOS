import { describe, expect, it } from 'vitest';
import { workspaceAdminViewSchema, workspaceGuestViewSchema, workspaceMemberViewSchema } from '@storyos/schemas';
import { WORKSPACE_VIEW_KEYS, WORKSPACE_VIEW_SETTINGS_KEYS, workspaceView, type WorkspaceRow } from './workspace-view';

/**
 * Ticket #1446 - the builder against its own exported key lists and the shared schemas, with no database. The routes are pinned
 * in test/workspace-role-views.test.ts; this is the cheap half: a key added to a view without being added to the list (or the
 * other way round) fails here before anything boots.
 */
const row = {
  id: '11111111-1111-4111-8111-111111111111',
  name: 'Pinewood Roasters',
  slug: 'pinewood-roasters',
  description: 'Roasts and ships coffee',
  settings: {
    branding: { logo_url: 'https://pinewood.example/logo.png', accent_color: '#336699', note: 'not a branding key' },
    time_off: true,
    default_agent_model: 'claude-sonnet-pinewood',
    sample_record_ids: ['a', 'b', 'c'],
    linear: { api_key: 'lin_api_PINEWOODFAKE', sync_status: { skipped: [{ title: 'Pinewood skipped' }] } },
    some_future_integration: { state: 'anything' },
  },
  onboardingNudgeGuestInvitedSentAt: new Date(),
  salesSignalReason: 'fifth_database',
  activatedAt: new Date(),
  createdAt: new Date('2026-12-01T00:00:00Z'),
  updatedAt: new Date('2026-12-02T00:00:00Z'),
} as unknown as WorkspaceRow;

const sorted = (o: object) => Object.keys(o).sort();

describe('workspaceView', () => {
  it('answers exactly the listed keys per role, and validates against the shared schema', () => {
    for (const [role, schema] of [['guest', workspaceGuestViewSchema], ['member', workspaceMemberViewSchema], ['admin', workspaceAdminViewSchema]] as const) {
      const v = workspaceView(row, role);
      expect(sorted(v), role).toEqual([...WORKSPACE_VIEW_KEYS[role]].sort());
      expect(schema.safeParse(v).success, role).toBe(true);
    }
  });

  it('answers exactly the listed settings keys to a guest and a member', () => {
    expect(sorted(workspaceView(row, 'guest').settings)).toEqual([...WORKSPACE_VIEW_SETTINGS_KEYS.guest].sort());
    expect(sorted(workspaceView(row, 'member').settings)).toEqual([...WORKSPACE_VIEW_SETTINGS_KEYS.member].sort());
  });

  it('a settings key nobody has named reaches no non-admin role: the next integration is not shown by default', () => {
    for (const role of ['guest', 'member'] as const) expect(JSON.stringify(workspaceView(row, role))).not.toContain('some_future_integration');
  });

  it('the branding of a non-admin is only the two branding keys, whatever else sits under it', () => {
    expect(workspaceView(row, 'guest').settings.branding).toEqual({ logo_url: 'https://pinewood.example/logo.png', accent_color: '#336699' });
  });

  it('what is not a string or a boolean answers as the empty value', () => {
    const odd = { ...row, settings: { time_off: 'yes', default_agent_model: 7, sample_record_ids: 'x', branding: 'nope' }, description: null } as unknown as WorkspaceRow;
    expect(workspaceView(odd, 'member')).toMatchObject({ description: null, settings: { time_off: false, default_agent_model: null, sample_record_count: 0, branding: { logo_url: null, accent_color: null } } });
  });

  it('an admin keeps unnamed settings, redacted, and the member keys in their normalised form', () => {
    const w = workspaceView(row, 'admin');
    expect(w.settings.some_future_integration).toEqual({ state: 'anything' });
    expect((w.settings.linear as { api_key: string }).api_key).toBe('[redacted]');
    expect(w.settings.sample_record_count).toBe(3);
    expect(w.createdAt).toBe('2026-12-01T00:00:00.000Z');
  });

  it('says the role it is TOLD, which differs from the view only for a token bound to resources', () => {
    expect(workspaceView(row, 'guest', 'admin').role).toBe('admin');
    expect(sorted(workspaceView(row, 'guest', 'admin'))).toEqual([...WORKSPACE_VIEW_KEYS.guest].sort());
  });
});
