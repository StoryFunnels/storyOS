import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { PaletteColor, StateCategory } from '@storyos/schemas';
import { isRecord } from './clickup-types';
import type { CuFieldDef, CuPerson, CuStatus, CuTask } from './clickup-types';

/**
 * Ticket #1504 - THE ONE PLACE that says what ClickUp's things become in StoryOS. Everything else in the importer (the preview, the schema
 * build, the value writer, the report) asks `planTaskFields`; nothing re-decides a type somewhere else. The tables below are DATA: a real
 * recording of ClickUp's answers (test/fixtures/clickup/README.md) can change what flows INTO them (a status type nobody listed, a custom
 * field type, a shape of value) and the person editing them changes a row, never the importer's flow. The mapping is deliberately not locked.
 *
 * THE DECISIONS (each one is a sentence the preview shows the person, so a surprise is never found afterwards):
 *  - A thing with a StoryOS equivalent becomes that field, editable.                                                      `how: 'native'`
 *  - formula, rollup and progress fields are COMPUTED in ClickUp. StoryOS's formula language is not ClickUp's, and a translation that
 *    silently differs is worse than none: the values come across ONCE as plain data, the field says so, and the report lists each one as
 *    "does not recalculate".                                                                                              `how: 'static_copy'`
 *  - People (assignees, a users field) match an EXISTING member by email; nobody is ever invited.                          `how: 'collaborator'`
 *  - Task relationships become REAL relations, made lazily by the links step (clickup-import.service.ts), never as a plain column. `how: 'relation'`
 *  - Files are FETCHED and stored, never linked.                                                                           `how: 'attachment'`
 *  - Anything with no honest equivalent is NOT imported and listed by name, in the preview and the report.                 `how: 'dropped'`
 *
 * THE TWO TRAPS NAMED IN THE TICKET: a relation is never a column destination (`SCALAR_DESTINATIONS` has no `relation`), and a dropdown or
 * labels value is resolved by option NAME (ClickUp prints a dropdown value as the option's position or id, which means nothing here).
 */

export type FieldHow = 'native' | 'static_copy' | 'collaborator' | 'relation' | 'attachment' | 'dropped';

export type StoryFieldType = 'text' | 'rich_text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'workflow' | 'url' | 'email' | 'user' | 'attachment';

export interface PlannedOption {
  label: string;
  color: PaletteColor;
  category?: StateCategory;
}

/** What a converter needs from the run: the option ids of THIS field (name to id) and the member lookup. */
export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for a ClickUp person, or null. Records the person for the report. */
  member?: (person: CuPerson) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing from this cell. `null`: the cell is empty, so clear the value. */
  value?: unknown;
  /** A cell that could not be written, in words; counted in the report, never silently dropped. */
  warning?: string;
}

export type ValueConverter = (raw: unknown, env: ConvertEnv) => Converted;

export interface FieldPlan {
  /** Stable within a list: `status`, `priority`, `cf:<custom field id>`. The run state is keyed by it. */
  key: string;
  label: string;
  /** What it is in ClickUp's words, for the report: `task property` or `custom field (drop_down)`. */
  source: string;
  how: FieldHow;
  type?: StoryFieldType;
  config: Record<string, unknown>;
  options?: PlannedOption[];
  /** Options this task needs that the field may not have yet (tags, a status the list did not declare): added as they are seen. */
  optionsFor?: (task: CuTask) => PlannedOption[];
  description?: string;
  /** The raw cell for this field in a task. */
  read: (task: CuTask) => unknown;
  convert?: ValueConverter;
  mappedTo: string;
  /** What about THIS field does not come across, when something does not (a dropped field's reason is here too). */
  lost?: string;
  /** For `relation`: the custom relationship field, so the links step can name and find it. */
  relation?: { fieldId: string; name: string; targetListId: string | null };
}

// ───── colours ─────

/** ClickUp prints a colour as a hex string. StoryOS has a named palette: the HUE is kept (grey when there is hardly any colour). */
export function paletteColorForHex(hex: unknown): PaletteColor {
  if (typeof hex !== 'string') return 'gray';
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return 'gray';
  const n = parseInt(m[1]!, 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  if (d < 0.12 || (max > 0 && d / max < 0.15)) return 'gray';
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const bands: Array<[number, PaletteColor]> = [[15, 'red'], [40, 'orange'], [70, 'gold'], [100, 'lime'], [165, 'green'], [190, 'teal'], [210, 'cyan'], [245, 'blue'], [265, 'indigo'], [295, 'purple'], [320, 'magenta'], [345, 'pink']];
  for (const [upTo, color] of bands) if (h < upTo) return color;
  return 'red';
}

// ───── small helpers ─────

const text = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
const finiteNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
const tidy = (n: number) => Number(n.toPrecision(12));
/** ClickUp prints an unset value as null, "", or leaves the key out; all three mean "nothing". */
const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** One value as plain text (a formula's answer can be a number, a string, an object). */
function plainText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(plainText).filter((s) => s !== '').join(', ');
  if (isRecord(v)) {
    for (const key of ['name', 'username', 'email', 'label', 'value', 'text', 'formatted_address']) if (typeof v[key] === 'string') return v[key] as string;
    return JSON.stringify(v);
  }
  return '';
}

/** ClickUp prints a date as Unix milliseconds in a string. */
export function msToDate(v: unknown): Date | null {
  const n = finiteNumber(v);
  if (n === null || n <= 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d;
}

// ───── the converters ─────

const toText: ValueConverter = (raw) => {
  if (isEmpty(raw)) return { value: raw === undefined ? undefined : null };
  const s = text(raw);
  return { value: s === null ? null : s };
};
const toNumber = (scale = 1): ValueConverter => (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const n = finiteNumber(raw);
  return n === null ? { value: null, warning: 'not a number' } : { value: tidy(n * scale) };
};
const toCheckbox: ValueConverter = (raw) => ({ value: raw === true || raw === 'true' });
const toDate: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = msToDate(raw);
  return d ? { value: d.toISOString().slice(0, 10) } : { value: null, warning: 'not a date' };
};
const toDateTime: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = msToDate(raw);
  return d ? { value: d.toISOString() } : { value: null, warning: 'not a date' };
};
const toUrl: ValueConverter = (raw) => {
  const s = text(raw)?.trim();
  if (!s) return { value: raw === undefined ? undefined : null };
  const withScheme = /^https?:\/\//i.test(s) ? s : /^[\w-]+(\.[\w-]+)+(\/\S*)?$/.test(s) ? `https://${s}` : s;
  return /^https?:\/\/\S+$/i.test(withScheme) ? { value: withScheme } : { value: null, warning: 'not a web address' };
};
const toEmail: ValueConverter = (raw) => {
  const s = text(raw)?.trim();
  if (!s) return { value: raw === undefined ? undefined : null };
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { value: s } : { value: null, warning: 'not an email address' };
};

/** A select value is resolved by option NAME to the id StoryOS created. */
const byName = (name: string | null, env: ConvertEnv): { id?: string; name: string | null } => ({ id: name === null ? undefined : env.optionIds?.get(name), name });

const toSelectName: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const { id, name } = byName(text(raw), env);
  return id ? { value: id } : { value: null, warning: `option "${clip(name ?? '?', 60)}" is not in the field's options` };
};
const toMultiNames: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const items = Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw];
  const ids: string[] = [];
  const missing: string[] = [];
  for (const item of items) {
    const name = typeof item === 'string' ? item : isRecord(item) && typeof item['name'] === 'string' ? item['name'] : null;
    const id = name === null ? undefined : env.optionIds?.get(name);
    if (id) ids.push(id);
    else missing.push(name ?? '?');
  }
  return { value: [...new Set(ids)], ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};

const toUsers = (multi: boolean): ValueConverter => (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const people = (Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw]).filter(isRecord) as CuPerson[];
  const matched: string[] = [];
  for (const p of people) {
    const id = env.member?.(p) ?? null;
    if (id) matched.push(id);
  }
  const unique = [...new Set(matched)];
  return { value: multi ? unique : (unique[0] ?? null) };
};

const toStaticText: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  const s = plainText(raw);
  return { value: s === '' ? null : clip(s, 20000) };
};
const toStaticNumber: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (isRecord(raw)) return toNumber()(raw['percent_complete'] ?? raw['current'], env);
  return toNumber()(raw, env);
};

// ───── status ─────

/** ClickUp's status TYPE says what a status means, whatever it is called. Unknown type: "started", and the report says nothing is guessed from the name. */
export const STATUS_TYPE_CATEGORY: Record<string, StateCategory> = { open: 'unstarted', custom: 'started', done: 'completed', closed: 'completed' };
export const statusCategory = (type: string | undefined): StateCategory => STATUS_TYPE_CATEGORY[type ?? ''] ?? 'started';

export const statusOption = (s: { status: string; type?: string; color?: string }): PlannedOption => ({ label: clip(s.status, 100), color: paletteColorForHex(s.color), category: statusCategory(s.type) });

// ───── the built-in task properties ─────

export const PRIORITY_OPTIONS: PlannedOption[] = [
  { label: 'Urgent', color: 'red' }, { label: 'High', color: 'gold' }, { label: 'Normal', color: 'blue' }, { label: 'Low', color: 'gray' },
];
const priorityName = (task: CuTask): string | null => {
  const p = task['priority'];
  const raw = isRecord(p) ? (typeof p['priority'] === 'string' ? p['priority'] : null) : typeof p === 'string' ? p : null;
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase() : null;
};

const hours = (ms: unknown) => finiteNumber(ms);

/** Fields a StoryOS task database gets, in order. `info.statuses` are the list's own, in ClickUp's order. */
export function builtInFields(statuses: CuStatus[]): FieldPlan[] {
  const statusOptions = statuses.map(statusOption);
  return [
    {
      key: 'status', label: 'Status', source: 'task status', how: 'native', type: 'workflow', config: {}, options: statusOptions,
      optionsFor: (t) => (isRecord(t['status']) && typeof t['status']['status'] === 'string' ? [statusOption(t['status'] as { status: string; type?: string; color?: string })] : []),
      read: (t) => (isRecord(t['status']) ? t['status']['status'] : undefined),
      convert: toSelectName,
      mappedTo: `workflow field "Status" with the list's own ${statusOptions.length} statuses in ClickUp's order (open = not started, custom = in progress, done and closed = finished: ClickUp's status TYPE decides, never the name)`,
    },
    {
      key: 'priority', label: 'Priority', source: 'task priority', how: 'native', type: 'select', config: {}, options: PRIORITY_OPTIONS,
      read: (t) => priorityName(t) ?? (t['priority'] === undefined ? undefined : null), convert: toSelectName,
      mappedTo: 'select field "Priority" (Urgent, High, Normal, Low)',
    },
    {
      key: 'assignees', label: 'Assignees', source: 'task assignees', how: 'collaborator', type: 'user', config: { multi: true },
      read: (t) => t['assignees'], convert: toUsers(true),
      mappedTo: 'people field "Assignees" (matched to existing members by email; nobody is invited)',
    },
    {
      key: 'tags', label: 'Tags', source: 'task tags', how: 'native', type: 'multi_select', config: {}, options: [],
      optionsFor: (t) => (Array.isArray(t['tags']) ? t['tags'] : []).filter(isRecord).flatMap((g) => (typeof g['name'] === 'string' && g['name'].trim() ? [{ label: clip(g['name'], 100), color: paletteColorForHex(g['tag_bg']) }] : [])),
      read: (t) => (Array.isArray(t['tags']) ? t['tags'] : t['tags'] === undefined ? undefined : []), convert: toMultiNames,
      mappedTo: 'multi-select field "Tags" (made as the tags are met; colours kept by hue)',
    },
    {
      key: 'start_date', label: 'Start date', source: 'task start date', how: 'native', type: 'date', config: { include_time: false },
      read: (t) => t['start_date'], convert: toDate,
      mappedTo: 'date field "Start date"', lost: 'A start date with a time of day comes across as the day only (ClickUp\'s timezone for it is not read).',
    },
    {
      key: 'due_date', label: 'Due date', source: 'task due date', how: 'native', type: 'date', config: { include_time: false },
      read: (t) => t['due_date'], convert: toDate,
      mappedTo: 'date field "Due date"', lost: 'A due date with a time of day comes across as the day only (ClickUp\'s timezone for it is not read).',
    },
    {
      key: 'date_closed', label: 'Date closed', source: 'task date closed', how: 'native', type: 'date', config: { include_time: true },
      read: (t) => t['date_closed'], convert: toDateTime, mappedTo: 'date field "Date closed" (with time, UTC)',
    },
    {
      key: 'time_estimate', label: 'Time estimate (hours)', source: 'task time estimate', how: 'native', type: 'number', config: { precision: 2 },
      read: (t) => t['time_estimate'], convert: (raw, env) => (isEmpty(raw) ? { value: raw === undefined ? undefined : null } : toNumber(1 / 3_600_000)(hours(raw), env)),
      mappedTo: 'number field "Time estimate (hours)"',
    },
    {
      key: 'time_spent', label: 'Time tracked (hours)', source: 'task time tracked', how: 'native', type: 'number', config: { precision: 2 },
      read: (t) => t['time_spent'], convert: (raw, env) => (isEmpty(raw) ? { value: raw === undefined ? undefined : null } : toNumber(1 / 3_600_000)(hours(raw), env)),
      mappedTo: 'number field "Time tracked (hours)"', lost: 'Only the total comes across, not the individual time entries.',
    },
    {
      key: 'points', label: 'Points', source: 'task sprint points', how: 'native', type: 'number', config: {}, read: (t) => t['points'], convert: toNumber(), mappedTo: 'number field "Points"',
    },
    {
      key: 'url', label: 'ClickUp link', source: 'task link', how: 'native', type: 'url', config: {}, read: (t) => t['url'], convert: toUrl, mappedTo: 'link field "ClickUp link"',
    },
    {
      key: 'attachments', label: 'Attachments', source: 'task attachments', how: 'attachment', type: 'attachment', config: {}, read: (t) => t['attachments'],
      mappedTo: 'file field "Attachments" (every file is downloaded and stored in StoryOS; the ClickUp links are not kept)',
    },
  ];
}

// ───── custom fields ─────

const optionsOf = (d: CuFieldDef): Array<{ id: string; name: string; color: unknown; orderindex: number | null }> => {
  const raw = d.type_config['options'];
  if (!Array.isArray(raw)) return [];
  return raw.filter(isRecord).flatMap((o, i) => {
    const name = typeof o['name'] === 'string' ? o['name'] : typeof o['label'] === 'string' ? o['label'] : null;
    return name && name.trim() !== '' ? [{ id: String(o['id'] ?? name), name, color: o['color'], orderindex: finiteNumber(o['orderindex']) ?? i }] : [];
  });
};
const plannedOptionsOf = (d: CuFieldDef): PlannedOption[] => {
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const o of optionsOf(d)) {
    if (seen.has(o.name)) continue;
    seen.add(o.name);
    out.push({ label: clip(o.name, 100), color: paletteColorForHex(o.color) });
  }
  return out;
};
const precisionOf = (d: CuFieldDef, max = 10): number | undefined => {
  const p = finiteNumber(d.type_config['precision']);
  return p !== null && Number.isInteger(p) && p >= 0 ? Math.min(p, max) : undefined;
};

/** A dropdown value is the option's POSITION (orderindex) or its id; either way it is turned into the option's NAME, then the name into StoryOS's id. */
const dropdownConverter = (d: CuFieldDef): ValueConverter => (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const opts = optionsOf(d);
  const asIndex = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : null;
  const found = (asIndex !== null ? opts.find((o) => o.orderindex === asIndex) : undefined) ?? opts.find((o) => o.id === String(raw));
  if (!found) return { value: null, warning: 'a value that is not one of the dropdown\'s options' };
  return toSelectName(found.name, env);
};
const labelsConverter = (d: CuFieldDef): ValueConverter => (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const opts = optionsOf(d);
  const names = (Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw]).flatMap((v) => {
    const found = opts.find((o) => o.id === String(v));
    return found ? [found.name] : [];
  });
  const out = toMultiNames(names, env);
  const lost = (Array.isArray(raw) ? raw.length : 0) - names.length;
  return { ...out, ...(lost > 0 ? { warning: `${lost} label(s) that are not among the field's labels` } : {}) };
};

const cfRead = (id: string) => (t: CuTask): unknown => {
  const list = t['custom_fields'];
  if (!Array.isArray(list)) return undefined;
  const f = list.filter(isRecord).find((c) => c['id'] === id);
  return f ? f['value'] : undefined;
};

const STATIC_HELP = 'Copied from ClickUp as plain values: it does not recalculate here.';

const dropped = (d: CuFieldDef, why: string): FieldPlan => ({ key: `cf:${d.id}`, label: d.name, source: `custom field (${d.type})`, how: 'dropped', config: {}, read: cfRead(d.id), mappedTo: 'not imported', lost: why });

const native = (d: CuFieldDef, type: StoryFieldType, config: Record<string, unknown>, convert: ValueConverter, mappedTo: string, extra: Partial<FieldPlan> = {}): FieldPlan => ({
  key: `cf:${d.id}`, label: d.name, source: `custom field (${d.type})`, how: 'native', type, config, read: cfRead(d.id), convert, mappedTo, ...extra,
});

const staticCopy = (d: CuFieldDef, what: string, type: 'text' | 'number'): FieldPlan => ({
  key: `cf:${d.id}`, label: d.name, source: `custom field (${d.type})`, how: 'static_copy', type, config: type === 'number' ? { precision: 2 } : {},
  description: STATIC_HELP, read: cfRead(d.id), convert: type === 'number' ? toStaticNumber : toStaticText,
  mappedTo: `${type} field "${d.name}" (static copy, ${what})`, lost: `${what} is not recalculated in StoryOS: its values are copied once as plain data.`,
});

/** ClickUp custom field type to what it becomes. A type nobody listed here is DROPPED AND REPORTED, never guessed at. */
export const CUSTOM_FIELD_TYPES: Record<string, (d: CuFieldDef, importedListIds: ReadonlySet<string>) => FieldPlan> = {
  short_text: (d) => native(d, 'text', {}, toText, `text field "${d.name}"`),
  text: (d) => native(d, 'text', { multiline: true }, toText, `long text field "${d.name}"`),
  number: (d) => native(d, 'number', { ...(precisionOf(d) !== undefined ? { precision: precisionOf(d) } : {}) }, toNumber(), `number field "${d.name}"`),
  currency: (d) => {
    const code = typeof d.type_config['currency_type'] === 'string' && /^[A-Z]{3}$/.test(d.type_config['currency_type'] as string) ? (d.type_config['currency_type'] as string) : null;
    return native(d, 'number', { ...(code ? { format: 'currency', currency_code: code } : {}), ...(precisionOf(d, 7) !== undefined ? { precision: precisionOf(d, 7) } : {}) }, toNumber(), code ? `number field "${d.name}" shown as ${code}` : `number field "${d.name}"`,
      code ? {} : { lost: 'The currency has no currency code in ClickUp\'s answer, so the amounts come across as plain numbers.' });
  },
  drop_down: (d) => native(d, 'select', {}, dropdownConverter(d), `select field "${d.name}" (${plannedOptionsOf(d).length} options, resolved by name; colours kept by hue)`, { options: plannedOptionsOf(d) }),
  labels: (d) => native(d, 'multi_select', {}, labelsConverter(d), `multi-select field "${d.name}" (${plannedOptionsOf(d).length} labels, resolved by name; colours kept by hue)`, { options: plannedOptionsOf(d) }),
  date: (d) => native(d, 'date', { include_time: false }, toDate, `date field "${d.name}"`, { lost: 'A time of day on the date is not carried over: the date only.' }),
  checkbox: (d) => native(d, 'checkbox', {}, toCheckbox, `checkbox field "${d.name}"`),
  url: (d) => native(d, 'url', {}, toUrl, `link field "${d.name}"`),
  email: (d) => native(d, 'email', {}, toEmail, `email field "${d.name}"`),
  phone: (d) => native(d, 'text', {}, toText, `text field "${d.name}" (phone numbers are kept as text)`),
  rating: (d) => native(d, 'number', { precision: 0 }, toNumber(), `number field "${d.name}" (the rating)`, { lost: 'The emoji and the scale of the rating are not carried over; the value is a plain number.' }),
  emoji: (d) => native(d, 'number', { precision: 0 }, toNumber(), `number field "${d.name}" (the rating)`, { lost: 'The emoji and the scale of the rating are not carried over; the value is a plain number.' }),
  users: (d) => ({ key: `cf:${d.id}`, label: d.name, source: 'custom field (users)', how: 'collaborator', type: 'user', config: { multi: true }, read: cfRead(d.id), convert: toUsers(true), mappedTo: `people field "${d.name}" (matched to existing members by email; nobody is invited)` }),
  location: (d) => native(d, 'text', {}, (raw) => (raw === undefined ? { value: undefined } : { value: plainText(isRecord(raw) ? raw['formatted_address'] ?? raw : raw) || null }), `text field "${d.name}" (the address)`, { lost: 'The map position of the location is not carried over: the address text comes across.' }),
  files: (d) => ({ key: `cf:${d.id}`, label: d.name, source: 'custom field (files)', how: 'attachment', type: 'attachment', config: {}, read: cfRead(d.id), mappedTo: `file field "${d.name}" (every file is downloaded and stored in StoryOS)` }),
  attachment: (d) => ({ key: `cf:${d.id}`, label: d.name, source: 'custom field (attachment)', how: 'attachment', type: 'attachment', config: {}, read: cfRead(d.id), mappedTo: `file field "${d.name}" (every file is downloaded and stored in StoryOS)` }),
  tasks: (d) => relationField(d, null),
  list_relationship: (d, importedListIds) => {
    const target = d.type_config['subcategory_id'];
    const targetListId = typeof target === 'string' || typeof target === 'number' ? String(target) : null;
    if (targetListId && !importedListIds.has(targetListId)) return dropped(d, `It links to tasks of list ${clip(targetListId, 20)}, which is not part of this import, so the links cannot be made. Import that list too and run again.`);
    return relationField(d, targetListId);
  },
  // Computed in ClickUp: copied once as plain values (see the header).
  formula: (d) => staticCopy(d, 'a formula', 'text'),
  rollup: (d) => staticCopy(d, 'a rollup', 'text'),
  manual_progress: (d) => staticCopy(d, 'a progress field', 'number'),
  automatic_progress: (d) => staticCopy(d, 'an automatic progress field', 'number'),
  button: (d) => dropped(d, 'A button is an action in ClickUp, not data. StoryOS has no equivalent that could run it, so it is not imported.'),
  voting: (d) => dropped(d, 'Votes are not imported: who voted for what has no StoryOS equivalent.'),
  custom_type: (d) => dropped(d, 'A custom task type field is not imported: StoryOS has no task types.'),
};

function relationField(d: CuFieldDef, targetListId: string | null): FieldPlan {
  return {
    key: `cf:${d.id}`, label: d.name, source: `custom field (${d.type})`, how: 'relation', config: {}, read: cfRead(d.id),
    mappedTo: `a relation (made when the links are written, paired with a reverse field on the other list)`,
    relation: { fieldId: d.id, name: d.name, targetListId },
  };
}

/** Every custom field of a list planned, in ClickUp's order. */
export function planCustomFields(defs: CuFieldDef[], importedListIds: ReadonlySet<string>): FieldPlan[] {
  return defs.map((d) => {
    const decide = CUSTOM_FIELD_TYPES[d.type];
    return decide ? decide(d, importedListIds) : dropped(d, `The field type "${clip(d.type, 40)}" is not supported by the importer yet, so the field is not imported.`);
  });
}

/** Types the importer can write a scalar value into; a relation is NOT in this set (ticket #477: never a plain column destination). */
export const SCALAR_DESTINATIONS = new Set<string>(['text', 'rich_text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'workflow', 'url', 'email', 'user']);

// ───── task text ─────

/** The record's description as blocks: ClickUp's markdown description, then each checklist as a heading and checkbox items. */
export function descriptionBlocks(task: CuTask): ReturnType<typeof markdownToBlocks> {
  const parts: string[] = [];
  const md = typeof task['markdown_description'] === 'string' ? task['markdown_description'] : typeof task['description'] === 'string' ? task['description'] : typeof task['text_content'] === 'string' ? task['text_content'] : '';
  if (md.trim()) parts.push(md.trim());
  for (const c of (Array.isArray(task['checklists']) ? task['checklists'] : []).filter(isRecord)) {
    const items = (Array.isArray(c['items']) ? c['items'] : []).filter(isRecord);
    if (items.length === 0) continue;
    const lines: string[] = [`### ${typeof c['name'] === 'string' && c['name'].trim() ? c['name'].trim() : 'Checklist'}`];
    const walk = (list: Record<string, unknown>[], depth: number) => {
      for (const it of list) {
        lines.push(`${'  '.repeat(depth)}- [${it['resolved'] === true ? 'x' : ' '}] ${typeof it['name'] === 'string' ? it['name'] : ''}`);
        const kids = (Array.isArray(it['children']) ? it['children'] : []).filter(isRecord);
        if (kids.length) walk(kids, depth + 1);
      }
    };
    walk(items, 0);
    parts.push(lines.join('\n'));
  }
  return markdownToBlocks(parts.join('\n\n'));
}

/** The title of a record. */
export const titleOf = (task: CuTask): string => clip((task.name ?? '').trim(), 500) || 'Untitled';

// ───── what is never imported (said in every preview and report) ─────

/** Things in ClickUp that StoryOS does not take, by category. Edit a row to change what the preview says; nothing else needs to change. */
export const NOT_IMPORTED: Array<{ what: string; why: string }> = [
  { what: 'ClickUp Docs', why: 'Docs are a separate product area with their own API; only tasks and lists are imported.' },
  { what: 'Whiteboards and Mind maps', why: 'They have no StoryOS equivalent and no task data.' },
  { what: 'Views (List, Board, Calendar, Gantt, Table), filters, sorts and grouping', why: 'Only the data is imported: views are recreated in StoryOS.' },
  { what: 'Automations', why: 'Their logic does not translate; recreate them as StoryOS automations.' },
  { what: 'Goals and Targets', why: 'They are outside the space > folder > list hierarchy.' },
  { what: 'Dashboards, Chat and Forms', why: 'They hold no task data.' },
  { what: 'Time tracking entries', why: 'Only each task\'s total time tracked comes across, not who tracked it or when.' },
  { what: 'Watchers, task creator, and the activity history', why: 'In StoryOS the person who runs the import is the creator, and history starts at the import.' },
  { what: 'Archived tasks and archived lists', why: 'ClickUp does not return them unless asked; the importer does not ask.' },
  { what: 'Task types (milestones and custom types), custom task ids, task templates, and sharing and permissions', why: 'StoryOS has no equivalent; access is set in StoryOS.' },
  { what: 'Comment reactions, attachments on comments, and threaded replies', why: 'Only the text, author and date of a comment come across.' },
];
