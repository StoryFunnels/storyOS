import { Logger } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { recordLinearImageCopyEvent } from '../activity/structural-events';
import { findLinearUploadNames, findLinearUploadUrls, LINEAR_UPLOAD_HOST, linearUploadKey, redactLinearUrl, rewriteLinearUploadUrls } from './linear-image-urls';
import type { ExistingCopy, ImageCopyReport, ImageFailureReason, ImageOutcome, ImagePlace, LinearImageCopyService } from './linear-image-copy.service';
import { markdownToBlocks, type Block } from './markdown-to-blocks';

/**
 * Ticket #1478, part 2 - the Linear IMPORT copies the images it meets.
 *
 * WHY. Part 1 repairs a team that has already cut over. Left alone, every new import would put the same problem back: the importer writes
 * `![alt](https://uploads.linear.app/...)` as a "!" and a link, which only a Linear sign-in can open. So the import, while the team's Linear
 * key still works, copies each image into StoryOS and writes the description, comment or document with a real image block pointing at the
 * copy. The copy step is part 1's `LinearImageCopyService.copyImages` (the credential goes only to `uploads.linear.app`, redirects are never
 * followed with it, 10 MB and PNG/JPEG/GIF/WebP by the bytes, one stored copy per address): nothing is re-implemented here.
 *
 * WHAT THIS DOES NOT TOUCH. `linear_description` (the hidden copy of Linear's own text, which the next sync compares with) is written from
 * Linear's text before any of this runs and is never changed. A description, comment or document that already exists is not rewritten by
 * an import (the importer only fills a blank description and creates a comment once), and this class is only ever asked for text that is
 * about to be written - so a re-import fetches nothing for what it already imported, and a scheduled mirror does not retry an image that
 * failed on a text it will not write again (the repair is the way back for those: `POST .../integrations/linear/images/copy`).
 *
 * AN IMAGE THAT CANNOT BE COPIED never fails the import. Its original link stays in the text, and it is listed in the run's report with the
 * reason and where it is (`report().failures`). An image left UNTRIED (see the cap) is listed too, as `not_attempted`.
 *
 * BOUNDS. At most `IMPORT_IMAGE_CAP` distinct images are FETCHED per import run (an image that already has a copy costs nothing and does not
 * count), and `copyImages` keeps at most three in flight. Past the cap the rest are `not_attempted`: the text keeps the original link, the
 * report says how many and where, and the part 1 repair copies them later. A Linear key Linear rejects three times stops the fetching for
 * the rest of the run for the same reason (the report says `linear_key_rejected`) rather than asking for every remaining image.
 *
 * SIDE EFFECTS. None of its own: the text is written through the same calls the importer already made (`DocumentsService.put`, the comment
 * insert), an image block carries no mention, and nothing here notifies anyone or triggers an automation.
 *
 * CREDENTIAL. Held in a private field, handed only to `copyImages`. Never logged, never in `report()`.
 */
export const IMPORT_IMAGE_CAP = 300;
const MAX_FAILURES_LISTED = 200;
const MAX_PLACES_PER_FAILURE = 5;

/** What the import says about an image it did not copy. `not_attempted`: it was not tried (the cap, a time limit, or a rejected key). */
export type ImportImageFailureReason = ImageFailureReason | 'not_attempted';

/** Where the text being written lives: a description (or a document's body) of the record, or a comment on it. */
export interface ImportPlace {
  databaseId: string;
  recordId: string;
  kind: 'description' | 'comment';
}

export interface ImportImageFailure {
  /** Origin + path; the query and fragment (which may carry a token) are never shown. */
  url: string;
  reason: ImportImageFailureReason;
  http_status?: number;
  /** `type_not_allowed`: what the bytes are, as one fixed word. */
  detected_type?: string;
  /** `too_large`: the limit (bytes) the file was over. */
  limit_bytes?: number;
  /** The name the file had in the text. */
  name?: string;
  places: ImagePlace[];
  places_truncated?: boolean;
}

export interface ImportImageReport {
  /** The most images fetched in one import run; past it the rest are `not_attempted`. */
  cap: number;
  /** Distinct Linear-hosted image addresses this run met in text it was writing. */
  found: number;
  /** Stored as a new copy by this run. */
  copied: number;
  /** Of `copied`, the ones that are not pictures (video, PDF, documents): ticket #1514. */
  copied_files: number;
  /** Already had a copy (from an earlier import or the repair), reused. */
  already_done: number;
  failed: number;
  /** Met but not tried: over the cap, out of time, or after Linear rejected the key. They keep their Linear link; the repair copies them later. */
  not_attempted: number;
  stopped_because?: 'cap' | 'time_budget' | 'linear_key_rejected';
  /** Every image still pointing at Linear after this run, with why and where (failed and not attempted). */
  failures: ImportImageFailure[];
  failures_truncated?: boolean;
}

export const emptyImageReport = (cap = IMPORT_IMAGE_CAP): ImportImageReport => ({ cap, found: 0, copied: 0, copied_files: 0, already_done: 0, failed: 0, not_attempted: 0, failures: [] });

type Verdict = ImageOutcome | { status: 'not_attempted' };

interface Dependencies {
  db: Db;
  copier: LinearImageCopyService;
  workspaceId: string;
  actorId: string;
  /** The workspace's Linear key. Only ever passed to `copyImages`. */
  apiKey: string;
  cap?: number;
}

export class ImportImages {
  private readonly logger = new Logger('LinearImportImages');
  private readonly cap: number;
  private existing: Map<string, ExistingCopy> | null = null;
  /** The name each address had in the text it was met in (kept from the first place), so a copy is called what people called it (ticket #1514). */
  private readonly names = new Map<string, string>();
  /** One verdict per address for the whole run: an image shown in ten places is fetched once. */
  private readonly verdicts = new Map<string, Verdict>();
  private readonly where = new Map<string, { places: ImportPlace[]; total: number }>();
  private fetched = 0;
  private rejected = 0;
  private stopped: ImportImageReport['stopped_because'];

  constructor(private readonly deps: Dependencies) {
    this.cap = deps.cap ?? IMPORT_IMAGE_CAP;
  }

  /**
   * The markdown as blocks, with the Linear-hosted images it holds copied into StoryOS and pointed at. With none in it, this is exactly
   * `markdownToBlocks(markdown)`. Never throws because of an image: whatever cannot be copied stays as the original link.
   */
  async blocks(markdown: string, place: ImportPlace): Promise<Block[]> {
    const plain = markdownToBlocks(markdown);
    if (!markdown.includes(LINEAR_UPLOAD_HOST)) return plain;
    const addresses = findLinearUploadUrls(plain);
    if (addresses.length === 0) return plain;
    for (const [address, name] of findLinearUploadNames(plain)) if (!this.names.has(address)) this.names.set(address, name);
    try {
      await this.settle(addresses);
    } catch (error) {
      // A failure of our own (the database, say): the text is still imported, with Linear's links, and the images are reported as not copied.
      this.logger.warn(`linear import for ${this.deps.workspaceId}: copying images failed: ${error instanceof Error ? error.name : 'error'}`);
      for (const a of addresses) if (!this.verdicts.has(a)) this.verdicts.set(a, { status: 'failed', reason: 'store_failed' });
    }
    for (const a of addresses) this.note(a, place);
    const copies = new Map<string, string>();
    const pictures = new Map<string, string>();
    for (const a of addresses) {
      const v = this.verdicts.get(a);
      if (v && (v.status === 'copied' || v.status === 'already_done')) {
        copies.set(a, v.copyUrl);
        if (v.kind === 'image') pictures.set(a, v.copyUrl);
      }
    }
    if (copies.size === 0) return plain;
    // Picture syntax becomes image blocks (only for a copy that IS a picture: an image block pointing at a video would show nothing); any other
    // address that was copied (a link to it, a PDF or a recording, a bare address) is rewritten in place, so its name stays the link's text.
    return rewriteLinearUploadUrls(markdownToBlocks(markdown, { images: pictures }), copies).value;
  }

  /** Decide, fetch and store the addresses this run has no verdict for yet. */
  private async settle(addresses: string[]): Promise<void> {
    const fresh = [...new Set(addresses)].filter((a) => !this.verdicts.has(a));
    if (fresh.length === 0) return;
    this.existing ??= await this.deps.copier.existingCopies(this.deps.workspaceId);
    const existing = this.existing;
    const toTry: string[] = [];
    for (const a of fresh) {
      if (existing.has(linearUploadKey(a))) toTry.push(a); // a copy exists: no fetch, so it costs nothing
      else if (this.rejected >= 3) this.refuse(a, 'linear_key_rejected');
      else if (this.fetched >= this.cap) this.refuse(a, 'cap');
      else { this.fetched++; toTry.push(a); }
    }
    if (toTry.length === 0) return;
    const state: { complete: boolean; stopped_because?: ImageCopyReport['stopped_because']; counts: { not_attempted: number } } = { complete: true, counts: { not_attempted: 0 } };
    const outcomes = await this.deps.copier.copyImages(this.deps.workspaceId, this.deps.actorId, this.deps.apiKey, toTry, existing, state, this.names);
    for (const a of toTry) {
      const o = outcomes.get(a);
      if (!o) {
        // `copyImages` stopped starting images (its own time budget, or the key rejected three times in this call).
        if (state.stopped_because === 'linear_key_rejected') this.rejected = 3;
        this.refuse(a, state.stopped_because === 'linear_key_rejected' ? 'linear_key_rejected' : 'time_budget');
        continue;
      }
      if (o.status === 'failed' && o.reason === 'unauthorized') this.rejected++;
      this.verdicts.set(a, o);
    }
  }

  private refuse(address: string, why: NonNullable<ImportImageReport['stopped_because']>) {
    this.stopped ??= why;
    this.verdicts.set(address, { status: 'not_attempted' });
  }

  /** Remember where an address was met (a few places each; the total is kept), for the report. */
  private note(address: string, place: ImportPlace) {
    const w = this.where.get(address) ?? this.where.set(address, { places: [], total: 0 }).get(address)!;
    w.total++;
    if (w.places.length < MAX_PLACES_PER_FAILURE && !w.places.some((p) => p.recordId === place.recordId && p.kind === place.kind)) w.places.push(place);
  }

  /** The run's report. Reads the title, number and database of each place that is listed (one query); never an address's query string or the key. */
  async report(): Promise<ImportImageReport> {
    const r = emptyImageReport(this.cap);
    r.found = this.verdicts.size;
    const unlisted: Array<[string, Verdict]> = [];
    for (const [address, v] of this.verdicts) {
      if (v.status === 'copied') { r.copied++; if (v.kind === 'file') r.copied_files++; }
      else if (v.status === 'already_done') r.already_done++;
      else {
        if (v.status === 'failed') r.failed++;
        else r.not_attempted++;
        unlisted.push([address, v]);
      }
    }
    if (this.stopped) r.stopped_because = this.stopped;
    const listed = unlisted.slice(0, MAX_FAILURES_LISTED);
    if (unlisted.length > listed.length) r.failures_truncated = true;
    const names = await this.describePlaces(listed.flatMap(([a]) => this.where.get(a)?.places ?? []));
    for (const [address, v] of listed) {
      const w = this.where.get(address) ?? { places: [], total: 0 };
      r.failures.push({
        url: redactLinearUrl(address),
        reason: v.status === 'failed' ? v.reason : 'not_attempted',
        ...(v.status === 'failed' && v.httpStatus ? { http_status: v.httpStatus } : {}),
        ...(v.status === 'failed' && v.detectedType ? { detected_type: v.detectedType } : {}),
        ...(v.status === 'failed' && v.limitBytes ? { limit_bytes: v.limitBytes } : {}),
        ...(this.names.get(address) ? { name: this.names.get(address)!.slice(0, 200) } : {}),
        places: w.places.map((p) => names.get(`${p.kind}:${p.recordId}`) ?? { kind: p.kind, record_id: p.recordId, database_id: p.databaseId, database: '', record_number: null, record_title: '' }),
        ...(w.total > w.places.length ? { places_truncated: true } : {}),
      });
    }
    return r;
  }

  /** One line in the audit log for a run that stored copies: counts only, the same event the repair writes. A run that copied nothing wrote nothing worth auditing. */
  async audit(report: ImportImageReport): Promise<void> {
    if (report.copied === 0) return;
    const byReason: Record<string, number> = {};
    for (const f of report.failures) byReason[f.reason] = (byReason[f.reason] ?? 0) + 1;
    await recordLinearImageCopyEvent(this.deps.db, {
      workspaceId: this.deps.workspaceId,
      counts: { images_found: report.found, images_copied: report.copied, images_already_done: report.already_done, images_failed: report.failed, images_not_attempted: report.not_attempted },
      failuresByReason: byReason,
      complete: report.not_attempted === 0,
    }).catch((error) => this.logger.error(`linear import for ${this.deps.workspaceId}: the audit event could not be written: ${String(error)}`));
  }

  private async describePlaces(places: ImportPlace[]): Promise<Map<string, ImagePlace>> {
    const out = new Map<string, ImagePlace>();
    const ids = [...new Set(places.map((p) => p.recordId))];
    if (ids.length === 0) return out;
    try {
      const res = (await this.deps.db.execute(sql`
        SELECT r.id, r.number, r.title, r.database_id, db.name AS database_name
        FROM records r JOIN databases db ON db.id = r.database_id
        WHERE r.id IN (${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)})`)) as unknown as { rows: Array<Record<string, unknown>> };
      const byId = new Map(res.rows.map((r) => [String(r['id']), r]));
      for (const p of places) {
        const r = byId.get(p.recordId);
        if (!r) continue;
        out.set(`${p.kind}:${p.recordId}`, {
          kind: p.kind, record_id: p.recordId, database_id: String(r['database_id']), database: String(r['database_name']),
          record_number: r['number'] === null || r['number'] === undefined ? null : Number(r['number']), record_title: String(r['title'] ?? '').slice(0, 120),
        });
      }
    } catch (error) {
      this.logger.warn(`linear import for ${this.deps.workspaceId}: naming the places of the image report failed: ${error instanceof Error ? error.name : 'error'}`);
    }
    return out;
  }
}
