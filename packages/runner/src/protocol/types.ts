// SPDX-License-Identifier: Apache-2.0
/**
 * The Runner protocol, as the Runner speaks it (ADR-0021 sections 2, 3, 5, 8).
 *
 * These types are defined HERE, not imported from the server's packages: the Runner is Apache-2.0 and the server is AGPL, and code
 * may flow from Apache into AGPL but never the other way (ADR-0021 section 9). `test/contract.test.ts` keeps these request shapes
 * honest by reading the server's `docs/api/openapi.json` as DATA.
 *
 * Inside one protocol number changes are additive only and unknown fields are ignored on both sides (ADR-0021 section 8), so every
 * response type below lists only what the Runner reads.
 */

/** The protocol number this Runner speaks. Bumped only with a breaking change (ADR-0021 section 8). */
export const PROTOCOL_VERSION = 1;

/** Paths under `<server>/api/v1/runner/v1`. */
export const API_PREFIX = '/api/v1/runner/v1';

/**
 * ticket #1520: the tool's login is known to be broken on this computer (a run failed with a 401 / revoked / expired login) and the
 * person must renew it. Present only while that is true; the Runner stops claiming meanwhile and drops it once a probe succeeds.
 * `command` is what the person types, shown by StoryOS next to the sentence. Additive: an older server ignores it.
 */
export interface ToolLogin {
  state: 'needs_renewal';
  command: string;
  /** ISO time the Runner first saw the failure. */
  since?: string;
}

export interface ToolReport {
  id: string;
  name?: string;
  installed: boolean;
  version?: string;
  logged_in?: boolean;
  login?: ToolLogin;
  capabilities?: Record<string, unknown>;
}

/** What a Runner reports about itself, on pairing and on every heartbeat. Compatibility facts, NOT provenance. */
export interface RunnerReport {
  machine_name: string;
  tools: ToolReport[];
  runner_version: string;
  protocol_version: number;
}

export interface PairRequest extends RunnerReport {
  /** What the person typed. The server forgives case and a dash. */
  code: string;
}

export interface PairResponse {
  /** `mn_run_...`, shown ONCE. */
  token: string;
  runner: { id: string; status: 'pending' | 'active' | 'revoked'; name: string };
  workspace_id: string;
  pending_expires_at: string;
  protocol: { minimum: number; maximum: number };
}

export type RunnerStatus = 'pending' | 'active' | 'revoked';

export interface HeartbeatResponse {
  runner: { id: string; status: RunnerStatus; chosen_tool: string | null; name: string };
  protocol: { minimum: number; maximum: number; current: number };
  server_time?: string;
  heartbeat_interval_seconds: number;
  offline_after_seconds?: number;
  assigned_agents: Array<{ id: string; name: string }>;
}

export interface ClaimRequest {
  max?: number;
  wait_seconds?: number;
  wake_id?: string;
}

/** One claimed wake: ids, a reason and counts, NEVER record text (ADR-0021 section 7), plus the run credential, shown once. */
/** One skill a Runner run receives (#1184). `truncated` is set when the server cut the text, with the original and kept sizes. */
export interface ClaimedSkill {
  name: string;
  when_to_use: string;
  instructions: string;
  truncated: { chars: number; kept: number } | null;
}

export interface ClaimedWake {
  id: string;
  nonce: string;
  lease_expires_at: string;
  lease_seconds: number;
  heartbeat_seconds: number;
  reason: string;
  reasons: Array<{ reason: string; count?: number; last_at?: string }>;
  depth: number;
  run_id: string | null;
  agent: {
    id: string;
    name: string;
    goal: string | null;
    instructions: string | null;
    skills: string | null;
    /** #1184: each attached skill's instructions, resolved by the server at claim. Absent from an older server (the names above are all it sends). */
    skill_instructions?: ClaimedSkill[];
    /**
     * ticket #1515: the agent's personality as ONE ready block of text, built by the server (the same text a server-run model gets). null = the
     * agent has none; absent from an older server. It goes into the system prompt AS IS, between the rules and the goal.
     */
    personality_block?: string | null;
    /** ticket #1526: the record content rule, one text the server also gives a server-run model. Absent from an older server (the Runner then uses its own wording). */
    content_rule?: string | null;
    target_databases: string | null;
    /** #1180: absent from an older server. */
    model?: string | null;
    tools?: string[];
  };
  record: { id: string; database_id: string; number: number | null } | null;
  context: unknown;
  /** The per-run credential. Never logged, never kept past the run. */
  credential: { token: string; scope: string; expires_at: string };
}

/** ticket #1137: why a 204 came back empty when the Runner itself may not claim (limit pause, outside working hours, reserve). */
export interface ClaimHold {
  reason: 'limit_reached' | 'working_hours' | 'reserve' | (string & {});
  /** ISO instant it may claim again. Absent when the server cannot say (a reserve with no reset time reported). */
  resumes_at?: string;
}

export interface ClaimResponse {
  wakes: ClaimedWake[];
  /** Only on an empty answer: the Runner is being held back, and until when. The wire form is two headers on the 204. */
  hold?: ClaimHold;
  protocol?: { minimum: number; maximum: number };
}

export interface LeaseRequest {
  nonce: string;
}

export interface LeaseResponse {
  wake_id: string;
  lease_expires_at: string;
  lease_seconds: number;
}

export const EXIT_KINDS = ['ok', 'error', 'limit_reached', 'aborted', 'timeout'] as const;
export type ExitKind = (typeof EXIT_KINDS)[number];

/** Every property a tool report may carry (checked against the server's schema by the contract test). */
export const TOOL_REPORT_FIELDS = ['id', 'name', 'installed', 'version', 'logged_in', 'login', 'capabilities'] as const;

export interface CompleteRequest {
  nonce: string;
  exit: ExitKind;
  /** `null` means the tool did not report usage. NEVER zero-filled. */
  usage?: { tokens_in: number; tokens_out: number } | null;
  /** What the tool says the tokens would have cost at API prices (US dollars). An estimate, not a bill. Left out when the tool did not say: never 0 for "unknown". */
  estimated_cost_usd?: number;
  /** The model exactly as the tool named it, version and all. Left out when the tool did not say. */
  model?: string;
  /** Set only when `exit` is `ok` (ticket #1520): the id of a run that failed is never kept as one to continue. */
  session_id?: string;
  summary?: string;
  error?: string;
  /** ticket #1520: why an `error` happened, when StoryOS has a word for it. `login_expired` = the tool's login needs renewing; the server puts the wake back in the queue. */
  reason?: 'login_expired';
  limit_reached_until?: string;
  tool_version?: string;
}

export interface CompleteResponse {
  wake_id: string;
  status: string;
  requeued: boolean;
  repeated: boolean;
}

/**
 * The request bodies this Runner sends, by the name of the server's DTO in `docs/api/openapi.json`. `required` and `optional` are
 * every property the Runner may put in that body. The contract test fails when the server's schema and this table disagree.
 */
export const REQUEST_CONTRACT = {
  RunnerPairDto: {
    path: '/api/v1/runner/v1/pair',
    required: ['code', 'machine_name', 'tools', 'runner_version', 'protocol_version'],
    optional: [],
  },
  RunnerHeartbeatDto: {
    path: '/api/v1/runner/v1/heartbeat',
    required: ['machine_name', 'tools', 'runner_version', 'protocol_version'],
    optional: [],
  },
  WakeClaimDto: {
    path: '/api/v1/runner/v1/claim',
    required: [],
    optional: ['max', 'wait_seconds', 'wake_id'],
  },
  WakeLeaseDto: {
    path: '/api/v1/runner/v1/wakes/{id}/heartbeat',
    required: ['nonce'],
    optional: [],
  },
  WakeStepsDto: {
    path: '/api/v1/runner/v1/wakes/{id}/steps',
    required: ['nonce', 'steps'],
    optional: [],
  },
  WakeCompleteDto: {
    path: '/api/v1/runner/v1/wakes/{id}/complete',
    required: ['nonce', 'exit'],
    optional: ['usage', 'estimated_cost_usd', 'model', 'session_id', 'summary', 'error', 'reason', 'limit_reached_until', 'tool_version'],
  },
} as const;

/** `POST /wakes/{id}/steps` (ticket #1497): a verb and a target reference per step, and nothing else. */
export interface StepsRequest {
  nonce: string;
  steps: Array<{ seq: number; tool: string; target?: { kind: 'record' | 'document' | 'database'; id: string } }>;
}

export interface StepsResponse {
  accepted: number;
  duplicate: number;
  dropped: number;
  capped: boolean;
}
