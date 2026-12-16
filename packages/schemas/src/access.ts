import { z } from 'zod';

/**
 * ADR-0007: graded scope access. `contributor` (MN-121) = read + create + update
 * records, no delete. Not a billing boundary: a guest is free at every rung (ticket #1258).
 */
export const grantRoleSchema = z.enum([
  'viewer',
  'commenter',
  'contributor',
  'editor',
  'creator',
]);
export type GrantRoleInput = z.infer<typeof grantRoleSchema>;

/**
 * Ticket #1425 — the level of a PERSONAL grant: the ladder, plus `none` = an explicit "No access". `none` is only valid together with
 * `overrides_teams: true` on a restricted space or database (the API says 422 otherwise); a TEAM grant never carries it.
 */
export const personalGrantRoleSchema = z.enum(['viewer', 'commenter', 'contributor', 'editor', 'creator', 'none']);

/** #472 — exactly one of the three scopes, the general form (a 2-way XOR
 * doesn't extend to three by chaining `!==`). */
function exactlyOneScope(v: { space_id?: string; database_id?: string; record_id?: string }): boolean {
  return [v.space_id, v.database_id, v.record_id].filter(Boolean).length === 1;
}

export const grantScopeSchema = z
  .object({
    space_id: z.uuid().optional(),
    database_id: z.uuid().optional(),
    /** #472 — third scope: one specific record. */
    record_id: z.uuid().optional(),
    role: personalGrantRoleSchema,
    /** Ticket #1425 — an explicit exception: this personal grant wins over the person's TEAM grants on the same scope, even when lower. */
    overrides_teams: z.boolean().optional(),
  })
  .refine(exactlyOneScope, {
    message: 'provide exactly one of space_id / database_id / record_id',
    path: ['space_id'],
  });

export const createGrantSchema = z
  .object({
    user_id: z.string().min(1),
    space_id: z.uuid().optional(),
    database_id: z.uuid().optional(),
    record_id: z.uuid().optional(),
    role: personalGrantRoleSchema,
    /** Ticket #1425 — see grantScopeSchema. */
    overrides_teams: z.boolean().optional(),
  })
  .refine(exactlyOneScope, {
    message: 'provide exactly one of space_id / database_id / record_id',
    path: ['space_id'],
  });
