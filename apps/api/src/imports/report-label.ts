/**
 * Ticket #1564 - how an import report names an item (a row, card, task, item, page) and what an importer may put in a server log.
 *
 * A report line says WHICH item a person has to go and look at. A source's own id ("row-7", "5f2c...") is not something anybody can find in
 * the source's screen; its title is. So a line names the item by its TITLE and falls back to the id only when the source sent no title.
 *
 * The title is DATA from another system, so it is made safe to show without being rewritten:
 *   - control characters, zero-width characters and bidirectional overrides are removed (a title cannot hide text or flip the line);
 *   - any run of whitespace, line breaks included, becomes one space (a title is one line in a list);
 *   - it is cut at REPORT_TITLE_MAX characters with an ellipsis (a title can be a whole paragraph);
 *   - MARKUP IS NOT TOUCHED. `<b>x</b>` and `[x](javascript:...)` stay exactly those characters: the report is JSON text, the API never
 *     escapes it for any one screen, and never returns it as HTML or markdown. Whoever shows it MUST show it as a plain text node (React's
 *     `{text}`), never through innerHTML or a markdown renderer. docs/architecture/importers.md says so.
 *
 * Titles must not reach the server log either (a log is read by more people than a report, with none of the report's access rule), so an
 * importer logs an error through `errorForLog`, which keeps the error's class and code and where it came from, and drops its message.
 */

/** A title in a report line is cut to this many characters, the ellipsis included. Pinned by test/import-report-label.test.ts. */
export const REPORT_TITLE_MAX = 80;

// C0 and C1 controls (tab and line breaks are whitespace, collapsed below), zero-width and joiner characters, bidirectional marks, embeddings,
// overrides and isolates, the byte-order mark, and the interlinear annotation marks.
// eslint-disable-next-line no-control-regex
const UNSAFE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB]/g;

/** One line of plain text: unsafe characters removed, whitespace collapsed and trimmed. Not cut. */
export function plainLine(value: unknown): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).replace(UNSAFE, '').replace(/\s+/g, ' ').trim();
}

/** Cut at `max` characters (code points, so a surrogate pair is never split), the ellipsis counted in. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}\u2026`;
}

/** A title (or any name) as it reads in a report line: one plain line, cut. Empty when there is nothing to show. */
export function reportTitle(value: unknown): string {
  return cut(plainLine(value), REPORT_TITLE_MAX);
}

/** The item's title, or its id when the source sent no title (or only spaces). The id is cleaned and cut the same way. */
export function titleOrId(title: unknown, id: unknown): string {
  return reportTitle(title) || reportTitle(id);
}

/**
 * The phrase a sentence uses for an item: `row "Quarterly plan"`, or `row with id row-7` when there is no title.
 * "The row \"Quarterly plan\" of \"Tasks\" was not imported" reads the same either way up to the name.
 */
export function itemRef(kind: string, title: unknown, id: unknown): string {
  const t = reportTitle(title);
  return t ? `${kind} "${t}"` : `${kind} with id ${reportTitle(id)}`;
}

/** A whole report line is bounded too, whatever it holds: no source can make one line of a report a page long. */
export const REPORT_LINE_MAX = 400;
export function reportLine(text: string): string {
  return cut(plainLine(text), REPORT_LINE_MAX);
}

/**
 * An error as a server log may carry it: its class, its code if it has one, and its stack frames, NEVER its message (a message can quote a
 * title, or a value a database refused). The report keeps the person-facing message; the log keeps where to look.
 */
export function errorForLog(error: unknown): string {
  if (!(error instanceof Error)) return 'a non-Error value was thrown';
  const code = (error as { code?: unknown }).code;
  const head = `${error.name}${typeof code === 'string' || typeof code === 'number' ? ` (code ${String(code).slice(0, 40)})` : ''} (message withheld: it may quote a title)`;
  const frames = (error.stack ?? '').split('\n').filter((l) => /^\s+at /.test(l)).slice(0, 12);
  return [head, ...frames].join('\n');
}
