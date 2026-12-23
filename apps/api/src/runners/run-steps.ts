/**
 * Ticket #1497 (design: ticket #1488, https://share.storyos.dev/watch-an-agent-work/) — the steps of a Runner run, as pure data.
 *
 * A STEP IS A VERB AND A TARGET, and nothing else. This file is the allow-list that makes that true in CODE rather than in a prompt:
 *
 *  - the VERB is a key of a CLOSED vocabulary (an MCP tool name from the registry, a native tool key, or `other`). Whatever string a
 *    Runner sends is looked up here; a string that is not in the vocabulary is stored as `other`, never as itself. The words a viewer
 *    reads are `STEP_VERBS`, the agent tool list's own words, kept on the server so one change relabels old and new steps alike.
 *  - the TARGET is a kind (`record` | `document` | `database`) and a UUID. Never a name, never a query: the name is read from the
 *    target when somebody asks, and only for somebody who can open it (RunStepsService).
 *  - everything else a Runner (or a model behind it) puts in a step is dropped by the schema (`z.object` strips unknown keys). There
 *    is no column that could hold reasoning, search text or file contents, so there is nowhere for them to go.
 *
 * The run STATE is not here: steps reuse `run-state.ts` (`RunState`, `deriveRunState`) and add none.
 */
import { MCP_TOOL_NAMES } from '@storyos/schemas';
import { z } from 'zod';
import { WAKE_HISTORY_TTL_MS } from './wake.constants';

/** The most steps one run stores. Past it further steps are dropped and the run says so (`capped`), never silently. */
export const RUN_STEPS_MAX_PER_RUN = 500;
/** The most steps one POST may carry. */
export const RUN_STEPS_MAX_PER_REQUEST = 25;
/** A steps request over this many bytes is refused (the schema already bounds a valid one to a few KB). */
export const RUN_STEPS_MAX_BODY_BYTES = 16 * 1024;
/** Requests per minute per Runner token on the step endpoint (a Runner posts a batch every second or two at most). */
export const RUN_STEPS_RATE_LIMIT_PER_MINUTE = 120;
/** Steps are kept this long, then deleted. The same 30 days as the wake history. */
export const RUN_STEPS_TTL_MS = WAKE_HISTORY_TTL_MS;
export const RUN_STEPS_RETENTION_DAYS = 30;
/** One purge batch, and how many batches one sweep may run (the next sweep, 30 s later, continues). */
export const RUN_STEPS_PURGE_BATCH = 1_000;
export const RUN_STEPS_PURGE_MAX_BATCHES = 20;
/** Reading: the default page and the most one page returns. */
export const RUN_STEPS_READ_DEFAULT = 100;
export const RUN_STEPS_READ_MAX = 200;
/** A tool key is at most this long (the longest MCP tool name is well inside it). */
export const RUN_STEP_TOOL_MAX = 64;

export const STEP_TARGET_KINDS = ['record', 'document', 'database'] as const;
export type StepTargetKind = (typeof STEP_TARGET_KINDS)[number];

/**
 * Native tools a manager may allow for an agent (the Runner denies them all by default). They carry NO target, ever: a file name or a
 * command line is exactly the content this feature must not send.
 */
export const NATIVE_STEP_VERBS: Record<string, string> = {
  native_read: 'Read a file',
  native_edit: 'Edit a file',
  native_write: 'Write a file',
  native_bash: 'Run a command',
  native_search_files: 'Search files',
  native_find_files: 'Find files',
  native_web_search: 'Search the web',
  native_web_fetch: 'Fetch a web page',
};

/**
 * The agent tool list's own words (the agent page's Tools: apps/web/src/lib/runners/agent-settings.ts ESSENTIAL_TOOLS / EXTRA_TOOLS),
 * imperative, keyed by MCP tool name. A tool in the MCP registry without an entry reads `GENERIC_VERB`; the key is never shown.
 */
export const STEP_VERBS: Record<string, string> = {
  get_record: 'Read a record',
  list_comments: 'Read comments',
  query_records: 'Find records',
  count_records: 'Count records',
  describe_database: 'See a database’s fields',
  update_record: 'Change a record',
  add_comment: 'Comment',
  create_record: 'Create a record',
  link_records: 'Link records',
  unlink_records: 'Unlink records',
  search: 'Search everything',
  get_document: 'Read a document',
  list_documents: 'List documents',
  create_document: 'Write a document',
  update_document: 'Edit a document',
  attach_file: 'Attach a file',
  list_attachments: 'See a record’s files',
  list_linked_records: 'Follow links',
  get_history: 'Read a record’s history',
  create_records: 'Create several records',
  update_records: 'Change several records',
  upsert_record: 'Create or update a record',
  duplicate_record: 'Copy a record',
  list_databases: 'List databases',
  list_members: 'See who is in the workspace',
  get_started: 'Read the StoryOS guide',
  ...NATIVE_STEP_VERBS,
};

/** A StoryOS tool the agent used that has no wording of its own yet. */
export const GENERIC_VERB = 'Use a StoryOS tool';
/** What `other` (a tool name the server does not know at all) reads. */
export const OTHER_VERB = 'Use a tool';
export const OTHER_TOOL = 'other';

const KNOWN_TOOLS: ReadonlySet<string> = new Set([...MCP_TOOL_NAMES, ...Object.keys(NATIVE_STEP_VERBS)]);

/** The vocabulary key to store for whatever a Runner sent: itself when it is a known tool, else `other`. Never the raw string. */
export function toolKey(raw: string): string {
  return KNOWN_TOOLS.has(raw) ? raw : OTHER_TOOL;
}

/** The words a viewer reads for a stored key. */
export function verbOf(tool: string): string {
  if (tool === OTHER_TOOL) return OTHER_VERB;
  return STEP_VERBS[tool] ?? GENERIC_VERB;
}

/** `a document you can't open`: what a viewer who cannot open the target reads in its place (the approved design's wording). */
export function unreadableLabel(kind: StepTargetKind): string {
  return kind === 'database' ? "a database you can't open" : "a document you can't open";
}

const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

/**
 * One step as a Runner may post it. UNKNOWN KEYS ARE DROPPED (zod's default for an object): a Runner, or a model behind it, that adds
 * `reasoning`, `query`, `content` or `input` to a step has them removed here, before the database sees them. A target that is not
 * `{kind, id}` with a known kind and a UUID is removed too (the step itself is kept: a verb with no target is still a step).
 */
export const runStepSchema = z.object({
  /** The Runner's own number for this step, from 1, in the order it happened. */
  seq: z.number().int().min(1).max(1_000_000),
  /** The MCP tool name (or a native key) the agent used. Mapped to words on the server; anything unknown is stored as `other`. */
  tool: z.string().trim().min(1).max(RUN_STEP_TOOL_MAX),
  target: z
    .object({ kind: z.enum(STEP_TARGET_KINDS), id: uuid })
    .nullish()
    .catch(null),
});

/** `POST /runner/v1/wakes/{id}/steps`. */
export const wakeStepsSchema = z.object({
  nonce: z.string().min(1).max(100),
  steps: z.array(runStepSchema).min(1).max(RUN_STEPS_MAX_PER_REQUEST),
});

export type WakeStepsInput = z.infer<typeof wakeStepsSchema>;

/** `GET .../agent-wakes/{id}/steps` */
export const stepsQuerySchema = z.object({
  /** Return steps with `seq` greater than this. 0 (default) = from the start. Poll with the last `next_after_seq`. */
  after_seq: z.coerce.number().int().min(0).max(2_000_000_000).optional(),
  limit: z.coerce.number().int().min(1).max(RUN_STEPS_READ_MAX).optional(),
});

export type StepsQuery = z.infer<typeof stepsQuerySchema>;

/** A step as it is stored, normalised: the vocabulary key and a validated target (or none). */
export interface CleanStep {
  clientSeq: number;
  tool: string;
  target: { kind: StepTargetKind; id: string } | null;
}

/** What the allow-list keeps of a posted step. Pure, so the "nothing but a verb and a target" claim is one function to test. */
export function cleanStep(step: WakeStepsInput['steps'][number]): CleanStep {
  const tool = toolKey(step.tool);
  // Native tools never carry a target (a file name or a command is content); neither does `other`, whose meaning nobody knows.
  const target = step.target && !tool.startsWith('native_') && tool !== OTHER_TOOL ? { kind: step.target.kind, id: step.target.id.toLowerCase() } : null;
  return { clientSeq: step.seq, tool, target };
}
