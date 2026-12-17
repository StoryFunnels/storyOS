/**
 * Ticket #1442 - what a connected AI is shown of a workspace.
 *
 * `GET /workspaces` returns the whole row, and `settings` is a shared jsonb bag: the Linear sync status (every skipped issue's title),
 * team cutover history, GitHub ignored-delivery counts, and "[redacted]" placeholders that say which secrets exist. The web app reads
 * several of those keys from that route, so the API contract is NOT narrowed here: the narrowing is on what the MCP tools echo.
 *
 * It is an ALLOWLIST on purpose. A denylist ("strip linear, strip github") is only as current as the last person who remembered to
 * edit it, and the next integration would leak by default. A new key reaches an AI only by being added below, on purpose, in a
 * commit the pinned test in workspace-view.test.ts makes you touch.
 *
 * What an AI needs to pick a workspace: id, name, slug, description, role. Of the settings: only the switches it ACTS on. Today that
 * is `time_off` alone (update_workspace writes it, and the time_off tool 404s while it is off). Not `private_attachments`,
 * `agents_may_publish_skills` or `default_agent_model` (the server refuses an AI that tries to change them, so reading them invites
 * an attempt that can only fail); not `branding` (update_workspace sets it without reading it back); not integration state, which
 * stays behind the tools that own it.
 */
export const WORKSPACE_VIEW_KEYS = ['id', 'name', 'slug', 'description', 'role', 'settings'] as const;
export const WORKSPACE_VIEW_SETTINGS_KEYS = ['time_off'] as const;

/**
 * The allowlisted view of one workspace object. Everything not named above is dropped, whatever its name or shape. `time_off` is
 * always answered (false when never stored or not a boolean): "absent" would read as "unknown" and invite a guess.
 */
export function workspaceView(workspace: unknown): Record<string, unknown> {
  const src = (workspace && typeof workspace === 'object' ? workspace : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of WORKSPACE_VIEW_KEYS) {
    if (key !== 'settings' && src[key] !== undefined) out[key] = src[key];
  }
  const stored = src['settings'] && typeof src['settings'] === 'object' ? (src['settings'] as Record<string, unknown>) : {};
  out['settings'] = Object.fromEntries(WORKSPACE_VIEW_SETTINGS_KEYS.map((k) => [k, stored[k] === true]));
  return out;
}
