import type { ZodObject, ZodRawShape } from 'zod';
import type { ConnectionFetcher } from '../../connections/providers/types';

/**
 * #239 — one page/cycle's worth of work handed to a provider's `sync()`.
 * `emit` is awaited so the engine's per-batch upsert (and quota bookkeeping)
 * happens before the provider fetches the next page — back-pressure, not a
 * buffered pipe.
 */
export interface SourceSyncContext {
  auth: unknown;
  config: Record<string, unknown>;
  /** Provider-owned opaque state (page tokens, watermarks), round-tripped
   * verbatim from the previous cycle's returned `cursor` ({} on first run). */
  cursor: Record<string, unknown>;
  /** Set when the source has synced before — providers use it to decide how
   * far back to walk (e.g. comments stop once older than the watermark). */
  since?: Date;
  fetcher: ConnectionFetcher;
  emit(items: Array<Record<string, unknown>>): Promise<void>;
  /**
   * Resolve the live external-key values already stored by ANOTHER source
   * (same workspace) — e.g. youtube.metrics enumerating video ids off a
   * paired youtube.videos source instead of a second `video_ids` config
   * knob. Returns [] if the source doesn't exist or has no rows yet.
   */
  lookupSourceKeys(sourceId: string): Promise<string[]>;
}

/**
 * #279 — one record's worth of work handed to a provider's `push()`. Mirrors
 * `SourceSyncContext`'s shape deliberately (auth/config/fetcher), swapping
 * the paginated read loop for a single write target.
 */
export interface SourcePushContext {
  auth: unknown;
  config: Record<string, unknown>;
  fetcher: ConnectionFetcher;
  /** The value stored at the source's `external_key_field_id` — identifies
   * WHICH remote entity this record's change goes to. */
  externalKey: string;
  /**
   * The fields being pushed, keyed by the PROVIDER'S OWN external key — the
   * same vocabulary `sync()`'s emitted items and `field_mapping`'s keys use,
   * never a StoryOS field id or api_name. Only `out`/`both`-mapped fields
   * whose value actually changed this write are included (#280/#281); the
   * caller (`WriteBackSubscriber`) does the field_mapping translation in both
   * directions, so a provider's `push()` never needs to know a StoryOS field
   * exists, mirroring how `sync()` never needs to know one either.
   */
  values: Record<string, unknown>;
}

export interface PushResult {
  /** Provider-owned metadata about the push, stored verbatim on the run row —
   * same contract as `sync()`'s `stats`. Omit for nothing to show. */
  stats?: Record<string, unknown>;
}

/**
 * A provider's `sync()` throws this instead of a plain `Error` when a run
 * must be recorded as `'error'` AND the cursor still needs to change — e.g.
 * MN-262's Apify provider clearing a stuck `pending_run_id` once its overall
 * polling ceiling passes, so the next tick starts a fresh run instead of
 * resuming a dead one forever. A plain thrown `Error` leaves the cursor
 * untouched (SourcesService.runOne), which is the right default for every
 * transient failure — a network blip must not silently forget a legitimate
 * in-flight run.
 */
export class SourceSyncError extends Error {
  readonly cursor?: Record<string, unknown>;
  constructor(message: string, cursor?: Record<string, unknown>) {
    super(message);
    this.name = 'SourceSyncError';
    this.cursor = cursor;
  }
}

/**
 * A registered source provider (#239 Step 2, mirrors connections/providers'
 * ProviderDescriptor). Adding one — MN-261/MN-262 — is a new file here plus
 * one entry in `providers/index.ts`; never a schema change.
 */
export interface SourceProviderDescriptor {
  /** Registry key, stored verbatim in `sources.providerSource` — "id.subresource". */
  id: string;
  label: string;
  /** connections.provider id this source's connection must be (e.g. "google"). */
  connectionProvider: string;
  /** #111 — false when the provider is disabled by env (e.g. an integration
   * pending platform review, gated behind a feature flag). Disabled providers
   * are hidden from listProviders() and rejected on create, so a user can never
   * select a source that would always fail at sync. Defaults to enabled. */
  enabled?(): boolean;
  /**
   * #221 — a curated `set:<name>` / `brand:<slug>` ref for this provider, surfaced
   * by listProviders() so a UI creating a database FOR this source can apply it
   * instead of leaving the row blank.
   *
   * Advisory, not enforced: the databases a source binds to are created upstream
   * (the YouTube flow applies a TEMPLATE, which carries its own icon), so this is
   * for the surfaces that build a database ad-hoc. It exists because a provider
   * knowing its own mark is strictly better than each caller hard-coding one.
   */
  icon?: string;
  configSchema: ZodObject<ZodRawShape>;
  /** Shown as-is under the provider picker in the "Sync from…" dialog — MN-262's
   * responsibility framing ("Actors run under YOUR Apify account…") is this,
   * not special-cased UI copy, so any future third-party-account provider gets
   * the same treatment for free. */
  description?: string;
  /** Estimated API quota units this one sync cycle will cost — the budget
   * guard consumes this BEFORE calling sync(), so a mid-cycle failure never
   * leaves quota accounting short. Defaults to 1 (a single cheap call). */
  estimateQuotaUnits?(config: Record<string, unknown>): number;
  /** External keys a fresh config would emit, for the mapping UI's first
   * "here's what you'll get" preview before any sync has run. */
  discover?(auth: unknown, config: Record<string, unknown>, fetcher: ConnectionFetcher): Promise<{ keys: string[] }>;
  /**
   * #280 — true iff every item this provider emits carries a comparable
   * external timestamp, the one thing `newest_wins` needs to mean anything.
   * Absent means false (the safe default: comparing incomparable clocks
   * would be worse than refusing the policy), unlike most optional
   * capabilities here which default to "on" when unset — this one inverts
   * that because claiming a capability a provider never declared would be
   * the widening direction, not the narrowing one every other default here
   * chooses.
   */
  supportsNewestWins?(): boolean;
  sync(ctx: SourceSyncContext): Promise<{
    cursor: Record<string, unknown>;
    /** Provider-owned run metadata that isn't a fetched/created/updated count
     * (MN-262: `{ compute_units, apify_run_id, apify_dataset_id }`) — stored
     * verbatim on the run row (`source_runs.stats`). Omit for nothing to show. */
    stats?: Record<string, unknown>;
    /** Ticket #1470 — true when the provider stopped at its own per-run budget with work left (a long first backfill). The engine keeps
     * the cursor, leaves the source due, and the next scheduler pass continues, instead of waiting for the next slot. */
    more?: boolean;
  }>;
  /**
   * #279 (write-back, slice A) — push a local record's change back to the
   * external system. Optional: absent means pull-only, true of every
   * provider today. Even when a provider defines this, THIS slice never
   * calls it outside a provider's own tests — `WriteBackSubscriber` only
   * logs what would be pushed (see its own doc comment for why).
   */
  push?(ctx: SourcePushContext): Promise<PushResult>;
}

/**
 * #111 — a provider with no `enabled()` is always on; one that defines it is on
 * only when it returns true (e.g. LinkedIn gated on LINKEDIN_ACTIONS_ENABLED).
 * The catalog filters on this and `create` rejects disabled ones, so a user can
 * never pick a source that would only ever fail at sync.
 */
export function isProviderEnabled(p: SourceProviderDescriptor): boolean {
  return p.enabled?.() ?? true;
}
