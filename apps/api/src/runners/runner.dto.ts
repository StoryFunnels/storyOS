import { z } from 'zod';
import { reservePercentSchema, workingHoursSchema } from './runner-sharing';

/** One tool the Runner found on its machine (ADR-0021 §5). Free-form `capabilities` are kept as reported, size-capped below. */
export const runnerToolSchema = z.object({
  id: z.string().trim().min(1).max(40),
  name: z.string().trim().max(80).optional(),
  installed: z.boolean(),
  version: z.string().trim().max(60).optional(),
  logged_in: z.boolean().optional(),
  /** ticket #1520: set by the Runner while a run proved the tool's login is broken. `command` is what the person types; absent = fine. */
  login: z.object({ state: z.literal('needs_renewal'), command: z.string().trim().min(1).max(80), since: z.iso.datetime().optional() }).optional(),
  capabilities: z.record(z.string(), z.unknown()).optional(),
});

/** What a Runner reports about itself, on pairing and on every heartbeat. Compatibility facts, NOT provenance (ADR-0021 §8). */
export const runnerReportSchema = z
  .object({
    machine_name: z.string().trim().min(1).max(120),
    tools: z.array(runnerToolSchema).max(10),
    runner_version: z.string().trim().min(1).max(40),
    protocol_version: z.number().int().min(0).max(1000),
  })
  .refine((v) => JSON.stringify(v.tools).length <= 8_000, { message: 'tools is too large', path: ['tools'] });

export const runnerPairSchema = z
  .object({
    /** What the person typed. Case and a dash are forgiven. */
    code: z.string().trim().min(1).max(32),
    machine_name: z.string().trim().min(1).max(120),
    tools: z.array(runnerToolSchema).max(10),
    runner_version: z.string().trim().min(1).max(40),
    protocol_version: z.number().int().min(0).max(1000),
  })
  .refine((v) => JSON.stringify(v.tools).length <= 8_000, { message: 'tools is too large', path: ['tools'] });

export const runnerToolChoiceSchema = z.object({ tool: z.string().trim().min(1).max(40) });
/**
 * `PATCH /runners/:id` (ticket #1137 widened it): the tool, and how the person shares their subscription. Any subset, at least one.
 * `working_hours` / `reserve_percent` set to null turn that rule off; absent leaves it as it was.
 */
export const runnerUpdateSchema = z
  .object({
    tool: z.string().trim().min(1).max(40).optional(),
    working_hours: workingHoursSchema.nullable().optional(),
    reserve_percent: reservePercentSchema.nullable().optional(),
  })
  .refine((v) => v.tool !== undefined || v.working_hours !== undefined || v.reserve_percent !== undefined, { message: 'Send tool, working_hours or reserve_percent.' });
export const runnerAssignmentSchema = z.object({ runner_id: z.uuid().nullable() });

/** `POST /runner/v1/claim` (ADR-0021 §2): how many wakes the Runner can take, and how long it will wait for one. */
export const wakeClaimSchema = z.object({
  max: z.number().int().min(1).max(10).optional(),
  wait_seconds: z.number().min(0).max(25).optional(),
  /** Claim THIS wake (and get a clear 409 if it is already claimed) instead of the next one in line. */
  wake_id: z.string().max(64).optional(),
});

export const wakeLeaseSchema = z.object({ nonce: z.string().min(1).max(100) });

/** `POST /runner/v1/wakes/{id}/complete`: the adapter result (ADR-0021 §5). `usage` is null when the tool did not say: never zero-filled. */
export const wakeCompleteSchema = z.object({
  nonce: z.string().min(1).max(100),
  exit: z.enum(['ok', 'error', 'limit_reached', 'aborted', 'timeout']),
  usage: z.object({ tokens_in: z.number().int().min(0), tokens_out: z.number().int().min(0) }).nullable().optional(),
  /**
   * ticket #1486: what the tool says the tokens would have cost at API prices, in US dollars. An ESTIMATE, not a bill (a subscription is
   * not billed per token). Optional, and a Runner that predates this ticket never sends it: the run then has NO cost (empty, never 0).
   * A Runner sends it only when the tool reported it, so `null` is accepted for a client that spells "not reported" that way.
   */
  estimated_cost_usd: z.number().min(0).max(1_000_000).nullable().optional(),
  /** ticket #1486: the model as the tool named it, version and all. Stored exactly as sent (never mapped or shortened); empty = not reported. */
  model: z.string().trim().max(200).nullable().optional(),
  session_id: z.string().max(200).optional(),
  summary: z.string().max(20_000).optional(),
  error: z.string().max(5_000).optional(),
  /** ticket #1520: why an `error` happened, when the Runner has a word for it. `login_expired` puts the wake back in the queue instead of failing it. */
  reason: z.enum(['login_expired']).optional(),
  limit_reached_until: z.iso.datetime().optional(),
  tool_version: z.string().max(60).optional(),
});

export type WakeClaimInput = z.infer<typeof wakeClaimSchema>;
export type WakeCompleteInput = z.infer<typeof wakeCompleteSchema>;
export type RunnerReport = z.infer<typeof runnerReportSchema>;
export type RunnerPairInput = z.infer<typeof runnerPairSchema>;

// ticket #1497: the step endpoint's body and the reader's query live with the allow-list (run-steps.ts), re-exported here with the other Runner DTOs.
export { wakeStepsSchema } from './run-steps';
