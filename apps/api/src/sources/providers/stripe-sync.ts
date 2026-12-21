import { StripeApiError, parseStripeKey, stripeGet } from '../../connections/providers/stripe';
import type { StripeAuth, StripeQuery } from '../../connections/providers/stripe';
import type { SourceSyncContext } from './types';

/**
 * Ticket #1470 — the one sync algorithm all seven Stripe providers share. A provider is a `StripeObjectSpec` (what to list, how to
 * map one object) and this file decides how much of Stripe to read on a given run.
 *
 * ## What Stripe offers for "what changed", and what we do about it
 *
 * Every Stripe list endpoint accepts a `created[gte]` filter. NONE of them accepts an "updated since" filter: an invoice that was
 * paid, a subscription that was cancelled, a charge that was refunded changes IN PLACE and its `created` stays the same. So a
 * created cursor alone finds new objects and misses every change to an old one. The only Stripe feature that says "this object
 * changed" is the Events API (`GET /v1/events`, newest first, `created[gte]`, kept by Stripe for 30 days). So a run is:
 *
 *  1. first run, or a restart — BACKFILL: page through the whole list (`starting_after` / `has_more`), 100 per page, resumable. A
 *     bounded number of pages per run (`stripeTuning.pagesPerRun`); when the walk is not finished the run returns `more: true` and the
 *     engine runs it again on the next scheduler tick instead of waiting for the next slot, so a large account backfills in one
 *     sitting rather than one chunk a day.
 *  2. later runs — INCREMENTAL:
 *       a. NEW objects: list with `created[gte]=<watermark>` (the created cursor);
 *       b. CHANGED objects: the Events API for this object's event types since the last run, collecting the ids of objects that
 *          changed, then RETRIEVE each one (a fresh read at our pinned API version, not the event's own snapshot, which carries
 *          the account's version of the day it happened). A 404 / `deleted: true` on retrieve becomes a "Deleted in Stripe" flag;
 *          the record itself is never removed (the sources framework never deletes).
 *  3. FALL BACK to a full re-walk (step 1) — never to silently skipping — when change detection cannot be trusted:
 *       - the key may not read Events (403) or Stripe rejects the event filter (4xx): the run says so in its stats;
 *       - the last run is older than the 30 days Stripe keeps events for (we use 25);
 *       - more changed objects than refetching one by one is worth (`stripeTuning.maxChanged`), or too many event pages;
 *       - once a week regardless (`FULL_RESYNC_DAYS`), as a safety net against anything above being subtly wrong.
 *
 * A failed run never advances the cursor (the engine only stores it on success), and every write is an upsert on the Stripe id, so a
 * repeated or overlapping read changes nothing. The watermarks are taken with a five-minute overlap for the same reason.
 */

/** Mutable seam for tests (and the one place the numbers live). */
export const stripeTuning = {
  /** List pages (100 objects each) read per run before yielding with `more: true`. */
  pagesPerRun: 100,
  /** Event pages read per event type per run. */
  maxEventPages: 30,
  /** More changed ids than this and a re-walk is cheaper than retrieving them one by one. */
  maxChanged: 300,
  /** The clock, in ms; tests pin it. */
  now: () => Date.now(),
};

const PAGE_SIZE = 100;
const OVERLAP_SECONDS = 300;
const EVENTS_RETENTION_SECONDS = 25 * 24 * 3600;
const FULL_RESYNC_DAYS = 7;
const BATCH = 50;

export interface StripeObjectSpec {
  /** The role this provider plays in the account's data model — also the key of the link table in integrations/stripe-setup.ts. */
  role: string;
  /** `/customers` */
  listPath: string;
  listQuery?: StripeQuery;
  /** Stripe's id → the emitted item's external-key name (`customer_id`). */
  idKey: string;
  retrieveQuery?: StripeQuery;
  /** `type=` filters for GET /events (one request each; `*` wildcard allowed) and the `data.object.object` they must carry. */
  eventTypes: string[];
  eventObject: string;
  /** One Stripe object → one emitted item (provider-keyed, as mapProduct is for Shopify). */
  map(obj: Record<string, unknown>): Record<string, unknown>;
}

interface Cursor {
  phase: 'backfill' | 'incremental';
  /** backfill: `starting_after` of the next page. */
  after?: string | null;
  /** The created watermark for NEW objects (unix seconds). */
  high_water: number;
  /** Events with `created >=` this are still to be looked at. */
  events_since: number;
  /** When the current/last complete walk started, and when the last complete one finished (unix seconds). */
  walk_started?: number;
  last_full?: number;
}

export interface StripeSyncResult {
  cursor: Record<string, unknown>;
  stats: Record<string, unknown>;
  /** Not finished: run me again on the next tick (the engine leaves `last_sync_at` alone). */
  more: boolean;
}

const unix = (ms: number) => Math.floor(ms / 1000);

function readCursor(raw: Record<string, unknown>): Cursor | null {
  if ((raw['phase'] !== 'backfill' && raw['phase'] !== 'incremental') || typeof raw['high_water'] !== 'number') return null;
  return {
    phase: raw['phase'],
    after: typeof raw['after'] === 'string' ? raw['after'] : null,
    high_water: raw['high_water'],
    events_since: typeof raw['events_since'] === 'number' ? raw['events_since'] : raw['high_water'],
    walk_started: typeof raw['walk_started'] === 'number' ? raw['walk_started'] : undefined,
    last_full: typeof raw['last_full'] === 'number' ? raw['last_full'] : undefined,
  };
}

interface ListPage {
  data: Array<Record<string, unknown>>;
  has_more: boolean;
}

export async function syncStripeObject(ctx: SourceSyncContext, spec: StripeObjectSpec): Promise<StripeSyncResult> {
  const { key } = parseStripeKey((ctx.auth as Partial<StripeAuth> | null | undefined)?.api_key);
  const now = unix(stripeTuning.now());
  const stats: Record<string, unknown> = { requests: 0, pages: 0, emitted: 0, refetched: 0, missing: 0 };
  const get = async <T>(path: string, query: StripeQuery): Promise<T> => {
    stats['requests'] = (stats['requests'] as number) + 1;
    return stripeGet<T>(ctx.fetcher, key, path, query);
  };
  const emit = async (items: Array<Record<string, unknown>>) => {
    if (!items.length) return;
    await ctx.emit(items);
    stats['emitted'] = (stats['emitted'] as number) + items.length;
  };
  // `__update_only`: a tombstone only flags a record we already hold; it never creates a stub for an object we never stored (sources.service.ts).
  const tombstone = (id: string) => ({ [spec.idKey]: id, deleted: true, __update_only: true });
  const mapObject = (obj: Record<string, unknown>) =>
    obj['deleted'] === true ? tombstone(String(obj['id'])) : { ...spec.map(obj), deleted: false };

  /** Walk the whole list from `after`, up to the per-run page budget. */
  async function backfill(start: Cursor): Promise<StripeSyncResult> {
    let after = start.after ?? null;
    let pages = 0;
    for (;;) {
      let page: ListPage;
      try {
        page = await get<ListPage>(spec.listPath, { limit: PAGE_SIZE, ...(after ? { starting_after: after } : {}), ...spec.listQuery });
      } catch (error) {
        // The object a resumed walk was standing on was deleted in the meantime: Stripe cannot continue from it. Start the walk over —
        // idempotent upserts make that safe — rather than failing every run from here on.
        if (after && error instanceof StripeApiError && error.kind === 'bad_request' && error.code === 'resource_missing') {
          stats['restarted'] = 'the page cursor object no longer exists';
          return backfill({ ...start, after: null });
        }
        throw error;
      }
      pages += 1;
      stats['pages'] = (stats['pages'] as number) + 1;
      await emit(page.data.map(mapObject));
      const last = page.data[page.data.length - 1];
      after = last ? String(last['id']) : after;
      if (!page.has_more || !last) {
        // Walk complete. Objects created while it ran are above `high_water` (taken at its start) and are found by the next run.
        return {
          cursor: {
            phase: 'incremental',
            high_water: start.high_water,
            events_since: start.events_since,
            walk_started: start.walk_started,
            last_full: now,
          } satisfies Cursor,
          stats: { ...stats, mode: 'backfill', complete: true },
          more: false,
        };
      }
      if (pages >= stripeTuning.pagesPerRun) {
        return {
          cursor: { ...start, phase: 'backfill', after } satisfies Cursor,
          stats: { ...stats, mode: 'backfill', complete: false },
          more: true,
        };
      }
    }
  }

  const freshWalk = (reason?: string): Promise<StripeSyncResult> => {
    if (reason) stats['rewalk_reason'] = reason;
    return backfill({
      phase: 'backfill',
      after: null,
      high_water: now - OVERLAP_SECONDS,
      events_since: now - OVERLAP_SECONDS,
      walk_started: now,
    });
  };

  const stored = readCursor(ctx.cursor);
  if (!stored || stored.phase === 'backfill') return stored ? backfill(stored) : freshWalk();

  // ── incremental ───────────────────────────────────────────────────────────
  if (now - stored.events_since > EVENTS_RETENTION_SECONDS) return freshWalk('the last sync is older than the 30 days Stripe keeps events for');
  if (!stored.last_full || now - stored.last_full > FULL_RESYNC_DAYS * 24 * 3600) return freshWalk('weekly full refresh');

  // a. new objects, by the created cursor
  const seen = new Set<string>();
  let newPages = 0;
  let after: string | null = null;
  for (;;) {
    const page: ListPage = await get<ListPage>(spec.listPath, {
      limit: PAGE_SIZE,
      created: { gte: stored.high_water },
      ...(after ? { starting_after: after } : {}),
      ...spec.listQuery,
    });
    newPages += 1;
    stats['pages'] = (stats['pages'] as number) + 1;
    await emit(page.data.map(mapObject));
    for (const o of page.data) seen.add(String(o['id']));
    const last = page.data[page.data.length - 1];
    after = last ? String(last['id']) : null;
    if (!page.has_more || !last) break;
    if (newPages >= stripeTuning.pagesPerRun) return freshWalk('too many new objects for one run');
  }

  // b. changed objects, by the Events API
  const changed = new Set<string>();
  try {
    for (const type of spec.eventTypes) {
      let evAfter: string | null = null;
      for (let p = 0; ; p++) {
        if (p >= stripeTuning.maxEventPages) return freshWalk('too many events since the last run');
        const page: ListPage = await get<ListPage>('/events', {
          type,
          limit: PAGE_SIZE,
          created: { gte: stored.events_since },
          ...(evAfter ? { starting_after: evAfter } : {}),
        });
        for (const ev of page.data) {
          const obj = ((ev['data'] ?? {}) as { object?: Record<string, unknown> }).object;
          if (obj && obj['object'] === spec.eventObject && typeof obj['id'] === 'string' && !seen.has(obj['id'])) changed.add(obj['id']);
        }
        const last = page.data[page.data.length - 1];
        evAfter = last ? String(last['id']) : null;
        if (!page.has_more || !last) break;
      }
      if (changed.size > stripeTuning.maxChanged) return freshWalk('too many changed objects to refetch one by one');
    }
  } catch (error) {
    // 401 and 429 are about the key / the account, not about events: they fail the run as they would anywhere else.
    if (error instanceof StripeApiError && (error.kind === 'auth' || error.kind === 'rate_limited' || error.kind === 'server' || error.kind === 'network')) throw error;
    if (error instanceof StripeApiError) {
      stats['change_detection'] = 'full_rewalk';
      return freshWalk(`could not read Stripe events (${error.kind}) — every run re-reads all ${spec.role} until the key can read Events`);
    }
    throw error;
  }

  // c. refetch what changed
  let batch: Array<Record<string, unknown>> = [];
  for (const id of changed) {
    try {
      const obj = await get<Record<string, unknown>>(`${spec.listPath}/${encodeURIComponent(id)}`, spec.retrieveQuery ?? {});
      stats['refetched'] = (stats['refetched'] as number) + 1;
      batch.push(mapObject(obj));
    } catch (error) {
      if (error instanceof StripeApiError && error.kind === 'not_found') {
        stats['missing'] = (stats['missing'] as number) + 1;
        batch.push(tombstone(id));
      } else {
        throw error;
      }
    }
    if (batch.length >= BATCH) {
      await emit(batch);
      batch = [];
    }
  }
  await emit(batch);

  return {
    cursor: {
      phase: 'incremental',
      high_water: Math.max(stored.high_water, now - OVERLAP_SECONDS),
      events_since: now - OVERLAP_SECONDS,
      walk_started: stored.walk_started,
      last_full: stored.last_full,
    } satisfies Cursor,
    stats: { ...stats, mode: 'incremental', change_detection: 'events', changed: changed.size },
    more: false,
  };
}
