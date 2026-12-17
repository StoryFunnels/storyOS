import { z } from 'zod';
import { agentModelSchema } from './agent-tools';
import { atLeastOneField } from './patch';
import { PALETTE } from './colors';
import { timeOffTimezoneSchema } from './time-off';
import { descriptionPatchSchema, descriptionSchema } from './descriptions';

export const membershipRoleSchema = z.enum(['admin', 'member', 'guest']);
export type MembershipRole = z.infer<typeof membershipRoleSchema>;

export const createWorkspaceSchema = z
  .object({
    /** Required to create a workspace; ignored when `invite_token` is sent (nothing is created then). */
    name: z.string().trim().min(1).max(100).optional(),
    /** #400 — a one-line "what this company is doing here". */
    description: descriptionSchema,
    slug: z
      .string()
      .regex(/^[a-z0-9](?:[a-z0-9-]{0,48}[a-z0-9])?$/, 'lowercase letters, digits and dashes')
      .optional(),
    /**
     * Ticket #1302 — an invited person's one onboarding call. With a token the invite is ACCEPTED and no workspace is created
     * (the response is the workspace they joined, `joined_via_invite: true`); a token that cannot be accepted refuses and creates
     * nothing, so an invite path can never end in a stray empty workspace.
     */
    invite_token: z.string().min(16).max(256).optional(),
  })
  .refine((v) => v.invite_token !== undefined || v.name !== undefined, {
    message: 'name is required to create a workspace',
    path: ['name'],
  });

/**
 * #539 — an agency operator's own brand on the public portal page (the
 * shared-view page at /v/[token]). Deliberately NOT the closed
 * `spaceColorSchema`/`databaseColorSchema` ten-value palette below: those
 * exist so an internal entity's color is one of a small, themed set: this is
 * the OPPOSITE case — an operator's own brand color, which by definition
 * isn't one of ours. A strict hex pattern is the bound instead, so a stored
 * value can only ever become a CSS color, never markup or a script URL.
 * `logo_url` is bounded to `https://` for the same reason — never `data:`,
 * `javascript:`, or a relative path that could be reinterpreted server-side.
 * Both null-clearable independent of each other (a partial merge, applied in
 * WorkspacesService.update the same read-modify-write way `private_attachments`
 * already is).
 */
export const workspaceBrandingSchema = z.object({
  logo_url: z
    .string()
    .trim()
    .max(2048)
    .refine((u) => u.startsWith('https://'), 'must be an https:// URL')
    .pipe(z.url())
    .nullable()
    .optional(),
  accent_color: z
    .string()
    .trim()
    .regex(/^#[0-9a-fA-F]{6}$/, 'hex color like #3366ff')
    .nullable()
    .optional(),
});
export type WorkspaceBranding = z.infer<typeof workspaceBrandingSchema>;

export const updateWorkspaceSchema = atLeastOneField(z.object({
  name: z.string().trim().min(1).max(100).optional(),
  /** #201: when on, `GET /files/:id` (inline editor-image serve) also requires
   * an authenticated, access-checked request instead of relying on the id being
   * unguessable. Off by default — existing capability-URL behavior is
   * unchanged. Mechanism only; no billing-tier gate is enforced here. */
  private_attachments: z.boolean().optional(),
  /** #848/#867 — may a non-human author (a token or a connected AI) create/update a skill at `shared`,
   * with an omitted visibility resolving to `shared`? ON BY DEFAULT in every workspace (the founder's
   * ruling, ADR-0010); only an explicit `false` turns it off. `members` and `public` stay human-only
   * whatever this says. Settable ONLY from a human-sourced request: the controller refuses the key
   * from any other source, either value, because a switch an agent can flip is decorative. */
  agents_may_publish_skills: z.boolean().optional(),
  /** #1180 — the model every agent on a Runner uses unless its own `model` says otherwise. null clears it (= the customer's own tool
   * default). A cost decision for the whole workspace: settable ONLY from a human-sourced admin request, same reasoning as above. */
  default_agent_model: agentModelSchema.nullable().optional(),
  /** Time off (ticket #1403) — the team calendar, OFF by default; the workspace's own admin switches it in Settings → General. */
  time_off: z.boolean().optional(),
  /** Ticket #1436 — "Bookings need approval": off by default. Turning it off approves everything still pending. */
  time_off_approvals: z.boolean().optional(),
  /** Ticket #1436 — sick leave is never asked for in advance: exempt from approval (default true); false = it needs approval too. */
  time_off_sick_exempt: z.boolean().optional(),
  /** Ticket #1435 - "Say who is out each morning": one message per working day, only when someone is away. Off by default. */
  time_off_whos_out: z.boolean().optional(),
  /** Ticket #1435 - "Show leave types to everyone": off by default, so a teammate's sick / unpaid / named leave reads as "away" in the feed and the message. */
  time_off_show_leave_types: z.boolean().optional(),
  /** Ticket #1435 - the zone that decides "this morning" for the who's-out message (default UTC). null clears it. */
  time_off_timezone: timeOffTimezoneSchema.nullable().optional(),
  /**
   * Ticket #1436 - turning approvals OFF approves every request still waiting, so the switch must say how many it expects: when requests
   * are waiting and this is missing or stale, the PATCH is refused (409 `time_off_pending_confirm`, `meta.pending_count`) and nothing changes.
   */
  approve_pending_count: z.number().int().min(0).optional(),
  /** #400 — null clears it. */
  description: descriptionPatchSchema,
  /** #539 — merged over the existing value; a field omitted here is left
   * alone, one explicitly `null` is cleared. See workspaceBrandingSchema. */
  branding: workspaceBrandingSchema.optional(),
}));

/**
 * Ticket #1446 - what each ROLE is shown of a workspace by `GET /workspaces`, `GET /workspaces/:ws` and the PATCH that edits it.
 *
 * The route used to answer with the whole `workspaces` row, and `settings` is a shared jsonb bag the integrations also write
 * into: the Linear sync status (every skipped issue's title), team cutover history, GitHub ignored-delivery counts, and "[redacted]"
 * placeholders that name which secrets exist. Every role - a guest included - was told all of it. Now there are three views, each an
 * ALLOWLIST built key by key (apps/api/src/workspaces/workspace-view.ts): a key reaches a role only by being named here and there,
 * in a commit the per-role key tests in test/workspace-role-views.test.ts make you touch. A denylist ("strip linear, strip github")
 * is only as current as the last person who remembered to edit it, and the next integration would leak by default.
 *
 * WHAT EACH ROLE NEEDS, from what the web reads (not from what seemed plausible):
 *  - guest: id, name, slug, role (sidebar, settings header, the API-token page's workspace list), branding (the operator's brand).
 *    Not `time_off`: the calendar is member-and-up on the server (`@MinRole('member')`) and the sidebar already hides it from a guest.
 *    Not `description` (read only by Settings > General, which is admin-only) or `default_agent_model` (the guest's agent page masks it).
 *  - member: the guest view plus `description`, `time_off` (the sidebar's Time off entry), `default_agent_model` (the agent page's
 *    "workspace default" line), and `sample_record_count` (the home page's "Remove sample data" bar; a member may remove them).
 *  - admin: the member view plus every setting as stored, secrets still `[redacted]` exactly as before, plus the row's two timestamps.
 *    The row's internal columns (nudge, sales-signal and activation bookkeeping) are no role's business and are in no view.
 *
 * `role` is the caller's role in THIS workspace. A token or agent is shown the view of its member's role, never more; a token bound
 * to particular spaces or databases is a guest here, whatever role its owner holds.
 */
export const workspaceBrandingViewSchema = z.object({
  logo_url: z.string().nullable(),
  accent_color: z.string().nullable(),
});

const workspaceViewBase = {
  id: z.string().uuid(),
  name: z.string(),
  slug: z.string(),
  role: membershipRoleSchema,
};

export const workspaceGuestViewSchema = z.object({
  ...workspaceViewBase,
  settings: z.object({ branding: workspaceBrandingViewSchema }),
});
export type WorkspaceGuestView = z.infer<typeof workspaceGuestViewSchema>;

const workspaceMemberSettingsShape = {
  branding: workspaceBrandingViewSchema,
  /** Always answered: absent would read as "unknown" and invite a guess. */
  time_off: z.boolean(),
  /** null = nothing set: an agent passes no model and its tool uses its own default. */
  default_agent_model: z.string().nullable(),
  /** How many sample records templates created and nobody has removed; the ids stay with the admin view. */
  sample_record_count: z.number().int().nonnegative(),
};

export const workspaceMemberViewSchema = z.object({
  ...workspaceViewBase,
  description: z.string().nullable(),
  settings: z.object(workspaceMemberSettingsShape),
});
export type WorkspaceMemberView = z.infer<typeof workspaceMemberViewSchema>;

export const workspaceAdminViewSchema = z.object({
  ...workspaceViewBase,
  description: z.string().nullable(),
  /** Every setting as stored, secrets `[redacted]`; the keys named here are always answered, the rest (integrations, switches) are as stored. */
  settings: z
    .object({
      ...workspaceMemberSettingsShape,
      agents_may_publish_skills: z.boolean().optional(),
      private_attachments: z.boolean().optional(),
    })
    .catchall(z.unknown()),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceAdminView = z.infer<typeof workspaceAdminViewSchema>;

/** What `GET /workspaces/:ws` answers: one of the three, by the caller's role. */
export const workspaceViewSchema = z.union([workspaceAdminViewSchema, workspaceMemberViewSchema, workspaceGuestViewSchema]);
export type WorkspaceView = z.infer<typeof workspaceViewSchema>;

/**
 * #399 — DERIVED. Was byte-identical to `databaseColorSchema`: a third copy of
 * the same ten values, which is how the count in this ticket went from two to
 * three when somebody looked.
 */
export const spaceColorSchema = z.enum(PALETTE);

/**
 * #283: this schema only bounds length — it doesn't reject raw emoji, because
 * the actual invariant ("only `set:<name>` refs get persisted") is enforced
 * one layer down, in SpacesService.create/update (via
 * `normalizeIconInput` from `@storyos/schemas/icons`). That's deliberate: a
 * zod `.transform()` here would only run for requests that go through this
 * DTO, but templates and integrations (linear.service.ts, github.service.ts,
 * agents.service.ts) construct spaces by calling SpacesService directly,
 * bypassing this schema entirely. Normalizing in the service is the only
 * choke point that covers every entry point.
 */
export const createSpaceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  icon: z.string().max(48).optional(),
  color: spaceColorSchema.optional(),
  /** #400 — a one-line "what this area of work is". */
  description: descriptionSchema,
});

export const updateSpaceSchema = atLeastOneField(z.object({
  name: z.string().trim().min(1).max(100).optional(),
  icon: z.string().max(48).nullable().optional(),
  color: spaceColorSchema.nullable().optional(),
  position: z.number().int().optional(),
  /** #400 — null clears it. */
  description: descriptionPatchSchema,
  /** #742 finding 04 — presentational sidebar group; null ungroups. */
  groupId: z.string().uuid().nullable().optional(),
  /** #943 / ADR-0018 — restrict the space to people with an access grant (admins only; admins always see it). */
  restricted: z.boolean().optional(),
}));

import { grantScopeSchema } from './access';

/**
 * #417 — deleting a space is the LARGEST destructive action in the product.
 *
 * `spaces → databases → records` is a hard-delete CASCADE at the database level.
 * Records have soft-delete for the trash, but a cascade removes the rows
 * outright, so the trash cannot help: every record in every database in the
 * space is gone, unrecoverably, in one statement.
 *
 * The guard mirrors `deleteDatabaseSchema` deliberately — a space is a strictly
 * larger blast radius than a database, so it cannot ask for less. Typing the
 * name is the API-level equivalent of "type the name to delete".
 *
 * Optional, because an EMPTY space has nothing to lose: the service requires it
 * only when the space still holds databases. Demanding a typed name to remove an
 * empty scratch space would be friction that teaches people to ignore the
 * prompt, which is how a real one gets confirmed on autopilot.
 */
export const deleteSpaceSchema = z
  .object({
    /** Must equal the space name exactly. Required only when the space is not empty. */
    confirm: z.string().optional(),
  })
  /*
   * `.default({})` so an ABSENT body parses instead of 422-ing.
   *
   * Not cosmetic: the DTO's validation pipe runs BEFORE the controller's
   * `assertSpace`, so a required body made a guest deleting a space they cannot
   * see get 422 instead of 404 — confirming the space exists. `permissions-epic`
   * asserts 404 there precisely so the API never reveals that ("must 404 — not
   * even confirm it exists"), and this change broke it until the default was
   * added. An empty body is a legitimate call: it is how you delete an empty
   * space.
   */
  .default({});

export const createInviteSchema = z
  .object({
    email: z.email(),
    role: membershipRoleSchema,
    /** Required for guests (ADR-0007): what they can access, at which role. */
    grants: z.array(grantScopeSchema).min(1).max(50).optional(),
    /** Ticket #1425 — teams the person joins on accept (members and guests). Editable while the invite is pending. */
    teams: z.array(z.uuid()).max(100).optional(),
  })
  .refine((v) => v.role !== 'guest' || (v.grants && v.grants.length > 0) || (v.teams && v.teams.length > 0), {
    message: 'guest invites require at least one grant or team',
    path: ['grants'],
  });

export const acceptInviteSchema = z.object({
  token: z.string().min(16),
});

/**
 * Ticket #1302 — what an unauthenticated visitor holding an invite link may learn about it: who invited them, to what, for which
 * address, and whether it still works. Nothing else is exposed (no ids, no role, no other invites). `not_found` covers a token that
 * never existed, one that is malformed and one that was replaced by a resend or a re-invite — all with the same body, so a token
 * cannot be probed. When status is `not_found` every other field is null.
 *
 * Ticket #1304: `revoked` is a fourth readable state. A revoke keeps the row (a tombstone), so a revoked link reads like an expired
 * or used one: inviter_name, workspace_name, workspace_logo_url and invited_email are filled, and the screen can say "revoked, ask
 * <inviter>". Accepting a revoked token is refused with code `invite_revoked` (404), on both accept routes.
 */
export const inviteDetailsStatusSchema = z.enum(['valid', 'expired', 'used', 'revoked', 'not_found']);
export const inviteDetailsResponseSchema = z.object({
  status: inviteDetailsStatusSchema,
  inviter_name: z.string().nullable(),
  workspace_name: z.string().nullable(),
  workspace_logo_url: z.string().nullable(),
  invited_email: z.string().nullable(),
});
export type InviteDetailsStatus = z.infer<typeof inviteDetailsStatusSchema>;
export type InviteDetailsResponse = z.infer<typeof inviteDetailsResponseSchema>;

/**
 * #177: shape returned by both `POST /invites` and `POST /invites/:invite/resend`.
 * `accept_url` is the plaintext token link — only ever available at (re)send
 * time, since the token itself is stored hashed and never round-trips again.
 */
export const inviteSentResponseSchema = z.object({
  id: z.string(),
  email: z.string(),
  role: membershipRoleSchema,
  accept_url: z.string(),
});
export type InviteSentResponse = z.infer<typeof inviteSentResponseSchema>;

export const updateMemberSchema = z.object({
  role: membershipRoleSchema.optional(),
});
