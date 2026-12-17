import type { Client } from './client.js';
import { unwrap } from './client.js';

/**
 * Name-or-id resolution (MN-076). IDs only ever come from a prior tool result or
 * these resolvers — the model never invents them. Accepting human names/slugs is
 * the "easy" half; resolving them server-truthfully is the "non-hallucinated" half.
 */

export interface WorkspaceRef {
  id: string;
  name: string;
  slug?: string;
  role?: string;
  /** #400 — the workspace's own purpose line, returned by list_workspaces. */
  description?: string | null;
}

export interface DatabaseRef {
  id: string;
  name: string;
  apiSlug?: string;
  spaceId?: string;
  spaceSlug?: string | null;
  /** Canonical cross-space reference: `space/database` (MN-153). */
  qualifiedSlug?: string;
  icon?: string | null;
  /** #400 — the database's own purpose line, surfaced by list_databases. */
  description?: string | null;
  /** Ticket #1363 — the prefix of this database's record identifiers, when it has one. */
  identifierPrefix?: string | null;
}

/** Ticket #1407 - a brand-new account has no workspace, and the next step is a tool, not the web app. */
export const NO_WORKSPACE_YET =
  'This account has no workspace yet. Ask the person what to call theirs, then call create_workspace with that name (optionally a starter template slug from list_templates). After that: apply_template, or build a database.';

export async function listWorkspaces(client: Client): Promise<WorkspaceRef[]> {
  return unwrap<WorkspaceRef[]>(client.GET('/api/v1/workspaces'));
}

export async function resolveWorkspace(client: Client, ref: string): Promise<WorkspaceRef> {
  const list = await listWorkspaces(client);
  const lower = ref.trim().toLowerCase();
  const exact = list.find((w) => w.id === ref || w.name.toLowerCase() === lower || w.slug?.toLowerCase() === lower);
  if (exact) return exact;
  const partial = list.filter((w) => w.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new Error(`"${ref}" matches multiple workspaces: ${partial.map((w) => w.name).join(', ')}. Be more specific.`);
  }
  if (list.length === 0) throw new Error(NO_WORKSPACE_YET);
  throw new Error(`No workspace matches "${ref}". Available: ${list.map((w) => w.name).join(', ') || '(none)'}.`);
}

export async function listDatabases(client: Client, workspaceId: string): Promise<DatabaseRef[]> {
  // The list op under-documents its {ws} path param in the OpenAPI spec, so the
  // typed client rejects it though the substitution works at runtime (as in the web).
  return unwrap<DatabaseRef[]>(
    client.GET('/api/v1/workspaces/{ws}/databases', { params: { path: { ws: workspaceId } } } as never),
  );
}

/** How a candidate reads back to the model when it must disambiguate (MN-153). */
const qualify = (d: DatabaseRef) => d.qualifiedSlug ?? (d.spaceSlug ? `${d.spaceSlug}/${d.apiSlug ?? d.name}` : d.name);

/**
 * A workspace's saved skill (#41), as returned by the skills API (SkillsService.list /
 * .get already enforce personal-vs-shared visibility server-side — this is just the
 * client-side read shape, same fields as @storyos/schemas' SkillSummary but declared
 * locally so this module doesn't need a value import from the zod-bearing barrel).
 */
export interface SkillRef {
  id: string;
  name: string;
  description: string;
  when_to_use: string;
  instructions: string;
  examples: Array<{ input: string; output: string }>;
  /** personal = "Only me" · members = named people · shared = the workspace · public = anyone with the link. */
  visibility: 'personal' | 'members' | 'shared' | 'public';
  version?: string;
  editable: boolean;
  source_template: string | null;
  /** #442 — who authored it, derived from the request's auth server-side. */
  source?: 'human' | 'agent' | 'automation' | 'mcp' | 'import';
}

export async function listSkills(client: Client, workspaceId: string): Promise<SkillRef[]> {
  const res = await unwrap<{ data: SkillRef[] }>(
    client.GET('/api/v1/workspaces/{ws}/skills', { params: { path: { ws: workspaceId } } } as never),
  );
  return res.data;
}

/** Name-or-id resolution for a skill (MN-076 convention): ids only ever come from a
 * prior list_skills call; a bare name must be unambiguous among what this caller can see. */
export async function resolveSkill(client: Client, workspaceId: string, ref: string): Promise<SkillRef> {
  const list = await listSkills(client, workspaceId);
  const byId = list.find((s) => s.id === ref);
  if (byId) return byId;

  const lower = ref.trim().toLowerCase();
  const bare = list.filter((s) => s.name.toLowerCase() === lower);
  if (bare.length === 1) return bare[0]!;
  if (bare.length > 1) {
    throw new Error(`"${ref}" matches ${bare.length} skills. Use its id (from list_skills) to disambiguate.`);
  }

  const partial = list.filter((s) => s.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new Error(`"${ref}" matches multiple skills: ${partial.map((s) => s.name).join(', ')}. Be more specific, or pass its id.`);
  }
  throw new Error(`No skill matches "${ref}" in this workspace. Available: ${list.map((s) => s.name).join(', ') || '(none)'}.`);
}

export async function resolveDatabase(client: Client, workspaceId: string, ref: string): Promise<DatabaseRef> {
  const list = await listDatabases(client, workspaceId);
  const lower = ref.trim().toLowerCase();

  // ids and the canonical qualified `space/database` are always unambiguous.
  const byId = list.find((d) => d.id === ref);
  if (byId) return byId;
  const byQualified = list.find((d) => d.qualifiedSlug?.toLowerCase() === lower);
  if (byQualified) return byQualified;

  // `space/name` written with a display name instead of a slug.
  if (lower.includes('/')) {
    const [sp, db] = lower.split('/', 2);
    const inSpace = list.filter((d) => d.spaceSlug?.toLowerCase() === sp);
    const hit = inSpace.find((d) => d.apiSlug?.toLowerCase() === db || d.name.toLowerCase() === db);
    if (hit) return hit;
  }

  // Bare name or slug — MUST be unambiguous. Never silently pick the first (MN-153).
  const bare = list.filter(
    (d) => d.name.toLowerCase() === lower || d.apiSlug?.toLowerCase() === lower,
  );
  if (bare.length === 1) return bare[0]!;
  if (bare.length > 1) {
    throw new Error(
      `"${ref}" matches ${bare.length} databases. Use the qualified space/database form: ${bare.map(qualify).join(', ')}.`,
    );
  }

  const partial = list.filter((d) => d.name.toLowerCase().includes(lower));
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new Error(`"${ref}" matches multiple databases: ${partial.map(qualify).join(', ')}. Be more specific (use space/database).`);
  }
  // #543 — a token bound to specific spaces/databases cannot see anything outside them, and
  // "No database matches" would teach the agent the database does not exist. Say what actually
  // happened: the boundary, and that it says nothing about existence.
  if (await isBoundCredential(client)) {
    throw new Error(
      `"${ref}" is outside the boundary this credential is bound to, so it cannot be reached with it — that says nothing about whether it exists. Reachable here: ${list.map(qualify).join(', ') || '(none)'}.`,
    );
  }
  throw new Error(`No database matches "${ref}" in this workspace. Available: ${list.map(qualify).join(', ') || '(none)'}.`);
}

/** #543 — is this credential bound to specific spaces/databases? Fails open (false) on any hiccup. */
async function isBoundCredential(client: Client): Promise<boolean> {
  try {
    const res = (await (client as unknown as { GET: (p: string) => Promise<{ data?: unknown }> }).GET('/api/v1/me')) as {
      data?: { auth?: { resource_scope?: unknown } };
    };
    return Boolean(res.data?.auth?.resource_scope);
  } catch {
    return false;
  }
}

/**
 * #347 — resolve a sidebar folder by id or name, within ONE space.
 *
 * Folder names are only unique-ish per space, so this refuses an ambiguous
 * match rather than picking the first (MN-153's rule, applied here too): a view
 * silently landing in the wrong folder is the kind of quiet wrong-place bug
 * nobody reports, they just re-file it by hand forever.
 */
export async function resolveFolder(
  client: Client,
  workspaceId: string,
  spaceId: string,
  ref: string,
): Promise<string> {
  const res = await client.GET('/api/v1/workspaces/{ws}/spaces/{space}/folders', {
    params: { path: { ws: workspaceId, space: spaceId } },
  } as never);
  const list = ((res as { data?: { data?: Array<{ id: string; name: string }> } }).data?.data ?? []);
  const lower = ref.trim().toLowerCase();

  const byId = list.find((f) => f.id === ref);
  if (byId) return byId.id;

  const exact = list.filter((f) => f.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length > 1) {
    throw new Error(`"${ref}" matches ${exact.length} folders in this space. Pass the folder id instead.`);
  }
  throw new Error(
    `No folder matches "${ref}" in this space. Available: ${list.map((f) => f.name).join(', ') || '(none)'}.`,
  );
}

/**
 * #742 finding 04 — resolve a presentational sidebar group by id or name,
 * workspace-wide (groups aren't scoped to a space, unlike folders above).
 */
export async function resolveSpaceGroup(client: Client, workspaceId: string, ref: string): Promise<string> {
  const res = await client.GET('/api/v1/workspaces/{ws}/space-groups', {
    params: { path: { ws: workspaceId } },
  } as never);
  const list = (res as { data?: { data?: Array<{ id: string; name: string }> } }).data?.data ?? [];
  const lower = ref.trim().toLowerCase();

  const byId = list.find((g) => g.id === ref);
  if (byId) return byId.id;

  const exact = list.filter((g) => g.name.toLowerCase() === lower);
  if (exact.length === 1) return exact[0]!.id;
  if (exact.length > 1) {
    throw new Error(`"${ref}" matches ${exact.length} groups. Pass the group id instead.`);
  }
  throw new Error(
    `No group matches "${ref}" in this workspace. Available: ${list.map((g) => g.name).join(', ') || '(none)'}.`,
  );
}

/**
 * #868 — turn what an AI knows about people into the user ids `member_ids` wants. Accepts a user id
 * (as list_members returns) or a name that matches EXACTLY ONE active member; an ambiguous or unknown
 * reference is an error that lists who exists, never a guess (guessing a person is how a skill ends
 * up shared with the wrong colleague). The SERVER still validates every id is an active member: this
 * only translates, it does not decide who may see anything.
 */
export async function resolveMemberIds(client: Client, workspaceId: string, refs: string[]): Promise<string[]> {
  const res = await client.GET('/api/v1/workspaces/{ws}/members', { params: { path: { ws: workspaceId } } as never });
  const members = ((res as { data?: Array<{ user: { id: string; name: string } }> }).data ?? []).map((m) => m.user);
  const ids: string[] = [];
  for (const ref of refs) {
    const byId = members.find((m) => m.id === ref);
    if (byId) {
      ids.push(byId.id);
      continue;
    }
    const byName = members.filter((m) => m.name.trim().toLowerCase() === ref.trim().toLowerCase());
    if (byName.length === 1) {
      ids.push(byName[0]!.id);
      continue;
    }
    if (byName.length > 1) {
      throw new Error(`"${ref}" matches ${byName.length} members. Use the user id from list_members to say which one.`);
    }
    throw new Error(
      `No member matches "${ref}". Members: ${members.map((m) => `${m.name} (${m.id})`).join(', ') || '(none)'}. Use list_members for the user ids.`,
    );
  }
  return [...new Set(ids)];
}

/** Ticket #1428 - a team as `list_teams` returns it. */
export interface TeamRef {
  id: string;
  name: string;
  member_ids: string[];
  member_count: number;
}

export async function listTeams(client: Client, workspaceId: string): Promise<TeamRef[]> {
  const res = (await client.GET('/api/v1/workspaces/{ws}/teams', { params: { path: { ws: workspaceId } } as never })) as {
    data?: { data?: TeamRef[] };
    error?: unknown;
  };
  if (res.error !== undefined || !res.data) throw new Error(`Could not list teams: ${JSON.stringify(res.error ?? 'no response')}`);
  return res.data.data ?? [];
}

/**
 * Ticket #1428 - a team by id or by name (case-insensitive). A name that matches two teams, or none, is an error that lists the teams that
 * exist: sharing a space with the wrong team is an access change, so this never guesses.
 */
export async function resolveTeam(client: Client, workspaceId: string, ref: string): Promise<TeamRef> {
  const list = await listTeams(client, workspaceId);
  const byId = list.find((t) => t.id === ref);
  if (byId) return byId;
  const lower = ref.trim().toLowerCase();
  const byName = list.filter((t) => t.name.trim().toLowerCase() === lower);
  if (byName.length === 1) return byName[0]!;
  if (byName.length > 1) throw new Error(`"${ref}" matches ${byName.length} teams. Use the team id from list_teams.`);
  throw new Error(`No team matches "${ref}". Teams: ${list.map((t) => t.name).join(', ') || '(none)'}. list_teams shows them.`);
}
