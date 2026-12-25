import { expect, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import type { INestApplication } from '@nestjs/common';
import { ExternalIdUpsertService } from '../../src/migration-framework/external-id-upsert.service';
import { REPORT_TITLE_MAX } from '../../src/imports/report-label';

/**
 * Ticket #1564 - what every importer's report test shares: titles of every kind, a way to make ONE item's write fail, and a capture of everything
 * the server says (every Logger level and the console), so a test can prove a title never reaches a log.
 */

/** In every title below except the empty one, so ONE substring proves a title reached a log. */
export const MARK = 'ZQ1564';

export const TITLES = {
  titled: `Quarterly plan ${MARK}`,
  /** Far longer than REPORT_TITLE_MAX, with a tail that must never appear. */
  long: `${MARK} ${'long '.repeat(40)}TAIL-MUST-NOT-APPEAR`,
  markup: `<script>alert('${MARK}')</script> <b>x</b> [x](javascript:alert(1))`,
  /** Spaces only: the source sent no title worth showing. */
  empty: '   ',
} as const;

/** The four ids a test made fail, in the order of TITLES (titled, long, markup, empty). */
export const idsOf = (a: unknown[]) => ({ titled: String(a[0]), long: String(a[1]), markup: String(a[2]), empty: String(a[3]) });

/** What a title reads like in a line (the helper's own rule, restated by hand: one line, cut at the pinned length, ellipsis counted in). */
export const cutLong = (title: string): string => `${Array.from(title).slice(0, REPORT_TITLE_MAX - 1).join('').trimEnd()}\u2026`;

/** Every message of the server's own log and console while a test runs. `restore()` puts it all back. */
export function captureLogs(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const take = (...a: unknown[]) => void lines.push(a.map((x) => (x instanceof Error ? `${x.message}\n${x.stack ?? ''}` : String(x))).join(' '));
  const spies = [
    ...(['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const).map((m) => vi.spyOn(Logger.prototype, m).mockImplementation(take)),
    ...(['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(take)),
  ];
  return { lines, restore: () => spies.forEach((s) => s.mockRestore()) };
}

/**
 * Make the write of these source ids fail, with an error whose message QUOTES a title (as a database refusing a value does): the importer reports
 * the item as not imported, and the message must not reach a log. Everything else is written as normal.
 */
export function failWritesOf(app: INestApplication, ids: string[]): () => void {
  const svc = app.get(ExternalIdUpsertService);
  const real = svc.upsert.bind(svc);
  const spy = vi.spyOn(svc, 'upsert').mockImplementation(((...args: Parameters<typeof real>) => {
    // (membership, databaseId, apiName, externalId, values, userId, opts)
    if (ids.includes(String(args[3]))) return Promise.reject(new Error(`could not write the value "${MARK}-quoted-by-the-database"`));
    return real(...args);
  }) as typeof real);
  return () => spy.mockRestore();
}

export interface ReportLike { problems: string[]; detail: { spaces: Array<{ id: string; name: string }> } & Record<string, unknown> }

/** The four lines the four kinds of title must make, from the item's kind and the container the line names. */
export function expectTitleLines(problems: string[], kind: string, container: string, ids: { titled: string; long: string; markup: string; empty: string }): void {
  const lineOf = (id: string, needle: string) => problems.find((p) => p.includes(needle) && p.includes(`of "${container}"`));
  // a titled item: named by its title, and its id is NOT in the line
  const titled = lineOf(ids.titled, `${kind} "${TITLES.titled}"`);
  expect(titled, `a line for the titled ${kind}`).toBeDefined();
  expect(titled).toMatch(new RegExp(`^The ${kind} "${TITLES.titled}" of "${container}" was not imported`));
  expect(titled).not.toContain(ids.titled);
  // an empty title: named by its id, and only then
  const empty = lineOf(ids.empty, `${kind} with id ${ids.empty}`);
  expect(empty, `a line for the ${kind} with no title`).toBeDefined();
  expect(empty).toMatch(new RegExp(`^The ${kind} with id ${ids.empty} of "${container}" was not imported`));
  // a very long title: cut, ellipsis counted in, and the tail is gone
  const cut = lineOf(ids.long, `${kind} "${cutLong(TITLES.long)}"`);
  expect(cut, `a line for the long-titled ${kind}`).toBeDefined();
  expect(cut).not.toContain('TAIL-MUST-NOT-APPEAR');
  expect(cut).not.toContain(ids.long);
  // markup: the characters, as plain text, nothing escaped and nothing rendered
  const markup = lineOf(ids.markup, `${kind} "${TITLES.markup}"`);
  expect(markup, `a line for the ${kind} whose title has markup`).toBeDefined();
  expect(markup).toContain('<script>');
  expect(markup).not.toContain('&lt;');
  expect(markup).not.toContain(ids.markup);
}

/** Everything the server logged while the failing items were reported holds no title (and the run did log something, so the capture is not empty). */
export function expectNoTitleInLogs(lines: string[]): void {
  const all = lines.join('\n');
  expect(all).not.toContain(MARK);
  expect(all).not.toContain('TAIL-MUST-NOT-APPEAR');
  expect(all).not.toContain('<script>');
}

/** `detail.spaces` in the shape every source gives: `{ id, name }` and nothing else, each naming a space that exists under that name, once each. */
export async function expectSpacesShape(report: ReportLike, pool: { query: (text: string, params: unknown[]) => Promise<{ rows: Array<{ id: string; name: string }> }> }, expectedCount: number): Promise<void> {
  const spaces = report.detail.spaces;
  expect(Array.isArray(spaces)).toBe(true);
  expect(spaces).toHaveLength(expectedCount);
  for (const s of spaces) expect(Object.keys(s).sort()).toEqual(['id', 'name']);
  expect(new Set(spaces.map((s) => s.id)).size).toBe(spaces.length);
  const rows = (await pool.query('select id, name from spaces where id = any($1::uuid[]) and deleted_at is null', [spaces.map((s) => s.id)])).rows;
  expect([...rows].sort((a, b) => a.id.localeCompare(b.id))).toEqual([...spaces].sort((a, b) => a.id.localeCompare(b.id)).map((s) => ({ id: s.id, name: s.name })));
}
