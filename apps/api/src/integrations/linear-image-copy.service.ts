import { ConflictException, Inject, Injectable, Logger } from '@nestjs/common';
import { and, eq, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { comments, workspaceFiles } from '../db/schema';
import { DocumentsService } from '../documents/documents.service';
import { FilesService, importedFileMaxBytes } from '../files/files.service';
import { dispositionFilename } from '../files/remote-file-fetch';
import { recordLinearImageCopyEvent } from '../activity/structural-events';
import { findLinearUploadNames, findLinearUploadUrls, linearUploadKey, redactLinearUrl, rewriteLinearUploadUrls } from './linear-image-urls';
import { declaredTypeAllowed, isTextName } from '../files/file-types';
import { fetchLinearUploadStream, probeLinearUpload, type LinearUploadFetchOptions } from './linear-upload-fetch';

/**
 * Ticket #1478 - copy the images a workspace still holds as `uploads.linear.app` addresses into StoryOS, and point the text at the copy.
 *
 * WHY. Linear keeps an uploaded image private: without a Linear sign-in the address answers 401, and when a team leaves Linear the
 * images go with it. The importer keeps the address as text (markdown-to-blocks.ts), so a team that has cut over reads descriptions and
 * comments whose pictures only Linear can serve. This is the REPAIR for a team that has already cut over, while its Linear key still
 * works. (Copying inside the import itself is the second part of the ticket, linear-import-images.ts; `copyImages` below is the step it reuses.)
 *
 * WHAT IT TOUCHES. Descriptions (a record's document - an issue's description, a project document is one too) and comments of the
 * whole workspace, found by the address itself rather than by "which records came from Linear": the set is defined by the thing we are
 * repairing, so content moved or pasted since the import is covered, and nothing that holds no Linear address is read twice. Only the
 * address is changed, in place (linear-image-urls.ts): no block is rebuilt, flattened or reordered. The hidden `linear_description`
 * bookkeeping text is left as it is on purpose - it is what the next sync compares Linear's own text with.
 *
 * WHERE THE COPY LIVES. As an editor image (`workspace_files`, the store the editor itself uses and the one `/api/v1/files/<id>` serves),
 * not as a record attachment: an attachment is bound to one record and downloaded through an authenticated route, so an `<img>` in a
 * comment on another record could not load it. It is stored through `FilesService.upload`, so it has exactly the editor image's limits
 * (10 MB; PNG, JPEG, GIF or WebP by its BYTES; SVG refused).
 *
 * SAFE TO RUN TWICE. A rewritten address no longer matches, so a finished image is never found again. A copy made but not yet written
 * into the text (a crash, a document edited meanwhile) is found by its key - the file's name carries a hash of the Linear address - and
 * reused, not stored a second time. A run is bounded (`limit` images, a time budget) and says `complete: false` when it stopped short;
 * running it again carries on.
 *
 * SIDE EFFECTS. A document is written through `DocumentsService.put` as source `import` with the mention reconcile skipped: it keeps its
 * version history and shows in the activity feed as "edited the description" by the admin who ran this, but nobody is notified, no
 * backlink changes and no automation fires (the document write emits no event). A comment is rewritten in place: no `edited` mark, its
 * `updated_at` kept, no notification. Both writes are compare-and-set against what was read, so a person's concurrent edit is never
 * overwritten; that place is reported and the next run does it.
 *
 * FILES TOO (ticket #1514). The same step copies the other things people attach - screen recordings (mp4, webm, mov), PDFs, and a short
 * list of documents (zip, docx, xlsx, pptx, txt, csv) - and pictures over the editor's 10 MB. The type is decided by the BYTES against an
 * allow-list (files/file-types.ts); anything else (HTML, SVG, XML, script, an unknown format) is refused as `type_not_allowed` and named in
 * the report. A file is read as a STREAM and written to storage as one (`FilesService.storeImportedFile`): it is never held in memory, and the
 * limit (`IMPORTED_FILE_MAX_BYTES`, 250 MB by default, never more than 1 GiB) is enforced while it is read. It keeps its NAME (the text that
 * showed it, or the name the upload host gave it) and the text keeps pointing at it by that name: a file is a link in the text, and only its
 * address changes, so `[Screen recording.mp4](linear-address)` becomes `[Screen recording.mp4](/api/v1/files/<id>)`. (The editor has no video
 * block; a named link opens the file, and a video is played by the browser from the same address.) THE SEAM FOR THE OTHER IMPORTERS: the
 * fetch is `fetchRemoteFile` (files/remote-file-fetch.ts, with a per-source policy for the credential) and the store is
 * `FilesService.storeImportedFile`; this class is the Linear-specific part around them (which text holds addresses, what a key and a name are).
 *
 * CREDENTIAL. The stored Linear key is read here and handed to `fetchLinearUpload`, which sends it only to `uploads.linear.app`. It is
 * never returned, logged, or written to the audit log (counts only).
 */
export type ImageFailureReason =
  | 'unauthorized' | 'forbidden' | 'not_found' | 'too_large' | 'type_not_allowed' | 'rate_limited' | 'redirect_refused' | 'blocked_address' | 'network' | 'http_error' | 'store_failed';

export interface ImagePlace {
  kind: 'description' | 'comment';
  record_id: string;
  database_id: string;
  database: string;
  record_number: number | null;
  record_title: string;
  comment_id?: string;
}

export interface ImageFailure {
  /** Origin + path; the query and fragment (which may carry a token) are never shown. */
  url: string;
  reason: ImageFailureReason;
  http_status?: number;
  /** `type_not_allowed`: what the bytes are, as one fixed word (html, svg, xml, matroska, gzip, ... or unknown). */
  detected_type?: string;
  /** `too_large`: the limit (bytes) the file was over. */
  limit_bytes?: number;
  /** The name the file had in the text (or from the upload host), when there was one. */
  name?: string;
  places: ImagePlace[];
  places_truncated?: boolean;
}

/** Ticket #1514 - one file the dry run looked at (headers only: nothing was downloaded). */
export interface DryRunFile {
  /** Origin + path, query and fragment never shown. */
  url: string;
  name: string;
  places: ImagePlace[];
  places_truncated?: boolean;
  /** The type the upload host DECLARED (a real copy decides from the bytes), or null. */
  declared_type: string | null;
  /** Bytes from the headers; null when the host did not say (never guessed). */
  size_bytes: number | null;
  /** would_copy / over_limit / type_not_allowed against the CURRENT limits; `unknown` when the headers could not say, `not_checked` when the probe failed (see `probe_error`). */
  verdict: 'would_copy' | 'over_limit' | 'type_not_allowed' | 'unknown' | 'not_checked';
  probe_error?: ImageFailureReason;
  http_status?: number;
  /**
   * `must_be_text` (ticket #1536): the file is taken by its NAME as text (`.txt`, `.csv`, `.md`), whatever type the host declares, and only if
   * its content turns out to be text. Headers cannot say that, so a `would_copy` with this is "will copy IF the content is text"; the
   * copy decides after the download and lists the file as `type_not_allowed` (`not_text`, `binary`) when it is not.
   */
  content_check?: 'must_be_text';
}

export interface DryRunSummary {
  /** Files the dry run asked about this call (those without a copy yet, within `limit`/`offset`). */
  probed: number;
  /** Largest size seen, bytes (null when no size was known). */
  largest_bytes: number | null;
  over_limit: number;
  type_not_allowed: number;
  unknown_size: number;
  not_checked: number;
  /** The limit the verdicts were made against: set it from `largest_bytes`. */
  limit_bytes: number;
}

export interface ImageCopyReport {
  dry_run: boolean;
  /** False when the run stopped before every image was dealt with (limit, time budget, or a rejected key): run it again. */
  complete: boolean;
  stopped_because?: 'limit' | 'time_budget' | 'linear_key_rejected' | 'more_content_than_one_read' | 'places_not_updated';
  /**
   * When `complete` is false: the `offset` to send next so the run goes on past the images that cannot be copied (they stay in the text, so
   * they stay in the list; without it a few permanent failures at the front of the list would use every call's `limit`). Absent when complete.
   */
  next_offset?: number;
  /** Whether the workspace has a Linear key stored (a dry run needs none; a real run does). */
  linear_connected: boolean;
  counts: {
    /** Distinct Linear-hosted image addresses found in the content read. */
    found: number;
    /** Descriptions + comments that hold at least one such address. */
    places: number;
    /** Stored as a new copy by this run. A dry run: how many it would store. */
    copied: number;
    /** Of `copied`, the ones that are not pictures (video, PDF, documents): ticket #1514. */
    copied_files: number;
    /** Already had a copy from an earlier run, reused rather than stored again. */
    already_done: number;
    failed: number;
    /** Found but not tried this call (over the limit / out of time). */
    not_attempted: number;
    descriptions_rewritten: number;
    comments_rewritten: number;
    /** Places whose text could not be updated this call (edited meanwhile): their copies are kept, the next run writes them. */
    places_not_updated: number;
  };
  failures: ImageFailure[];
  failures_truncated?: boolean;
  /** Dry run only, and only with a stored Linear key: each not-yet-copied file with its declared type, size and verdict (ticket #1514). */
  files?: DryRunFile[];
  summary?: DryRunSummary;
}

export interface ImageCopyOptions {
  dryRun: boolean;
  /** Most distinct images dealt with in one call. */
  limit?: number;
  /** Distinct images to skip at the front of the list (see `next_offset`). */
  offset?: number;
}

/** One stored text that holds Linear addresses. */
interface Unit {
  kind: 'description' | 'comment';
  place: ImagePlace;
  /** The name each address had in this text, when it had one. */
  names: Map<string, string>;
  /** description: the document's version; comment: unused. */
  version: number;
  content: unknown;
  /** comment: its updated_at, kept. */
  updatedAt?: Date;
  urls: string[];
}

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const SCAN_LIMIT = 1000;
const MAX_FAILURES_LISTED = 200;
const MAX_PLACES_PER_FAILURE = 5;
const COPY_PREFIX = 'linear-';

/** A copy already stored: its file id, and its stored type (a picture and any other file are pointed at differently). */
export interface ExistingCopy { id: string; mime: string }
const kindOfMime = (mime: string): 'image' | 'file' => (mime.startsWith('image/') ? 'image' : 'file');

type Row = Record<string, unknown>;
const rowsOf = (res: unknown): Row[] => (res as { rows: Row[] }).rows;

/** Copy the file's key out of the name `linear-<24 hex>-<name>`. */
const keyOfFilename = (name: string): string | null => /^linear-([0-9a-f]{24})-/.exec(name)?.[1] ?? null;

export type ImageOutcome =
  | { status: 'copied' | 'already_done'; copyUrl: string; /** A picture (an image block may point at it) or any other file (a link does). */ kind: 'image' | 'file' }
  | { status: 'failed'; reason: ImageFailureReason; httpStatus?: number; detectedType?: string; limitBytes?: number };

/** What a file is called in the copy: the name from the text, else the one the upload host offered, else the last part of the address. Cleaned: no path, no control characters. */
export function copyName(hint: string | undefined, disposition: string | null, address: string): string {
  const raw = hint || dispositionFilename(disposition) || parseName(address) || 'file';
  const noControls = [...raw].map((c) => (c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127 ? '_' : c)).join('');
  const clean = noControls.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, 200);
  return clean || 'file';
}

@Injectable()
export class LinearImageCopyService {
  private readonly logger = new Logger(LinearImageCopyService.name);
  /** Swappable in tests: the transport the guarded fetch uses (its address checks still run), the clock and the sleep. */
  transport: typeof fetch | undefined;
  sleep: LinearUploadFetchOptions['sleep'];
  now: LinearUploadFetchOptions['now'];
  /** Swappable in tests: the per-file limit (otherwise `IMPORTED_FILE_MAX_BYTES`, 250 MB by default). */
  maxFileBytes: number | undefined;
  /** A source that sends nothing for this long is abandoned (a file is read as a stream, so a stall must not hold a worker for ever). */
  idleTimeoutMs: number | undefined;
  /** Images fetched at once. Low on purpose: Linear's uploads host is shared with the rest of the team's traffic. */
  concurrency = 3;
  /** Stop starting new images after this long, so a call answers before a proxy gives up. */
  timeBudgetMs = 100_000;
  /** One run per workspace at a time (in this process). A second call is refused rather than racing the first. */
  private readonly running = new Set<string>();

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly files: FilesService,
    private readonly documents: DocumentsService,
  ) {}

  // ───────────────────────────────── the cheap count (cut-over screen) ─────────────────────────────────

  /**
   * How many descriptions and comments still hold a Linear-hosted address, per space, in two queries. A candidate filter only (the text
   * contains the host): the exact rule is `findLinearUploadUrls`, used by the run. Never reads a body into memory.
   */
  async pendingBySpace(workspaceId: string): Promise<Map<string, { descriptions: number; comments: number }>> {
    const out = new Map<string, { descriptions: number; comments: number }>();
    const add = (spaceId: string, key: 'descriptions' | 'comments', n: number) => {
      const cur = out.get(spaceId) ?? { descriptions: 0, comments: 0 };
      cur[key] += n;
      out.set(spaceId, cur);
    };
    const docs = await this.db.execute(sql`
      SELECT db.space_id AS space_id, count(*)::int AS n
      FROM documents d JOIN records r ON r.id = d.record_id JOIN databases db ON db.id = r.database_id
      WHERE db.workspace_id = ${workspaceId} AND r.deleted_at IS NULL AND d.content::text LIKE '%uploads.linear.app/%'
      GROUP BY db.space_id`);
    for (const r of rowsOf(docs)) add(String(r['space_id']), 'descriptions', Number(r['n']));
    const coms = await this.db.execute(sql`
      SELECT db.space_id AS space_id, count(*)::int AS n
      FROM comments c JOIN records r ON r.id = c.record_id JOIN databases db ON db.id = r.database_id
      WHERE db.workspace_id = ${workspaceId} AND r.deleted_at IS NULL AND c.deleted_at IS NULL AND c.body::text LIKE '%uploads.linear.app/%'
      GROUP BY db.space_id`);
    for (const r of rowsOf(coms)) add(String(r['space_id']), 'comments', Number(r['n']));
    return out;
  }

  // ───────────────────────────────── the run ─────────────────────────────────

  /**
   * `readKey` is how the caller reads the stored Linear key (`LinearService.apiKeyFor`). It is passed in rather than injected because the
   * IMPORT (LinearService) reuses `copyImages` below, and a service cannot hold the one that holds it.
   */
  async run(workspaceId: string, actorId: string, options: ImageCopyOptions, readKey: () => Promise<string>): Promise<ImageCopyReport> {
    const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(options.limit ?? DEFAULT_LIMIT)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    let apiKey: string | null = null;
    try {
      apiKey = await readKey();
    } catch (error) {
      if (!options.dryRun) throw error; // a real run needs the key: "Configure a Linear API key first"
    }
    if (this.running.has(workspaceId)) throw new ConflictException('A Linear image copy is already running for this workspace. Wait for it to answer, then run it again.');
    this.running.add(workspaceId);
    try {
      return await this.runUnlocked(workspaceId, actorId, apiKey, limit, offset, options.dryRun);
    } finally {
      this.running.delete(workspaceId);
    }
  }

  private async runUnlocked(workspaceId: string, actorId: string, apiKey: string | null, limit: number, offset: number, dryRun: boolean): Promise<ImageCopyReport> {
    const { units, truncated } = await this.scan(workspaceId);
    const places = new Map<string, ImagePlace[]>();
    for (const u of units) for (const url of u.urls) (places.get(url) ?? places.set(url, []).get(url)!).push(u.place);
    const names = new Map<string, string>();
    for (const u of units) for (const [url, name] of u.names) if (!names.has(url)) names.set(url, name);
    const all = [...places.keys()];
    const addresses = all.slice(offset);
    const existing = await this.existingCopies(workspaceId);

    const report: ImageCopyReport = {
      dry_run: dryRun,
      complete: true,
      linear_connected: apiKey !== null,
      counts: { found: all.length, places: units.length, copied: 0, copied_files: 0, already_done: 0, failed: 0, not_attempted: 0, descriptions_rewritten: 0, comments_rewritten: 0, places_not_updated: 0 },
      failures: [],
    };
    if (truncated) { report.complete = false; report.stopped_because = 'more_content_than_one_read'; }

    if (dryRun) {
      // Nothing is fetched or written: what a real run would do, by what already has a copy.
      report.complete = !truncated;
      const todo: string[] = [];
      for (const url of all) {
        if (existing.has(linearUploadKey(url))) report.counts.already_done++;
        else { report.counts.copied++; todo.push(url); }
      }
      // Ticket #1514: with the key, ask the upload host for each file's type and size (headers only, one at a time, no body read).
      if (apiKey !== null) await this.probeFiles(apiKey, todo.slice(offset, offset + limit), places, names, report);
      if (apiKey !== null) {
        // `next_offset` counts addresses in the not-yet-copied list: where the next call picks up.
        const done = report.summary?.probed ?? 0;
        if (offset + done < todo.length) { report.complete = false; report.stopped_because ??= 'limit'; report.next_offset = offset + done; }
      }
      return report;
    }

    const batch = addresses.slice(0, limit);
    report.counts.not_attempted = addresses.length - batch.length;
    if (report.counts.not_attempted > 0) { report.complete = false; report.stopped_because ??= 'limit'; }

    const outcomes = await this.copyImages(workspaceId, actorId, apiKey!, batch, existing, report, names);

    // Rewrite each place with the addresses that were copied; one that failed stays as it was.
    const replacements = new Map<string, string>();
    for (const [url, o] of outcomes) if (o.status !== 'failed') replacements.set(url, o.copyUrl);
    const notUpdated: Unit[] = [];
    for (const u of units) {
      const mine = new Map([...replacements].filter(([url]) => u.urls.includes(url)));
      if (mine.size === 0) continue;
      const written = await this.writeUnit(workspaceId, actorId, u, mine);
      if (written === 'written') report.counts[u.kind === 'description' ? 'descriptions_rewritten' : 'comments_rewritten']++;
      else if (written === 'not_updated') { report.counts.places_not_updated++; notUpdated.push(u); }
    }

    for (const [url, o] of outcomes) {
      if (o.status === 'copied') { report.counts.copied++; if (o.kind === 'file') report.counts.copied_files++; }
      else if (o.status === 'already_done') report.counts.already_done++;
      else if (o.status === 'failed') {
        report.counts.failed++;
        if (report.failures.length >= MAX_FAILURES_LISTED) { report.failures_truncated = true; continue; }
        const where = places.get(url) ?? [];
        report.failures.push({
          url: redactLinearUrl(url), reason: o.reason, ...(o.httpStatus ? { http_status: o.httpStatus } : {}),
          ...(o.detectedType ? { detected_type: o.detectedType } : {}), ...(o.limitBytes ? { limit_bytes: o.limitBytes } : {}),
          ...(names.get(url) ? { name: names.get(url)!.slice(0, 200) } : {}),
          places: where.slice(0, MAX_PLACES_PER_FAILURE), ...(where.length > MAX_PLACES_PER_FAILURE ? { places_truncated: true } : {}),
        });
      }
    }
    if (report.counts.places_not_updated > 0) { report.complete = false; report.stopped_because ??= 'places_not_updated'; }
    if (!report.complete) {
      // The attempted images are a prefix of the list; the ones still in the text (failed, or copied but not written) stay in it.
      const stuck = new Set<string>([...outcomes].filter(([, o]) => o.status === 'failed').map(([url]) => url));
      for (const u of notUpdated) for (const url of u.urls) if (replacements.has(url)) stuck.add(url);
      report.next_offset = offset + stuck.size;
    }

    // Counts only: never an address, a title or the key.
    const failuresByReason: Record<string, number> = {};
    for (const f of report.failures) failuresByReason[f.reason] = (failuresByReason[f.reason] ?? 0) + 1;
    await recordLinearImageCopyEvent(this.db, {
      workspaceId,
      counts: {
        images_found: report.counts.found, images_copied: report.counts.copied, images_already_done: report.counts.already_done, images_failed: report.counts.failed,
        images_not_attempted: report.counts.not_attempted, descriptions_rewritten: report.counts.descriptions_rewritten, comments_rewritten: report.counts.comments_rewritten,
      },
      failuresByReason,
      complete: report.complete,
    }).catch((error) => this.logger.error(`linear image copy for ${workspaceId}: the audit event could not be written: ${String(error)}`));
    return report;
  }

  /** Ticket #1514 - the dry run's headers-only look at each file: serial, short timeout, never a body. */
  private async probeFiles(apiKey: string, addresses: string[], places: Map<string, ImagePlace[]>, names: Map<string, string>, report: ImageCopyReport): Promise<void> {
    const limit = this.maxFileBytes ?? importedFileMaxBytes();
    const files: DryRunFile[] = [];
    const started = Date.now();
    let largest: number | null = null;
    const tally = { over_limit: 0, type_not_allowed: 0, unknown_size: 0, not_checked: 0 };
    for (const [i, url] of addresses.entries()) {
      if (Date.now() - started > this.timeBudgetMs) { report.complete = false; report.stopped_because ??= 'time_budget'; break; }
      const where = places.get(url) ?? [];
      const base = { url: redactLinearUrl(url), places: where.slice(0, MAX_PLACES_PER_FAILURE), ...(where.length > MAX_PLACES_PER_FAILURE ? { places_truncated: true } : {}) };
      const got = await probeLinearUpload(url, apiKey, { transport: this.transport, sleep: this.sleep, now: this.now });
      if (!got.ok) {
        tally.not_checked++;
        files.push({ ...base, name: copyName(names.get(url), null, url), declared_type: null, size_bytes: null, verdict: 'not_checked', probe_error: got.reason, ...(got.status ? { http_status: got.status } : {}) });
      } else {
        const name = copyName(names.get(url), got.contentDisposition, url);
        const size = got.sizeBytes;
        if (size !== null) largest = largest === null ? size : Math.max(largest, size);
        else tally.unknown_size++;
        let verdict: DryRunFile['verdict'];
        if (!declaredTypeAllowed(got.contentType, name)) verdict = 'type_not_allowed';
        else if (size !== null && size > limit) verdict = 'over_limit';
        else if (size === null) verdict = 'unknown';
        else verdict = 'would_copy';
        if (verdict === 'type_not_allowed') tally.type_not_allowed++;
        if (verdict === 'over_limit') tally.over_limit++;
        files.push({ ...base, name, declared_type: got.contentType, size_bytes: size, verdict, ...(isTextName(name) && verdict !== 'type_not_allowed' ? { content_check: 'must_be_text' as const } : {}) });
      }
      if (i < addresses.length - 1) await (this.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(150); // serial and unhurried: the host is shared
    }
    report.files = files;
    report.summary = { probed: files.length, largest_bytes: largest, ...tally, limit_bytes: limit };
  }

  /**
   * Ticket #1478 - the COPY STEP, reusable by the import (part 2): for each Linear address, make sure StoryOS holds a copy and say where.
   * Idempotent by the address's key (an address already copied is reused), bounded in concurrency, and it never throws for one image: a
   * failure is that image's outcome. `existing` is the key -> file id map of copies already made (`existingCopies`).
   */
  async copyImages(
    workspaceId: string, actorId: string, apiKey: string, addresses: string[], existing: Map<string, ExistingCopy>,
    state?: { complete: boolean; stopped_because?: ImageCopyReport['stopped_because']; counts: { not_attempted: number } },
    /** The name each address had in the text (`findLinearUploadNames`), so a copy is called what people called it. */
    names?: ReadonlyMap<string, string>,
  ): Promise<Map<string, ImageOutcome>> {
    const outcomes = new Map<string, ImageOutcome>();
    const started = Date.now();
    let next = 0;
    let rejected = 0;
    const worker = async () => {
      for (;;) {
        const address = addresses[next++];
        if (address === undefined) return;
        if (Date.now() - started > this.timeBudgetMs || rejected >= 3) {
          if (state) { state.complete = false; state.stopped_because = rejected >= 3 ? 'linear_key_rejected' : 'time_budget'; state.counts.not_attempted++; }
          continue; // drain the queue, counting what was left
        }
        const outcome = await this.copyOne(workspaceId, actorId, apiKey, address, existing, names?.get(address));
        if (outcome.status === 'failed' && outcome.reason === 'unauthorized') rejected++;
        outcomes.set(address, outcome);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, this.concurrency) }, worker));
    return outcomes;
  }

  private async copyOne(workspaceId: string, actorId: string, apiKey: string, address: string, existing: Map<string, ExistingCopy>, nameHint?: string): Promise<ImageOutcome> {
    const key = linearUploadKey(address);
    const have = existing.get(key);
    if (have) return { status: 'already_done', copyUrl: `/api/v1/files/${have.id}`, kind: kindOfMime(have.mime) };

    const limit = this.maxFileBytes ?? importedFileMaxBytes();
    const got = await fetchLinearUploadStream(address, apiKey, {
      maxBytes: limit, transport: this.transport, sleep: this.sleep, now: this.now,
    });
    if (!got.ok) return { status: 'failed', reason: got.reason, ...(got.status ? { httpStatus: got.status } : {}), ...(got.reason === 'too_large' ? { limitBytes: limit } : {}) };
    const name = copyName(nameHint, got.contentDisposition, address);
    try {
      const stored = await this.files.storeImportedFile(workspaceId, { filename: `${COPY_PREFIX}${key}-${name}`, body: got.body, maxBytes: limit, idleTimeoutMs: this.idleTimeoutMs }, actorId);
      if (!stored.ok) {
        if (stored.reason === 'too_large') return { status: 'failed', reason: 'too_large', limitBytes: stored.limit };
        if (stored.reason === 'type_not_allowed') return { status: 'failed', reason: 'type_not_allowed', detectedType: stored.detected };
        return { status: 'failed', reason: 'store_failed' };
      }
      existing.set(key, { id: stored.id, mime: stored.mime });
      return { status: 'copied', copyUrl: stored.url, kind: stored.kind === 'image' ? 'image' : 'file' };
    } catch (error) {
      this.logger.warn(`linear file copy for ${workspaceId}: storing one file failed: ${error instanceof Error ? error.name : 'error'}`);
      return { status: 'failed', reason: 'store_failed' };
    }
  }

  /** The copies this workspace already holds, by the key in their name. */
  async existingCopies(workspaceId: string): Promise<Map<string, ExistingCopy>> {
    const rows = await this.db
      .select({ id: workspaceFiles.id, filename: workspaceFiles.filename, mime: workspaceFiles.mime })
      .from(workspaceFiles)
      .where(and(eq(workspaceFiles.workspaceId, workspaceId), sql`${workspaceFiles.filename} LIKE ${`${COPY_PREFIX}%`}`, sql`${workspaceFiles.revokedAt} IS NULL`));
    const out = new Map<string, ExistingCopy>();
    for (const r of rows) { const k = keyOfFilename(r.filename); if (k) out.set(k, { id: r.id, mime: r.mime }); }
    return out;
  }

  // ───────────────────────────────── reading and writing the text ─────────────────────────────────

  private async scan(workspaceId: string): Promise<{ units: Unit[]; truncated: boolean }> {
    const docs = rowsOf(await this.db.execute(sql`
      SELECT d.record_id, d.version, d.content, r.database_id, r.number, r.title, db.name AS database_name
      FROM documents d JOIN records r ON r.id = d.record_id JOIN databases db ON db.id = r.database_id
      WHERE db.workspace_id = ${workspaceId} AND d.content::text LIKE '%uploads.linear.app/%'
      ORDER BY r.created_at, r.id LIMIT ${SCAN_LIMIT}`));
    const coms = rowsOf(await this.db.execute(sql`
      SELECT c.id, c.record_id, c.body, c.updated_at, r.database_id, r.number, r.title, db.name AS database_name
      FROM comments c JOIN records r ON r.id = c.record_id JOIN databases db ON db.id = r.database_id
      WHERE db.workspace_id = ${workspaceId} AND c.deleted_at IS NULL AND c.body::text LIKE '%uploads.linear.app/%'
      ORDER BY c.created_at, c.id LIMIT ${SCAN_LIMIT}`));
    const place = (r: Row, kind: ImagePlace['kind'], commentId?: string): ImagePlace => ({
      kind, record_id: String(r['record_id']), database_id: String(r['database_id']), database: String(r['database_name']),
      record_number: r['number'] === null || r['number'] === undefined ? null : Number(r['number']), record_title: String(r['title'] ?? ''),
      ...(commentId ? { comment_id: commentId } : {}),
    });
    const units: Unit[] = [];
    for (const r of docs) {
      const urls = findLinearUploadUrls(r['content']);
      if (urls.length > 0) units.push({ kind: 'description', place: place(r, 'description'), version: Number(r['version']), content: r['content'], urls, names: findLinearUploadNames(r['content']) });
    }
    for (const r of coms) {
      const urls = findLinearUploadUrls(r['body']);
      const updatedAt = r['updated_at'] instanceof Date ? r['updated_at'] : new Date(String(r['updated_at']));
      if (urls.length > 0) units.push({ kind: 'comment', place: place(r, 'comment', String(r['id'])), version: 0, content: r['body'], updatedAt, urls, names: findLinearUploadNames(r['body']) });
    }
    return { units, truncated: docs.length >= SCAN_LIMIT || coms.length >= SCAN_LIMIT };
  }

  private async writeUnit(workspaceId: string, actorId: string, u: Unit, replacements: Map<string, string>): Promise<'written' | 'not_updated' | 'unchanged'> {
    const { value, changed } = rewriteLinearUploadUrls(u.content, replacements);
    if (!changed) return 'unchanged';
    try {
      if (u.kind === 'description') {
        // Compare-and-set on the version read: a person who edited meanwhile gets a 409 here, never an overwrite.
        await this.documents.put(workspaceId, u.place.database_id, u.place.record_id, value, u.version, actorId, 'import', undefined, undefined, { skipMentions: true });
        return 'written';
      }
      const done = await this.db
        .update(comments)
        .set({ body: value as never, updatedAt: u.updatedAt })
        .where(and(eq(comments.id, u.place.comment_id!), sql`${comments.body} = ${JSON.stringify(u.content)}::jsonb`))
        .returning({ id: comments.id });
      return done.length === 1 ? 'written' : 'not_updated';
    } catch (error) {
      if (error instanceof ConflictException) return 'not_updated';
      this.logger.warn(`linear image copy for ${workspaceId}: rewriting one ${u.kind} failed: ${error instanceof Error ? error.name : 'error'}`);
      return 'not_updated';
    }
  }
}

function parseName(address: string): string {
  try {
    return decodeURIComponent(new URL(address).pathname.split('/').filter(Boolean).pop() ?? '');
  } catch {
    return '';
  }
}
