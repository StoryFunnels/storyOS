// SPDX-License-Identifier: Apache-2.0
/**
 * The environment a Claude Code session of this adapter starts with (ticket #1520).
 *
 * THE PROBLEM: a Runner started from inside a Claude Code session (an agent, a desktop app, an IDE terminal) inherits the variables
 * that PARENT session sets for itself, and passes them to every `claude` it starts. Some of them change how the child behaves:
 * `CLAUDE_CODE_SIMPLE=1` is the `--bare` switch (the CLI then never reads the subscription login, so every run fails with a login
 * error), `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH` tells it a host process is refreshing its login (nobody is), `CLAUDE_CODE_ENABLE_*`
 * change which tools exist, `CLAUDE_CODE_ENTRYPOINT` / `CLAUDECODE` make it believe it is nested. A Runner started in a normal terminal
 * has none of them, so the same Runner behaved differently depending on where it was launched.
 *
 * THE RULE: remove what a PARENT SESSION sets for itself; never remove what the CUSTOMER chose for their Runner. The two lists below
 * are that rule, written down. Anything not on either list is left alone (the customer's proxy, certificates, timeouts, and every
 * variable this file has not heard of), so a customer's own setting is never dropped by a guess.
 */

/** Exact names set by a parent Claude Code session or its host app. Each one is removed from the child. */
export const PARENT_SESSION_ENV: readonly string[] = [
  // "I am inside a session", and how it was started. They change telemetry, nesting checks and which UI the CLI assumes.
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  // The `--bare` switch. In bare mode the CLI never reads the subscription login: the cause of "every run fails with a 401".
  'CLAUDE_CODE_SIMPLE',
  // A host process claims to refresh the login / carry messages for this session. In a Runner there is no such host.
  'CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_CHILD_NOTES_DIR',
  // The parent's own IDE bridge and remote-session ids: pointing a child at the parent's sockets.
  'CLAUDE_CODE_SSE_PORT',
  'CLAUDE_CODE_REMOTE',
  'CLAUDE_CODE_REMOTE_SESSION_ID',
  // Identity the host injected for its own session: the Runner uses the login on this computer, not the host's idea of who is signed in.
  'CLAUDE_CODE_ACCOUNT_UUID',
  'CLAUDE_CODE_ORGANIZATION_UUID',
  'CLAUDE_CODE_USER_EMAIL',
  // Switches that change what the session can do or how it reports: not a headless agent's business.
  'CLAUDE_CODE_ENABLE_ASK_USER_QUESTION_TOOL',
  'CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING',
  'CLAUDE_CODE_TERMINAL_MCP_TOOLS',
  'CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS',
  'CLAUDE_CODE_STARTUP_FAILURE_RESULTS',
  'CLAUDE_CODE_REPORT_FINDINGS',
  'CLAUDE_CODE_EMIT_STARTUP_TIMING',
  'CLAUDE_CODE_EMIT_TOOL_USE_SUMMARIES',
  'CLAUDE_CODE_EAGER_FLUSH',
  'CLAUDE_CODE_DISABLE_CRON',
  'CLAUDE_CODE_DISABLE_TERMINAL_TITLE',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_PREVIEW_CLASSIFIER_FLOOR',
];

/** Families a host app injects wholesale (ids, scratch folders, SDK flags). A name that starts with one is removed. */
export const PARENT_SESSION_ENV_PREFIXES: readonly string[] = ['CLAUDE_CODE_HOST_', 'CLAUDE_AGENT_SDK_'];

/**
 * Variables that look like the ones above but are the CUSTOMER'S OWN choice for their Runner, so they stay: where their login lives, a
 * long-lived login token they made on purpose (`claude setup-token`), and the switch to Bedrock / Vertex / Foundry with its auth
 * overrides. (`ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are a separate rule in index.ts: dropped unless asked to keep, because the
 * point of this Runner is the subscription. `ANTHROPIC_BASE_URL` stays: a customer's own gateway is legitimate, and the Runner cannot
 * tell it from one a parent session set.) This list is not used to filter: it exists so a test can prove none of them is ever removed.
 */
export const CUSTOMER_CLAUDE_ENV: readonly string[] = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SKIP_BEDROCK_AUTH',
  'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH',
];

export function isParentSessionVariable(name: string): boolean {
  if (CUSTOMER_CLAUDE_ENV.includes(name)) return false;
  return PARENT_SESSION_ENV.includes(name) || PARENT_SESSION_ENV_PREFIXES.some((p) => name.startsWith(p));
}

/** A copy of `base` without the variables a parent Claude Code session set for itself. Never mutates `base`. */
export function withoutParentSession(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) if (!isParentSessionVariable(name)) out[name] = value;
  return out;
}

/** The names that were removed from `base`, for the one log line that says so. Names only: never a value. */
export function removedParentSession(base: NodeJS.ProcessEnv): string[] {
  return Object.keys(base).filter(isParentSessionVariable).sort();
}
