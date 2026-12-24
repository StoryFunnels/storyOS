import type { PaletteColor, StateCategory } from '@storyos/schemas';
import { paletteColorForHex } from '../clickup-import/clickup-mapping';
import { isRecord } from './monday-types';
import type { MdCell, MdColumn, MdGroup, MdItem } from './monday-types';

/**
 * Ticket #1506 - THE ONE PLACE that says what monday.com's things become in StoryOS. Everything else in the importer (the preview, the schema
 * build, the value writer, the report) asks `planColumns`; nothing re-decides a type somewhere else. The tables below are DATA: a real recording
 * of monday's answers (test/fixtures/monday/README.md) can change what flows INTO them (a column type nobody listed, a shape of `value`) and
 * the person editing them changes a row, never the importer's flow.
 *
 * THE DECISIONS (each one is a sentence the preview shows the person, so a surprise is never found afterwards):
 *  - A column with a StoryOS equivalent becomes that field, editable.                                                      `how: 'native'`
 *  - formula and mirror columns are COMPUTED in monday. StoryOS's formula language is not monday's, and a translation that silently differs is
 *    worse than none: the shown value comes across ONCE as plain text, the field says so, and the report lists each as "does not recalculate".
 *                                                                                                                        `how: 'static_copy'`
 *  - People (a people column) match an EXISTING member by email; nobody is ever invited. A TEAM in a people column is not a person.  `how: 'collaborator'`
 *  - Connect-boards and dependency columns become REAL relations, made lazily by the links step, never as a plain column.  `how: 'relation'`
 *  - Files are FETCHED and stored, never linked.                                                                           `how: 'attachment'`
 *  - Anything with no honest equivalent is NOT imported and listed by name, in the preview and the report.                `how: 'dropped'`
 *
 * THE TWO TRAPS: a relation is never a column destination (`SCALAR_DESTINATIONS` has no `relation`), and a status or dropdown value is
 * resolved by its label's NAME (monday prints the label's index or id, which means nothing here).
 */
export type FieldHow = 'native' | 'static_copy' | 'collaborator' | 'relation' | 'attachment' | 'dropped';
export type StoryFieldType = 'text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'workflow' | 'url' | 'email' | 'user' | 'attachment';

export interface PlannedOption {
  label: string;
  color: PaletteColor;
  category?: StateCategory;
}

export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for a monday user id, or null. Records the person for the report. */
  member?: (mondayUserId: string) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing from this cell. `null`: the cell is empty, so clear the value. */
  value?: unknown;
  /** A cell that could not be written, in words; counted in the report, never silently dropped. */
  warning?: string;
}

export type ValueConverter = (cell: MdCell | undefined, env: ConvertEnv) => Converted;

export interface RelationInfo {
  columnId: string;
  title: string;
  kind: 'board_relation' | 'dependency';
  /** The boards a connect-boards column points at (monday's `settings_str.boardIds`); a dependency column points at its own board. */
  targets: string[];
}

export interface FieldPlan {
  /** Stable within a table: `group`, `col:<column id>`, `col:<column id>:from`. The run state is keyed by it. */
  key: string;
  label: string;
  /** What it is in monday's words, for the report: `column "Status" (status)`. */
  source: string;
  how: FieldHow;
  type?: StoryFieldType;
  config: Record<string, unknown>;
  options?: PlannedOption[];
  /** Options this item needs that the field may not have yet (a group or label created after the board was read). */
  optionsFor?: (item: MdItem) => PlannedOption[];
  description?: string;
  /** The cell of this field in an item. */
  read: (item: MdItem) => MdCell | undefined;
  convert?: ValueConverter;
  mappedTo: string;
  /** What about THIS field does not come across, when something does not (a dropped field's reason is here too). */
  lost?: string;
  relation?: RelationInfo;
  /** Files only: which column the files are in. */
  fileColumn?: string;
}

// ───── small helpers ─────

const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
const tidy = (n: number) => Number(n.toPrecision(12));
const finiteNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const textOf = (cell: MdCell | undefined): string | null => {
  if (!cell) return null;
  const t = cell.text?.trim();
  return t ? t : null;
};
/** A parsed `value` as an object, or null. */
const obj = (cell: MdCell | undefined): Record<string, unknown> | null => (cell && isRecord(cell.value) ? cell.value : null);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);

/** monday prints a column's emptiness three ways: no value, a null value, or text of "". Any of them means "nothing". */
const isEmptyCell = (cell: MdCell | undefined) => !cell || (cell.value === null && !textOf(cell) && cell.display_value == null && !(cell.linked_item_ids?.length));

// ───── the converters ─────

/** A text cell's value is a JSON string; a long text's is `{ text }`; `text` is monday's own plain rendering, the fallback for both. */
const toText: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const v = cell.value;
  const s = typeof v === 'string' ? v : isRecord(v) && typeof v['text'] === 'string' ? (v['text'] as string) : textOf(cell);
  return { value: s && s.trim() ? s : null };
};
const toNumber = (scale = 1): ValueConverter => (cell) => {
  if (!cell) return { value: undefined };
  if (isEmptyCell(cell)) return { value: null };
  const raw = isRecord(cell.value) ? (cell.value['rating'] ?? cell.value['value']) : cell.value;
  const n = finiteNumber(raw) ?? finiteNumber(textOf(cell)?.replace(/,/g, ''));
  return n === null ? { value: null, warning: 'not a number' } : { value: tidy(n * scale) };
};
const toCheckbox: ValueConverter = (cell) => {
  const v = obj(cell)?.['checked'];
  return { value: v === true || v === 'true' };
};
/** `{ date: "2026-03-01", time: "13:00:00" | null }`; the day only (the time of day is counted in the report). */
const toDate: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const d = str(obj(cell)?.['date']) ?? textOf(cell);
  if (!d) return { value: null };
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(d);
  return m ? { value: m[1] } : { value: null, warning: 'not a date' };
};
const timelineEnd = (end: 'from' | 'to'): ValueConverter => (cell) => {
  if (!cell) return { value: undefined };
  const d = str(obj(cell)?.[end]);
  if (!d) return { value: null };
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(d);
  return m ? { value: m[1] } : { value: null, warning: 'not a date' };
};
const toUrl: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const s = (str(obj(cell)?.['url']) ?? textOf(cell))?.trim();
  if (!s) return { value: null };
  const withScheme = /^https?:\/\//i.test(s) ? s : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s) ? `https://${s}` : s;
  return /^https?:\/\/\S+$/i.test(withScheme) ? { value: withScheme } : { value: null, warning: 'not a web address' };
};
const toEmail: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const s = (str(obj(cell)?.['email']) ?? textOf(cell))?.trim();
  if (!s) return { value: null };
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { value: s } : { value: null, warning: 'not an email address' };
};
const fromValue = (key: string): ValueConverter => (cell) => {
  if (!cell) return { value: undefined };
  const s = str(obj(cell)?.[key]) ?? textOf(cell);
  return { value: s ?? null };
};
const toPlainText: ValueConverter = (cell) => (cell ? { value: textOf(cell) } : { value: undefined });
const toLocation: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  return { value: str(obj(cell)?.['address']) ?? textOf(cell) };
};
const toHour: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const o = obj(cell);
  const h = finiteNumber(o?.['hour']);
  const m = finiteNumber(o?.['minute']);
  return h !== null ? { value: `${String(h).padStart(2, '0')}:${String(m ?? 0).padStart(2, '0')}` } : { value: textOf(cell) };
};
const toWeek: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const w = obj(cell)?.['week'];
  const a = isRecord(w) ? str(w['startDate']) : null;
  const b = isRecord(w) ? str(w['endDate']) : null;
  return { value: a && b ? `${a} to ${b}` : textOf(cell) };
};
const toColor: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const c = obj(cell)?.['color'];
  return { value: (isRecord(c) ? str(c['hex']) : null) ?? textOf(cell) };
};
const toCountry: ValueConverter = (cell) => (cell ? { value: str(obj(cell)?.['countryName']) ?? textOf(cell) } : { value: undefined });

/** A select value is resolved by option NAME to the id StoryOS created. */
const resolveName = (name: string | null, env: ConvertEnv): Converted => {
  if (name === null) return { value: null };
  const id = env.optionIds?.get(name);
  return id ? { value: id } : { value: null, warning: `option "${clip(name, 60)}" is not in the field's options` };
};

/** Status labels: `settings_str.labels` is an object of index to label (older accounts) or a list of `{ id, label }`; both are read. */
export function statusLabels(settings: Record<string, unknown>): Array<{ index: string; label: string }> {
  const raw = settings['labels'];
  const out: Array<{ index: string; label: string }> = [];
  if (isRecord(raw)) {
    for (const [index, label] of Object.entries(raw)) if (typeof label === 'string' && label.trim()) out.push({ index, label });
  } else if (Array.isArray(raw)) {
    for (const l of raw) if (isRecord(l) && str(l['id']) !== null && typeof l['label'] === 'string' && l['label'].trim()) out.push({ index: str(l['id'])!, label: l['label'] });
  }
  return out.sort((a, b) => Number(a.index) - Number(b.index));
}
const statusColors = (settings: Record<string, unknown>): Record<string, unknown> => (isRecord(settings['labels_colors']) ? settings['labels_colors'] : {});
const doneIndexes = (settings: Record<string, unknown>): Set<string> => new Set((Array.isArray(settings['done_colors']) ? settings['done_colors'] : []).map((n) => String(n)));
const colorOfStatus = (settings: Record<string, unknown>, index: string): PaletteColor => {
  const c = statusColors(settings)[index];
  return paletteColorForHex(isRecord(c) ? c['color'] : undefined);
};

const statusOptions = (settings: Record<string, unknown>, workflow: boolean): PlannedOption[] => {
  const done = doneIndexes(settings);
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const { index, label } of statusLabels(settings)) {
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label: clip(label, 100), color: colorOfStatus(settings, index), ...(workflow ? { category: (done.has(index) ? 'completed' : 'started') as StateCategory } : {}) });
  }
  return out;
};

const statusConverter = (settings: Record<string, unknown>): ValueConverter => (cell, env) => {
  if (!cell) return { value: undefined };
  const idx = obj(cell)?.['index'];
  const byIndex = idx !== undefined && idx !== null ? statusLabels(settings).find((l) => l.index === String(idx))?.label : undefined;
  const name = byIndex ?? textOf(cell);
  return resolveName(name, env);
};

/** Dropdown labels: `settings_str.labels` is a list of `{ id, name }`; the value is `{ ids: [..] }` and `text` the names joined by ", ". */
export function dropdownLabels(settings: Record<string, unknown>): Array<{ id: string; name: string }> {
  const raw = settings['labels'];
  const out: Array<{ id: string; name: string }> = [];
  if (Array.isArray(raw)) for (const l of raw) if (isRecord(l) && str(l['id']) !== null && typeof l['name'] === 'string' && l['name'].trim()) out.push({ id: str(l['id'])!, name: l['name'] });
  if (isRecord(raw)) for (const [id, name] of Object.entries(raw)) if (typeof name === 'string' && name.trim()) out.push({ id, name });
  return out;
}
const dropdownConverter = (settings: Record<string, unknown>, multi: boolean): ValueConverter => (cell, env) => {
  if (!cell) return { value: undefined };
  const labels = dropdownLabels(settings);
  const ids = obj(cell)?.['ids'];
  let names: string[] = [];
  if (Array.isArray(ids)) names = ids.flatMap((i) => labels.find((l) => l.id === String(i))?.name ?? []);
  else if (textOf(cell)) names = textOf(cell)!.split(/\s*,\s*/).filter(Boolean);
  if (!multi) return resolveName(names[0] ?? null, env);
  const out: string[] = [];
  const missing: string[] = [];
  for (const n of names) {
    const id = env.optionIds?.get(n);
    if (id) out.push(id);
    else missing.push(n);
  }
  return { value: [...new Set(out)], ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};
const tagsConverter: ValueConverter = (cell, env) => {
  if (!cell) return { value: undefined };
  const names = (textOf(cell) ?? '').split(/\s*,\s*/).filter(Boolean);
  const out: string[] = [];
  const missing: string[] = [];
  for (const n of names) {
    const id = env.optionIds?.get(n);
    if (id) out.push(id);
    else missing.push(n);
  }
  return { value: [...new Set(out)], ...(missing.length ? { warning: `tag(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};

/** `{ personsAndTeams: [{ id, kind: "person" | "team" }] }`; the people are resolved by the run (it has read their emails). Teams are counted. */
export function peopleIn(cell: MdCell | undefined): { persons: string[]; teams: number } {
  const o = obj(cell);
  const list = Array.isArray(o?.['personsAndTeams']) ? (o!['personsAndTeams'] as unknown[]) : [];
  const persons: string[] = [];
  let teams = 0;
  for (const p of list) {
    if (!isRecord(p) || str(p['id']) === null) continue;
    if (p['kind'] === 'team') teams++;
    else persons.push(str(p['id'])!);
  }
  return { persons: [...new Set(persons)], teams };
}
const toUsers: ValueConverter = (cell, env) => {
  if (!cell) return { value: undefined };
  const { persons, teams } = peopleIn(cell);
  const matched = persons.flatMap((id) => env.member?.(id) ?? []);
  return { value: [...new Set(matched)], ...(teams > 0 ? { warning: `${teams} team(s) in the cell: a team is not a person, so it was left out` } : {}) };
};

const toStaticText: ValueConverter = (cell) => {
  if (!cell) return { value: undefined };
  const s = cell.display_value ?? textOf(cell);
  return { value: s && s.trim() ? clip(s, 20000) : null };
};

// ───── the group field ─────

export const groupOption = (g: MdGroup): PlannedOption => ({ label: clip(g.title, 100), color: paletteColorForHex(g.color) });

export function groupField(groups: MdGroup[]): FieldPlan {
  return {
    key: 'group', label: 'Group', source: 'board groups', how: 'native', type: 'select', config: {}, options: groups.map(groupOption),
    optionsFor: (item) => (item.group ? [{ label: clip(item.group.title, 100), color: 'gray' as PaletteColor }] : []),
    read: (item) => (item.group ? { id: 'group', type: 'group', text: item.group.title, value: null } : undefined),
    convert: (cell, env) => (cell ? resolveName(cell.text, env) : { value: null }),
    mappedTo: `select field "Group" with the board's ${groups.length} group(s) in monday's order (monday has no equivalent of a group; it is a field here, so an item is in one group at a time as before)`,
    lost: 'A group\'s collapsed state and its order on the board are not carried over; the options are in monday\'s order.',
  };
}

// ───── the columns ─────

const cellRead = (id: string) => (item: MdItem): MdCell | undefined => item.cells.find((c) => c.id === id);
const sourceOf = (c: MdColumn) => `column "${clip(c.title, 60)}" (${c.type})`;

const dropped = (c: MdColumn, why: string): FieldPlan => ({ key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'dropped', config: {}, read: cellRead(c.id), mappedTo: 'not imported', lost: why });

const native = (c: MdColumn, type: StoryFieldType, config: Record<string, unknown>, convert: ValueConverter, mappedTo: string, extra: Partial<FieldPlan> = {}): FieldPlan => ({
  key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'native', type, config, read: cellRead(c.id), convert, mappedTo, ...extra,
});

const STATIC_HELP = 'Copied from monday.com as plain text: it does not recalculate here.';
const staticCopy = (c: MdColumn, what: string): FieldPlan => ({
  key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'static_copy', type: 'text', config: {}, description: STATIC_HELP, read: cellRead(c.id), convert: toStaticText,
  mappedTo: `text field "${c.title}" (static copy of ${what})`, lost: `${what} is not recalculated in StoryOS: the value shown in monday.com is copied once as plain text.`,
});

const relation = (c: MdColumn, kind: RelationInfo['kind'], targets: string[]): FieldPlan => ({
  key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'relation', config: {}, read: cellRead(c.id),
  mappedTo: kind === 'dependency' ? 'a relation to other items of the same board (made when the links are written, with a reverse field)' : 'a relation to the items of the connected board (made when the links are written, paired with a reverse field)',
  relation: { columnId: c.id, title: c.title, kind, targets },
});

export interface PlanContext {
  /** The ids of the boards in this import: a relation to any other board cannot be made. */
  importedBoardIds: ReadonlySet<string>;
  /** Subitem boards plan their columns too, but relations and dependencies are not carried there. */
  subitems: boolean;
  /** One workflow field per database: the first status column. */
  workflowTaken?: boolean;
}

const boardIdsOf = (c: MdColumn): string[] => (Array.isArray(c.settings['boardIds']) ? (c.settings['boardIds'] as unknown[]).map(str).filter((s): s is string => s !== null) : []);

/** Column type to what it becomes. A type nobody listed here is DROPPED AND REPORTED, never guessed at. */
type Decide = (c: MdColumn, ctx: PlanContext, state: { workflowTaken: boolean }) => FieldPlan[];
const one = (f: (c: MdColumn, ctx: PlanContext, state: { workflowTaken: boolean }) => FieldPlan): Decide => (c, ctx, st) => [f(c, ctx, st)];

export const COLUMN_TYPES: Record<string, Decide> = {
  text: one((c) => native(c, 'text', {}, toText, `text field "${c.title}"`)),
  long_text: one((c) => native(c, 'text', { multiline: true }, toText, `long text field "${c.title}"`, { lost: 'Formatting inside a long text is not carried over: the plain text comes across.' })),
  numbers: one((c) => native(c, 'number', {}, toNumber(), `number field "${c.title}"`, { lost: 'The unit and the number of decimals shown in monday.com are not carried over.' })),
  rating: one((c) => native(c, 'number', { precision: 0 }, toNumber(), `number field "${c.title}" (the rating)`, { lost: 'The scale of the rating is not carried over; the value is a plain number.' })),
  checkbox: one((c) => native(c, 'checkbox', {}, toCheckbox, `checkbox field "${c.title}"`)),
  date: one((c) => native(c, 'date', { include_time: false }, toDate, `date field "${c.title}"`, { lost: 'A time of day on the date is not carried over: the date only.' })),
  timeline: (c) => [
    native(c, 'date', { include_time: false }, timelineEnd('from'), `date field "${c.title} (start)"`, { key: `col:${c.id}:from`, label: `${c.title} (start)`, lost: 'A timeline is a range; it comes across as two date fields.' }),
    native(c, 'date', { include_time: false }, timelineEnd('to'), `date field "${c.title} (end)"`, { key: `col:${c.id}:to`, label: `${c.title} (end)` }),
  ],
  link: one((c) => native(c, 'url', {}, toUrl, `link field "${c.title}"`, { lost: 'The link\'s display text is not carried over: the address is.' })),
  email: one((c) => native(c, 'email', {}, toEmail, `email field "${c.title}"`)),
  phone: one((c) => native(c, 'text', {}, fromValue('phone'), `text field "${c.title}" (phone numbers are kept as text)`)),
  location: one((c) => native(c, 'text', {}, toLocation, `text field "${c.title}" (the address)`, { lost: 'The map position is not carried over: the address text comes across.' })),
  hour: one((c) => native(c, 'text', {}, toHour, `text field "${c.title}" (HH:MM)`)),
  week: one((c) => native(c, 'text', {}, toWeek, `text field "${c.title}" (the week as two dates)`)),
  world_clock: one((c) => native(c, 'text', {}, fromValue('timezone'), `text field "${c.title}" (the time zone)`)),
  country: one((c) => native(c, 'text', {}, toCountry, `text field "${c.title}" (the country)`)),
  color_picker: one((c) => native(c, 'text', {}, toColor, `text field "${c.title}" (the colour as a hex code)`)),
  item_id: one((c) => native(c, 'text', {}, toPlainText, `text field "${c.title}" (monday.com's item id)`)),
  time_tracking: one((c) => native(c, 'text', {}, toPlainText, `text field "${c.title}" (the total time as monday.com shows it)`, { lost: 'Only the total comes across, not the individual sessions or who tracked them.' })),
  status: (c, _ctx, st) => {
    const workflow = !st.workflowTaken;
    if (workflow) st.workflowTaken = true;
    const opts = statusOptions(c.settings, workflow);
    return [native(c, workflow ? 'workflow' : 'select', {}, statusConverter(c.settings), workflow
      ? `workflow field "${c.title}" with the column's ${opts.length} labels (a label monday marks as "done" is finished; every other label is "in progress": monday has no "not started" meaning, and nothing is guessed from a label's name)`
      : `select field "${c.title}" (${opts.length} labels, resolved by name; colours kept by hue; a database has one workflow field, so this status column is a plain select)`,
    { options: opts, ...(workflow ? { lost: 'A label with no "done" mark comes across as "in progress".' } : {}) })];
  },
  dropdown: one((c) => {
    const multi = !(c.settings['limit_select'] === true && finiteNumber(c.settings['limit']) === 1);
    const seen = new Set<string>();
    const opts: PlannedOption[] = [];
    for (const l of dropdownLabels(c.settings)) if (!seen.has(l.name)) { seen.add(l.name); opts.push({ label: clip(l.name, 100), color: 'gray' }); }
    return native(c, multi ? 'multi_select' : 'select', {}, dropdownConverter(c.settings, multi), `${multi ? 'multi-select' : 'select'} field "${c.title}" (${opts.length} options, resolved by name)`, { options: opts, lost: 'monday.com\'s dropdown options have no colour, so they come across grey.' });
  }),
  tags: one((c) => native(c, 'multi_select', {}, tagsConverter, `multi-select field "${c.title}" (made as the tags are met)`, {
    options: [],
    optionsFor: (item) => (textOf(item.cells.find((x) => x.id === c.id))?.split(/\s*,\s*/).filter(Boolean) ?? []).map((t) => ({ label: clip(t, 100), color: 'gray' as PaletteColor })),
    lost: 'A tag whose name contains a comma is read as two tags.',
  })),
  people: one((c) => ({ key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'collaborator', type: 'user', config: { multi: true }, read: cellRead(c.id), convert: toUsers, mappedTo: `people field "${c.title}" (matched to existing members by email; nobody is invited)`, lost: 'A team in the cell is not carried over (a team is not a person).' })),
  person: one((c) => ({ key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'collaborator', type: 'user', config: { multi: true }, read: cellRead(c.id), convert: toUsers, mappedTo: `people field "${c.title}" (matched to existing members by email; nobody is invited)` })),
  file: one((c) => ({ key: `col:${c.id}`, label: c.title, source: sourceOf(c), how: 'attachment', type: 'attachment', config: {}, read: cellRead(c.id), fileColumn: c.id, mappedTo: `file field "${c.title}" (every file is downloaded and stored in StoryOS; the monday.com addresses are not kept)` })),
  board_relation: (c, ctx) => {
    if (!ctx.subitems) return [dropped(c, 'A connect-boards column on a subitem board is not imported (subitems are linked to their parent item only).')];
    const targets = boardIdsOf(c);
    const inImport = targets.filter((t) => ctx.importedBoardIds.has(t));
    if (targets.length === 0) return [dropped(c, 'monday.com did not say which board this column connects to, so the links cannot be made.')];
    if (inImport.length === 0) return [dropped(c, `It connects to board ${targets.map((t) => clip(t, 20)).join(', ')}, which is not part of this import, so the links cannot be made. Import that board too and run again.`)];
    const f = relation(c, 'board_relation', inImport);
    if (inImport.length < targets.length) f.lost = 'Links to a board that is not part of this import are left out.';
    return [f];
  },
  dependency: (c, ctx) => (ctx.subitems ? [relation(c, 'dependency', [])] : [dropped(c, 'A dependency column on a subitem board is not imported.')]),
  formula: one((c) => staticCopy(c, 'a formula')),
  mirror: one((c) => staticCopy(c, 'a mirror column')),
  // Columns monday computes or fills itself; the record carries the dates, so these are said in the report and not made twice.
  creation_log: one((c) => dropped(c, 'The item\'s created date is set on the StoryOS record (its history starts there); the creator is not carried over.')),
  last_updated: one((c) => dropped(c, 'The item\'s last-updated date is set on the StoryOS record; who changed it last is not carried over.')),
  auto_number: one((c) => dropped(c, 'monday.com does not return an auto number through its API, so it cannot be imported (StoryOS numbers records itself).')),
  progress: one((c) => dropped(c, 'A progress bar is computed from subitem statuses in monday.com. The subitems come across; the bar is not carried over.')),
  button: one((c) => dropped(c, 'A button is an action in monday.com, not data. StoryOS has no equivalent that could run it, so it is not imported.')),
  vote: one((c) => dropped(c, 'Votes are not imported: who voted has no StoryOS equivalent.')),
  doc: one((c) => dropped(c, 'A monday doc (WorkDocs) is a separate product area with its own content; it is not imported.')),
  integration: one((c) => dropped(c, 'A column that only an integration fills has no data of its own to import.')),
  team: one((c) => dropped(c, 'A team is not a person; teams are not imported.')),
};

/** Types that need no plan at all: the record's name, and the column of subitems (handled by the subitems step). */
export const SKIPPED_TYPES = new Set(['name', 'subtasks']);

export interface ColumnPlan {
  fields: FieldPlan[];
  /** The board of subitems this board points at (the `subtasks` column's `boardIds`), or null. */
  subitemBoardId: string | null;
  /** Columns monday marks archived: not imported. */
  archived: string[];
}

/** Every column of a board planned, in monday's order. A `status` column is a workflow field only for the first one. */
export function planColumns(columns: MdColumn[], ctx: PlanContext): ColumnPlan {
  const state = { workflowTaken: ctx.workflowTaken ?? false };
  const fields: FieldPlan[] = [];
  const archived: string[] = [];
  let subitemBoardId: string | null = null;
  for (const c of columns) {
    if (c.type === 'subtasks') {
      subitemBoardId = boardIdsOf(c)[0] ?? null;
      continue;
    }
    if (SKIPPED_TYPES.has(c.type)) continue;
    if (c.archived) { archived.push(c.title); continue; }
    const decide = COLUMN_TYPES[c.type];
    if (decide) fields.push(...decide(c, ctx, state));
    else fields.push(dropped(c, `The column type "${clip(c.type, 40)}" is not supported by the importer yet, so the column is not imported.`));
  }
  return { fields, subitemBoardId, archived };
}

/** Types the importer can write a scalar value into; a relation is NOT in this set (ticket #477: never a plain column destination). */
export const SCALAR_DESTINATIONS = new Set<string>(['text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'workflow', 'url', 'email', 'user']);

/** The title of a record. */
export const titleOf = (item: MdItem): string => clip((item.name ?? '').trim(), 500) || 'Untitled';

/** The time of day on a date cell, which the date field cannot hold (counted in the report). */
export const hasTimeOfDay = (cell: MdCell | undefined): boolean => Boolean(str(obj(cell)?.['time']));

// ───── what is never imported (said in every preview and report) ─────

/** Things in monday.com that StoryOS does not take, by category. Edit a row to change what the preview says; nothing else needs to change. */
export const NOT_IMPORTED: Array<{ what: string; why: string }> = [
  { what: 'Automations and integration recipes', why: 'Their logic does not translate; recreate them as StoryOS automations.' },
  { what: 'Dashboards and widgets', why: 'They hold no item data of their own.' },
  { what: 'monday docs (WorkDocs) and doc columns', why: 'Docs are a separate product area; only boards and their items are imported.' },
  { what: 'Forms', why: 'A form is a way in to a board, not data.' },
  { what: 'Views (Table, Kanban, Gantt, Calendar, ...), filters, sorts and grouping', why: 'Only the data is imported: views are recreated in StoryOS.' },
  { what: 'Workspace folders and board order', why: 'Boards land directly in the space made for their workspace.' },
  { what: 'Board and workspace permissions, guests and sharing', why: 'StoryOS access is set in StoryOS; nobody is invited.' },
  { what: 'Formula and mirror columns\' behaviour, and a dependency column\'s scheduling', why: 'Their values come across once as plain text and dependencies as links; neither recalculates or moves dates.' },
  { what: 'Archived and deleted items, boards and columns', why: 'monday.com does not return them unless asked; the importer does not ask.' },
  { what: 'Subitems below the first level', why: 'Only an item\'s direct subitems are imported.' },
  { what: 'The activity log, item creator, likes, pinned updates and an update\'s formatting', why: 'In StoryOS the person who runs the import is the creator and history starts at the import; an update comes across as plain text with its author and date.' },
  { what: 'Teams, and people who are not members of this workspace', why: 'A person is matched to an existing member by email; nobody is invited.' },
  { what: 'Time tracking sessions, votes, button columns and custom column types', why: 'They have no StoryOS equivalent; only each tracked total comes across.' },
];
