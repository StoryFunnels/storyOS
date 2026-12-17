import { z } from 'zod';
import { grantRoleSchema, personalGrantRoleSchema } from './access';

/**
 * Ticket #1425 — TEAMS: share a space or database with a group of people at a level, instead of person by person.
 *
 * The decided model (ticket #1021, 2026-12-12; docs/decisions/ADR-0019-teams.md):
 *  - a team is workspace-scoped and has a name; a person can be in several teams;
 *  - a space or database is shared with a team at a rung of the EXISTING ladder (viewer / commenter / contributor / editor / creator);
 *  - effective access = the max over (role baseline, team grants, personal grants), EXCEPT a personal grant that `overrides_teams`
 *    (an explicit exception) wins over that person's team grants on the same space or database, even when it is lower;
 *  - a member in no team sees only what is not restricted, and a workspace with no teams behaves exactly as before.
 */

export const teamNameSchema = z.string().trim().min(1).max(80);

/** Exactly one of the two scopes a TEAM can be shared on (a record cannot be shared with a team). */
function exactlyOneOf(v: { space_id?: string; database_id?: string }): boolean {
  return [v.space_id, v.database_id].filter(Boolean).length === 1;
}

export const teamGrantInputSchema = z
  .object({
    space_id: z.uuid().optional(),
    database_id: z.uuid().optional(),
    role: grantRoleSchema,
  })
  .refine(exactlyOneOf, { message: 'provide exactly one of space_id / database_id', path: ['space_id'] });
export type TeamGrantInput = z.infer<typeof teamGrantInputSchema>;

export const createTeamSchema = z.object({
  name: teamNameSchema,
  /** Optional initial members (user ids of people in this workspace). */
  user_ids: z.array(z.string().min(1)).max(500).optional(),
});

export const updateTeamSchema = z.object({ name: teamNameSchema });

export const setTeamMembersSchema = z.object({ user_ids: z.array(z.string().min(1)).max(500) });
export const addTeamMemberSchema = z.object({ user_id: z.string().min(1) });

/** Bulk save of a TEAM's access list: replaces every space/database grant the team holds with exactly this list. */
export const saveTeamAccessSchema = z.object({ grants: z.array(teamGrantInputSchema).max(500) });

/** One personal grant in a person's access list. `overrides_teams` marks an explicit exception (it wins over the person's team grants, even when lower). */
export const personAccessGrantSchema = z
  .object({
    space_id: z.uuid().optional(),
    database_id: z.uuid().optional(),
    role: personalGrantRoleSchema,
    overrides_teams: z.boolean().optional(),
  })
  .refine(exactlyOneOf, { message: 'provide exactly one of space_id / database_id', path: ['space_id'] });
export type PersonAccessGrantInput = z.infer<typeof personAccessGrantSchema>;

/**
 * Bulk save of a PERSON's access page: their teams (when `team_ids` is sent) and their personal space/database grants (replaced by
 * exactly this list). Record-scoped grants of a guest are not part of this page and are left alone.
 */
export const savePersonAccessSchema = z.object({
  team_ids: z.array(z.uuid()).max(100).optional(),
  grants: z.array(personAccessGrantSchema).max(500).optional(),
});

/** An invite still pending can be edited: its teams and its grants (which carry the exceptions). */
export const updateInviteSchema = z.object({
  /** Ticket #1425 — the role can change while pending. Changing to `admin` needs an admin actor (the route is admin only) and clears the grants and teams (an admin already sees everything). */
  role: z.enum(['admin', 'member', 'guest']).optional(),
  teams: z.array(z.uuid()).max(100).optional(),
  grants: z.array(z.object({
    space_id: z.uuid().optional(),
    database_id: z.uuid().optional(),
    record_id: z.uuid().optional(),
    role: personalGrantRoleSchema,
    overrides_teams: z.boolean().optional(),
  })).max(50).optional(),
});

/**
 * Where an effective level comes from. `person` = a plain personal grant (it adds to what teams give, like any other source);
 * `exception` = a personal grant with `overrides_teams`, the kind that wins over teams even when lower (and the only kind that can be No access).
 */
export const accessSourceSchema = z.discriminatedUnion('kind', [
  /** The person's workspace role decided it (an admin: everything). */
  z.object({ kind: z.literal('role') }),
  /** An OPEN (unrestricted) space or database: every member holds the member baseline there (ADR-0009: creator), no grant involved. */
  z.object({ kind: z.literal('everyone') }),
  z.object({ kind: z.literal('team'), team_id: z.uuid(), team_name: z.string() }),
  z.object({ kind: z.literal('person') }),
  z.object({ kind: z.literal('exception'), overrides_teams: z.literal(true) }),
  z.object({ kind: z.literal('none') }),
]);
export type AccessSource = z.infer<typeof accessSourceSchema>;

/** `null` level = no access (an explicit exception of `none`, or nothing gives access). */
export const effectiveAccessLevelSchema = z.enum(['viewer', 'commenter', 'contributor', 'editor', 'creator', 'admin']);

export const effectiveAccessEntrySchema = z.object({
  level: effectiveAccessLevelSchema.nullable(),
  source: accessSourceSchema,
  /** Other sources that also give access here at a lower or equal level (for the "also via" line). */
  also: z.array(accessSourceSchema),
});
export type EffectiveAccessEntry = z.infer<typeof effectiveAccessEntrySchema>;
