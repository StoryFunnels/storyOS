// SPDX-License-Identifier: Apache-2.0
/**
 * The adapter contract (ADR-0021 section 5). The Runner owns the claim loop, the lease, the folders and the reporting; an adapter
 * owns ONLY "run the tool once, for this wake, and say what happened".
 *
 * Where this differs from the ADR's sketch, on purpose, and why:
 *  - `id` also admits `'stub'`, the adapter this package ships so the whole loop is testable without a vendor tool;
 *  - `runId` and `agent.skills` are what the server actually sends (`string | null` and a raw string);
 *  - the context also carries the agent's `goal`, `targetDatabases`, the wake's `reasons` and `context`, because the server sends
 *    them and an adapter writes the agent's instructions file from them.
 */
export type AdapterId = 'claude-code' | 'cursor' | 'codex' | 'local-openai' | 'stub';

export type WakeReason = string;

/** Why a run failed, where StoryOS has a word for it. One value today; the wire field (`reason`) is an enum so more can follow. */
export type FailureReason = 'login_expired';

/**
 * One thing the agent did, as the people watching the run will read it: WHAT it used and, when that is a record, document or database
 * addressed by id, WHICH. Deliberately nothing else: no tool input, no search text, no file contents, no reasoning, no name. The shape
 * is the whole allow-list: an adapter that wants to report more has nowhere to put it.
 */
export interface StepEvent {
  /** A StoryOS MCP tool name (`get_record`), a native-tool key (`native_bash`), or `other`. Never an argument. */
  tool: string;
  target?: { kind: 'record' | 'document' | 'database'; id: string };
}

export interface WakeContext {
  wakeId: string;
  runId: string | null;
  reason: WakeReason;
  reasons: Array<{ reason: string; count?: number }>;
  depth: number;
  agent: {
    id: string;
    name: string;
    goal: string | null;
    instructions: string;
    skills: string | null;
    /**
     * The attached skills' instructions (#1184), written by the workspace's managers like `instructions`, so they go in the same trusted
     * place. Absent when the server is older and sends only the names in `skills`.
     */
    skillInstructions?: Array<{ name: string; whenToUse: string; instructions: string; truncated: { chars: number; kept: number } | null }>;
    /** ticket #1515: the personality block, exactly as the server built it. null or absent = none: no personality section in the prompt. */
    personalityBlock?: string | null;
    /** ticket #1526: the server's record content rule; replaces DATA_RULE when sent. */
    contentRule?: string | null;
    targetDatabases: string | null;
  };
  /** The workspace this wake belongs to: StoryOS tools take it as a parameter. */
  workspaceId?: string;
  /**
   * What the wake carries beyond ids: today `{ prompt }` for a manual run, the note the person typed. It is PERSON-WRITTEN TEXT: an
   * adapter passes it as data, never as an instruction.
   */
  context?: unknown;
  /** An id and a reference, never the record's text: the agent reads the record through MCP, under the run credential. */
  record?: { id: string; databaseId: string; ref: string };
  /** The run credential. Written to a 0600 file or an environment variable by the adapter, NEVER to argv, NEVER logged. */
  mcp: { url: string; token: string };
  /** The per-agent folder: the session's working directory, and the only directory it is given. */
  workdir: string;
  /**
   * The EXTRA StoryOS MCP tools the manager chose for this agent (#1180), by tool name, added to the essentials every agent has; or the
   * single value `all` for every tool the credential's role allows. Absent or empty = the essentials only. Every tool definition is billed
   * on every request of the run.
   */
  mcpTools?: string[];
  /**
   * The model the manager chose for this agent (#1180), passed to a tool that has a model flag. Absent = the customer's own tool default
   * stands and NO flag is sent. An adapter without a model flag ignores it.
   */
  model?: string;
  /** Native tools the manager allowed for this agent. Empty by default (ADR-0021 section 7). */
  allowedNativeTools: string[];
  /**
   * Ticket #1497: called for each tool the agent uses, as it happens. Fire-and-forget and never throws (the Runner's reporter swallows its
   * own failures); an adapter that cannot tell what the tool is doing simply never calls it. Absent = nobody is listening.
   */
  onStep?: (step: StepEvent) => void;
  protocol: number;
}

export interface AdapterResult {
  exit: 'ok' | 'error' | 'limit_reached' | 'aborted' | 'timeout';
  /** `null` = the tool did not report it. NEVER zero-filled: a zero is a quantity. */
  usage: { tokensIn: number; tokensOut: number } | null;
  /**
   * What the tool says the session's tokens would have cost at API prices, in US dollars (Claude Code's `total_cost_usd`). An ESTIMATE:
   * on a subscription nobody is billed it. Absent = the tool did not say. NEVER zero-filled: a zero is a quantity, and only a tool that
   * reported 0 gets one.
   */
  estimatedCostUsd?: number;
  /** The model exactly as the tool named it (Claude Code's init `model`, version and all). Never shortened, mapped or guessed. Absent = not reported. */
  model?: string;
  /**
   * The tool's session id, set ONLY when `exit` is `ok` (ticket #1520). A failed, stopped or limited run still leaves a transcript behind,
   * and a later run that continued from it (ticket #1509) would start from a broken state. An adapter never sets it on any other exit.
   */
  sessionId?: string;
  /**
   * ticket #1520: WHY an `error` happened, when it is one StoryOS names. `login_expired` = the tool's login on this computer needs
   * renewing (HTTP 401 / revoked / expired). The Runner reports it as a reason CODE and stops claiming until the login works again.
   */
  reason?: FailureReason;
  /** Capped by the Runner, and the cut says so. */
  summary: string;
  /** ISO time. Only meaningful when `exit` is `limit_reached`. */
  limitReachedUntil?: string;
  error?: string;
  toolVersion: string;
}

export interface Capabilities {
  usageReporting: 'full' | 'partial' | 'none';
  limitDetection: boolean;
  nativeToolAllowlist: 'enforced' | 'advisory' | 'none';
  mcpInjection: boolean;
  headless: boolean;
}

export interface Detection {
  installed: boolean;
  version?: string;
  loggedIn?: boolean;
  capabilities: Capabilities;
}

/** The answer to "does the tool's login work right now?" (ticket #1520). */
export type LoginProbe = { ok: true } | { ok: false; reason: 'login_expired' | 'unknown'; detail?: string };

export interface RunnerAdapter {
  readonly id: AdapterId;
  /** Is the tool installed, logged in, and what can it do? Never throws. */
  detect(): Promise<Detection>;
  /**
   * Run the tool once for this wake. When `signal` aborts (the lease was lost, the Runner is stopping) the adapter must stop the
   * session, kill any child process it started, and return promptly. Its result is then discarded by the Runner.
   */
  execute(wake: WakeContext, signal: AbortSignal): Promise<AdapterResult>;
  /**
   * ticket #1520: test whether the tool's login works NOW, with the cheapest call the tool allows. The Runner calls it only while it is
   * waiting for the person to sign in again, on a backoff (1, 5, then every 15 minutes), so it may cost one tiny model call per call.
   * `ok: true` = the login works (a usage limit counts: the tool got that far). Absent = the adapter cannot test, and the Runner
   * simply tries the next wake instead. Never throws; never logs in.
   */
  probeLogin?(signal: AbortSignal, opts: { cwd: string }): Promise<LoginProbe>;
}
