/**
 * Ticket #1349 — the editor half of the `attach_pdf` automation action (the API half is #877).
 *
 * The contract is the one on #877 ("Action schema for Iris"), mirrored by `actionSchema` in packages/schemas. Everything here is
 * the part of the editor that is a RULE rather than a layout, so it can be tested without rendering:
 *  - what a fresh action looks like, and what is still missing before it can run;
 *  - the one hazard worth a warning before the rule is saved (a rule on ANY field change that adds a file re-fires on its own file);
 *  - the words. The refusal sentences a run records ("No PDF was made: …") are NOT here, on purpose: the API writes them and
 *    the screens render them as they arrive. They name the person and the KIND of record and never a title, because people who can
 *    read a run row may not be allowed to read the record, so rebuilding one client-side from the record is how a title leaks back in.
 */

export type AttachPdfSource = { kind: 'record' } | { kind: 'linked_record'; relation_field_id: string };
export type AttachPdfIfExists = 'skip' | 'replace' | 'add';

export interface AttachPdfAction {
  type: 'attach_pdf';
  source: AttachPdfSource;
  target_field_id: string;
  filename_template?: string;
  if_exists?: AttachPdfIfExists;
  condition?: { field: string; op: string; value?: unknown };
  [extra: string]: unknown;
}

export const FILENAME_TEMPLATE_MAX = 200;

/** The default name the API uses when the template is left empty, shown as the placeholder so nobody has to guess it. */
export const DEFAULT_FILENAME_TEMPLATE = '{title} · {date}';

export const IF_EXISTS_OPTIONS: ReadonlyArray<{ value: AttachPdfIfExists; label: string; title: string }> = [
  { value: 'skip', label: 'Skip it', title: 'Make nothing if a file with that name is already there, so a re-run does not add a second copy' },
  { value: 'replace', label: 'Replace it', title: 'Swap the old file for the new one; the old one is only removed after the new one is saved' },
  { value: 'add', label: 'Add another', title: 'Keep both files' },
];

export function defaultAttachPdf(): AttachPdfAction {
  return { type: 'attach_pdf', source: { kind: 'record' }, target_field_id: '', if_exists: 'skip' };
}

/** What is still missing, in the order a person would fix it. Empty means the action can be saved as it stands. */
export function attachPdfMissing(action: AttachPdfAction): string[] {
  const out: string[] = [];
  if (action.source.kind === 'linked_record' && !action.source.relation_field_id) out.push('Choose which relation holds the record to make the PDF of.');
  if (!action.target_field_id) out.push('Choose the Files field to attach the PDF to.');
  return out;
}

/**
 * The loop hazard from the #877 design: attaching is itself a record update. A rule that fires on ANY field change and keeps
 * every file (`add`) re-fires on its own file. The API bounds it with its depth guard, so this is a warning, not a block.
 * `anyField` is only true for a "record updated" trigger with no field chosen.
 */
export function attachPdfLoopWarning(opts: { anyField: boolean; ifExists: AttachPdfIfExists | undefined }): string | null {
  if (!opts.anyField || opts.ifExists !== 'add') return null;
  return 'This rule runs on any field change, and attaching a file is a change. With "Add another" it will start itself again for every file it adds. Pick one field to watch, or choose "Skip it" or "Replace it".';
}

export function usesAttachPdf(actions: ReadonlyArray<{ type: string }>): boolean {
  return actions.some((a) => a.type === 'attach_pdf');
}

/** Words for the access rule, which is the part people get wrong: the PDF is made with the access of whoever CREATED the rule. */
export const ATTACH_PDF_ACCESS_COPY =
  'The PDF is made with the access of the person who created this rule, not whoever turned it on. If they cannot read the record, or cannot edit the Files field, no PDF is made.';
