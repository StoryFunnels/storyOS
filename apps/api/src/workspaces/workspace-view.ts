import type { MembershipRole, WorkspaceAdminView, WorkspaceGuestView, WorkspaceMemberView } from '@storyos/schemas';
import { redactSecrets } from '../common/redact-secrets';
import type { workspaces } from '../db/schema';

/**
 * Ticket #1446 - what each role is shown of a workspace. Read packages/schemas/src/workspaces.ts first: the per-role reasons live
 * with the schemas, next to the evidence of what the web reads.
 *
 * Every view is built KEY BY KEY from the row. Nothing is spread, so a column or a settings key that is added tomorrow (the next
 * integration writes its state into `settings` the day it ships) reaches NO role until someone names it here, on purpose. That is the
 * whole difference from the denylist this replaces ("strip linear, strip github"), which leaked every new key by default.
 *
 * The name `workspaceView` and the key lists match packages/mcp/src/workspace-view.ts (ticket #1442), which allowlists what the MCP
 * TOOLS echo. The two do not replace each other: this narrows the REST contract itself, that narrows what an AI is shown even where
 * the API says more (an admin's own token).
 */
export type WorkspaceRow = typeof workspaces.$inferSelect;

/** The top-level keys each role is answered with. The test in test/workspace-role-views.test.ts pins these against the live routes. */
export const WORKSPACE_VIEW_KEYS = {
  guest: ['id', 'name', 'slug', 'role', 'settings'],
  member: ['id', 'name', 'slug', 'role', 'description', 'settings'],
  admin: ['id', 'name', 'slug', 'role', 'description', 'settings', 'createdAt', 'updatedAt'],
} as const satisfies Record<MembershipRole, readonly string[]>;

/** The `settings` keys each non-admin role is answered with (an admin is answered every stored key, redacted, plus these). */
export const WORKSPACE_VIEW_SETTINGS_KEYS = {
  guest: ['branding'],
  member: ['branding', 'time_off', 'default_agent_model', 'sample_record_count'],
} as const satisfies Record<'guest' | 'member', readonly string[]>;

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

function brandingOf(settings: Record<string, unknown>): { logo_url: string | null; accent_color: string | null } {
  const stored = asObject(settings['branding']);
  return {
    logo_url: typeof stored['logo_url'] === 'string' ? stored['logo_url'] : null,
    accent_color: typeof stored['accent_color'] === 'string' ? stored['accent_color'] : null,
  };
}

/** What a member acts on. Each is always answered (the empty value, never an absent key) so a client never has to guess "unknown". */
function memberSettingsOf(settings: Record<string, unknown>): WorkspaceMemberView['settings'] {
  const model = settings['default_agent_model'];
  const samples = settings['sample_record_ids'];
  return {
    branding: brandingOf(settings),
    time_off: settings['time_off'] === true,
    default_agent_model: typeof model === 'string' && model !== '' ? model : null,
    sample_record_count: Array.isArray(samples) ? samples.length : 0,
  };
}

/**
 * The view of one workspace for a caller whose role is `viewRole`. `role` is what the answer SAYS the caller's role is; it differs
 * from `viewRole` only where a token bound to particular spaces is shown a guest's view while its owner really is an admin.
 */
export function workspaceView(row: WorkspaceRow, viewRole: 'guest', role?: MembershipRole): WorkspaceGuestView;
export function workspaceView(row: WorkspaceRow, viewRole: 'member', role?: MembershipRole): WorkspaceMemberView;
export function workspaceView(row: WorkspaceRow, viewRole: 'admin', role?: MembershipRole): WorkspaceAdminView;
export function workspaceView(row: WorkspaceRow, viewRole: MembershipRole, role?: MembershipRole): WorkspaceGuestView | WorkspaceMemberView | WorkspaceAdminView;
export function workspaceView(row: WorkspaceRow, viewRole: MembershipRole, role: MembershipRole = viewRole): WorkspaceGuestView | WorkspaceMemberView | WorkspaceAdminView {
  const settings = asObject(row.settings);
  const identity = { id: row.id, name: row.name, slug: row.slug, role };
  if (viewRole === 'guest') {
    return { ...identity, settings: { branding: brandingOf(settings) } };
  }
  const memberSettings = memberSettingsOf(settings);
  const description = row.description ?? null;
  if (viewRole === 'member') {
    return { ...identity, description, settings: memberSettings };
  }
  // The admin's settings are every stored key as before, secrets redacted (MN-144) - the integrations an admin manages are theirs to
  // read - with the keys a member is answered laid over them, so the admin view always carries those in their normalised form.
  return {
    ...identity,
    description,
    settings: { ...asObject(redactSecrets(settings)), ...memberSettings } as WorkspaceAdminView['settings'],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
