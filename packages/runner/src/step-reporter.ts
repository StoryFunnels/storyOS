// SPDX-License-Identifier: Apache-2.0
import type { StepEvent } from './adapters/types.js';
import { RunnerApiError } from './protocol/client.js';
import type { StepsRequest, StepsResponse } from './protocol/types.js';

/**
 * Ticket #1497 — tells StoryOS what the agent is doing, one step per tool it uses, WHILE it is doing it.
 *
 * THE RULE THIS FILE EXISTS FOR: reporting a step is a courtesy, never a dependency. A failing, slow or missing server must not fail the
 * run, stall it, or delay its result by more than `finishTimeoutMs`. So:
 *  - `push` is synchronous, allocation-light and cannot throw; it only appends to a bounded queue. Past `maxQueued` the NEWEST step is
 *    dropped (and counted), so a flood costs memory once, not forever.
 *  - ONE request is in flight at a time, each with its own short timeout; steps leave in batches, in order.
 *  - an error drops that batch and carries on. After `maxFailures` in a row the reporter stops trying for this run (a dead network is
 *    not worth a request per tool call). A 404 (an older server without the endpoint), 401/403/409 (not ours any more) or a 413/422
 *    (the server refuses what we send) stops it at once.
 *  - `finish` flushes what is left, for at most `finishTimeoutMs`, and never throws.
 *
 * What a step contains is decided by `StepEvent` (a tool key and an optional id): there is no field to put anything else in.
 */
export interface StepReporterOptions {
  post: (body: StepsRequest, signal: AbortSignal) => Promise<StepsResponse>;
  nonce: string;
  /** Wait this long after the first queued step so a burst leaves as one request. */
  batchDelayMs?: number;
  maxBatch?: number;
  maxQueued?: number;
  maxFailures?: number;
  requestTimeoutMs?: number;
  finishTimeoutMs?: number;
  /** Called once when the reporter gives up for this run, with a reason that contains no content. Optional. */
  onGaveUp?: (why: string) => void;
}

export class StepReporter {
  private queue: StepsRequest['steps'] = [];
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inflight: Promise<void> | null = null;
  private failures = 0;
  private stopped = false;
  /** Steps dropped because the queue was full: for the log, never sent. */
  dropped = 0;
  /** Steps the server confirmed. */
  sent = 0;

  private readonly batchDelayMs: number;
  private readonly maxBatch: number;
  private readonly maxQueued: number;
  private readonly maxFailures: number;
  private readonly requestTimeoutMs: number;
  private readonly finishTimeoutMs: number;

  constructor(private readonly o: StepReporterOptions) {
    this.batchDelayMs = o.batchDelayMs ?? 400;
    this.maxBatch = o.maxBatch ?? 25;
    this.maxQueued = o.maxQueued ?? 200;
    this.maxFailures = o.maxFailures ?? 3;
    this.requestTimeoutMs = o.requestTimeoutMs ?? 5_000;
    this.finishTimeoutMs = o.finishTimeoutMs ?? 3_000;
  }

  /** The adapter's callback. Never throws, never blocks. */
  readonly push = (step: StepEvent): void => {
    if (this.stopped) return;
    this.seq += 1; // numbered even when dropped, so the server can see a gap rather than a silent renumbering
    if (this.queue.length >= this.maxQueued) {
      this.dropped += 1;
      return;
    }
    // Rebuilt field by field, so a caller that hands in an object with extra keys cannot get them onto the wire.
    this.queue.push({ seq: this.seq, tool: step.tool, ...(step.target ? { target: { kind: step.target.kind, id: step.target.id } } : {}) });
    this.schedule();
  };

  private schedule(): void {
    if (this.timer || this.inflight || this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.kick();
    }, this.batchDelayMs);
    this.timer.unref?.();
  }

  private kick(): void {
    if (this.inflight || this.stopped || this.queue.length === 0) return;
    const batch = this.queue.splice(0, this.maxBatch);
    this.inflight = this.send(batch).finally(() => {
      this.inflight = null;
      if (this.queue.length > 0) this.schedule();
    });
  }

  private async send(batch: StepsRequest['steps']): Promise<void> {
    try {
      const res = await this.o.post({ nonce: this.o.nonce, steps: batch }, AbortSignal.timeout(this.requestTimeoutMs));
      this.failures = 0;
      this.sent += res?.accepted ?? 0;
    } catch (e) {
      if (e instanceof RunnerApiError && [401, 403, 404, 409, 413, 422].includes(e.status)) {
        this.giveUp(`the server answered ${e.status}${e.code ? ` ${e.code}` : ''}`);
        return;
      }
      this.failures += 1;
      if (this.failures >= this.maxFailures) this.giveUp('the server could not be reached');
    }
  }

  private giveUp(why: string): void {
    if (this.stopped) return;
    this.stopped = true;
    this.queue = [];
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try {
      this.o.onGaveUp?.(why);
    } catch {
      // the log must not be able to break the run either
    }
  }

  /** Sends what is left, waiting at most `finishTimeoutMs`. Always resolves. Call before the wake is completed (after it, the lease is gone). */
  async finish(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const drain = (async () => {
      while (!this.stopped && (this.queue.length > 0 || this.inflight)) {
        if (this.inflight) await this.inflight;
        else this.kick();
      }
    })();
    let t: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => {
      t = setTimeout(resolve, this.finishTimeoutMs);
      t.unref?.();
    });
    try {
      await Promise.race([drain.catch(() => undefined), limit]);
    } finally {
      if (t) clearTimeout(t);
      this.stopped = true; // anything still queued after the limit is dropped: the run is over
      this.queue = [];
    }
  }
}
