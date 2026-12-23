import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { PaletteColor } from '@storyos/schemas';
import { PALETTE } from '@storyos/schemas';
import { isRecord } from './airtable-types';
import type { AtCollaborator, AtField } from './airtable-types';

/**
 * Ticket #548 - THE ONE TABLE that says what each Airtable field type becomes in StoryOS. Everything else in the importer (the dry run, the
 * schema build, the value writer, the report) asks `planField`; nothing re-decides a type somewhere else. A real recording of Airtable's
 * answers (test/fixtures/airtable/README.md) can only change what flows INTO this table, never the table's decisions.
 *
 * THE DECISIONS (each one is a sentence the dry run shows the person, so a surprise is never found afterwards):
 *  - A field that has a StoryOS equivalent becomes that field, editable.                                    `how: 'native'`
 *  - formula / lookup / rollup / count (and auto number, created time, last modified time) are COMPUTED in Airtable. StoryOS's own formula
 *    language is not Airtable's, and a translation that silently differs is worse than none. So the values come across ONCE as plain data,
 *    the field says so in its help text, and the report lists every such field as "does not recalculate".                `how: 'static_copy'`
 *  - Linked records become a REAL relation (both directions collapsed into one pair, by the table plan, not here).      `how: 'relation'`
 *  - Attachments are FETCHED and stored, never linked (the links expire after two hours).                                 `how: 'attachment'`
 *  - Collaborators match an existing member by email; nobody is ever invited.                                            `how: 'collaborator'`
 *  - A type with no honest equivalent (button, an unknown or future type, created-by / last-modified-by) is NOT imported, and is listed
 *    by name in the dry run and the report.                                                                              `how: 'dropped'`
 *
 * THE TWO TRAPS NAMED IN THE TICKET: a relation is never a column destination (it is created only by `relation`, never as a scalar), and
 * select options are created with StoryOS's own ids with values resolved by NAME (never by the Airtable option id, which means nothing here).
 */

export type FieldHow = 'native' | 'static_copy' | 'relation' | 'attachment' | 'collaborator' | 'dropped';

/** What a converter needs from the run: the option ids created for THIS field (name to id) and the member lookup. */
export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for an Airtable collaborator, or null. Records the person for the report. */
  member?: (person: AtCollaborator) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing from this cell (nothing to say). `null`: the cell is empty, so clear the value. */
  value?: unknown;
  /** A cell that could not be written, in words; counted in the report, never silently dropped. */
  warning?: string;
}

export type ValueConverter = (raw: unknown, env: ConvertEnv) => Converted;

export interface PlannedOption {
  label: string;
  color: PaletteColor;
}

export interface FieldPlan {
  airtable: AtField;
  how: FieldHow;
  /** The StoryOS field type, for native / static_copy / collaborator / attachment. */
  type?: 'text' | 'rich_text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'url' | 'email' | 'user' | 'attachment';
  config: Record<string, unknown>;
  options?: PlannedOption[];
  /** Help text written on the new field (<= 200 chars): says where the values came from when that matters. */
  description?: string;
  convert?: ValueConverter;
  /** The words of the dry run's mapping line, right-hand side. */
  mappedTo: string;
  /** What about THIS field does not come across, when something does not (a dropped field's reason is here too). */
  lost?: string;
}

// ───── colours ─────

/**
 * Airtable names a select colour as a hue plus a shade (`blueLight2`, `tealBright`, `grayDark1`). StoryOS has one shade per hue, so the
 * HUE is kept and the shade is not; yellow becomes gold, the nearest palette hue. A choice with no colour is gray, as in Airtable.
 */
const HUE_TO_PALETTE: Record<string, PaletteColor> = {
  blue: 'blue', cyan: 'cyan', teal: 'teal', green: 'green', yellow: 'gold', orange: 'orange', red: 'red', pink: 'pink', purple: 'purple', gray: 'gray',
};

export function paletteColorFor(airtableColor: unknown): PaletteColor {
  if (typeof airtableColor !== 'string') return 'gray';
  const hue = /^[a-z]+/.exec(airtableColor)?.[0] ?? '';
  const mapped = HUE_TO_PALETTE[hue];
  return mapped && (PALETTE as readonly string[]).includes(mapped) ? mapped : 'gray';
}

// ───── small helpers ─────

const text = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
const finiteNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);

/** An Airtable error value (`{ "error": "#ERROR!" }`, `{ "specialValue": "NaN" }`) is not data. */
const isErrorValue = (v: unknown): boolean => isRecord(v) && ('error' in v || 'specialValue' in v);

/** One value of a computed cell, as plain text (a lookup's array elements are printed one by one). */
function plainText(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) return v.map(plainText).filter((s) => s !== '').join(', ');
  if (isRecord(v)) {
    if (isErrorValue(v)) return '';
    for (const key of ['name', 'filename', 'email', 'label', 'value', 'text']) if (typeof v[key] === 'string') return v[key] as string;
    return JSON.stringify(v);
  }
  return '';
}

/** Round away binary noise (0.07 * 100 = 7.000000000000001) without touching a real decimal. */
const tidy = (n: number) => Number(n.toPrecision(12));

// ───── the converters ─────

const toText: ValueConverter = (raw) => {
  const s = text(raw);
  return s === null ? { value: raw === undefined ? undefined : null } : { value: s };
};
const toRichText: ValueConverter = (raw) => {
  const s = text(raw);
  if (s === null) return { value: raw === undefined ? undefined : null };
  return { value: s.trim() === '' ? null : markdownToBlocks(s) };
};
const toNumber = (scale = 1): ValueConverter => (raw) => {
  if (raw === undefined) return { value: undefined };
  const n = finiteNumber(raw);
  return n === null ? { value: null, warning: 'not a number' } : { value: tidy(n * scale) };
};
const toCheckbox: ValueConverter = (raw) => ({ value: raw === true }); // Airtable leaves an unchecked box out of the record
const toDate = (withTime: boolean): ValueConverter => (raw) => {
  if (raw === undefined) return { value: undefined };
  const s = text(raw);
  if (s === null || Number.isNaN(Date.parse(s))) return { value: null, warning: 'not a date' };
  return { value: withTime ? new Date(s).toISOString() : s.slice(0, 10) };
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

/** A select value is an option NAME in the record API (the Airtable option id means nothing here): resolved to the id StoryOS created. */
const toSelect: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const name = typeof raw === 'string' ? raw : isRecord(raw) && typeof raw['name'] === 'string' ? raw['name'] : null;
  if (name === null) return { value: null, warning: 'not an option' };
  const id = env.optionIds?.get(name);
  return id ? { value: id } : { value: null, warning: `option "${clip(name, 60)}" is not in the field's options` };
};
const toMultiSelect: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (!Array.isArray(raw)) return { value: null, warning: 'not a list of options' };
  const ids: string[] = [];
  const missing: string[] = [];
  for (const item of raw) {
    const name = typeof item === 'string' ? item : isRecord(item) && typeof item['name'] === 'string' ? item['name'] : null;
    const id = name === null ? undefined : env.optionIds?.get(name);
    if (id) ids.push(id);
    else missing.push(name ?? '?');
  }
  return { value: ids, ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};

const asCollaborators = (raw: unknown): AtCollaborator[] => (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter(isRecord) as AtCollaborator[];
const toUser = (multi: boolean): ValueConverter => (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const matched: string[] = [];
  for (const person of asCollaborators(raw)) {
    const id = env.member?.(person) ?? null;
    if (id) matched.push(id);
  }
  const unique = [...new Set(matched)];
  return { value: multi ? unique : (unique[0] ?? null) };
};

/** A computed cell copied once as text: a lookup's list is printed with commas, an Airtable error value is nothing. */
const toStaticText: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isErrorValue(raw)) return { value: null, warning: 'the cell held an error in Airtable' };
  const s = plainText(raw);
  return { value: s === '' ? null : clip(s, 20000) };
};
const toStaticNumber: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (isErrorValue(raw)) return { value: null, warning: 'the cell held an error in Airtable' };
  return toNumber()(Array.isArray(raw) && raw.length === 1 ? raw[0] : raw, env);
};
const toStaticCheckbox: ValueConverter = (raw) => ({ value: raw === true || (Array.isArray(raw) && raw[0] === true) });
const toStaticDate = (withTime: boolean): ValueConverter => (raw, env) => (Array.isArray(raw) ? toDate(withTime)(raw[0], env) : toDate(withTime)(raw, env));

/** The title of a record: the primary field's value whatever its type, as plain text. */
export function titleOf(raw: unknown): string {
  return clip(plainText(raw).trim(), 500);
}

// ───── the table ─────

const CURRENCY_CODES: Record<string, string> = { $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY', '₹': 'INR', CHF: 'CHF', 'C$': 'CAD', 'A$': 'AUD', zł: 'PLN', kr: 'SEK', '₴': 'UAH' };

const precisionOf = (f: AtField, max = 10): number | undefined => {
  const p = f.options?.['precision'];
  return typeof p === 'number' && Number.isInteger(p) && p >= 0 ? Math.min(p, max) : undefined;
};
const choicesOf = (f: AtField): PlannedOption[] => {
  const choices = f.options?.['choices'];
  if (!Array.isArray(choices)) return [];
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const c of choices) {
    if (!isRecord(c) || typeof c['name'] !== 'string' || c['name'].trim() === '' || seen.has(c['name'])) continue;
    seen.add(c['name']);
    out.push({ label: clip(c['name'], 100), color: paletteColorFor(c['color']) });
  }
  return out;
};

/** The Airtable result type of a computed field (`options.result.type`; for a lookup it can sit one level down). */
function resultTypeOf(f: AtField): string | null {
  const result = f.options?.['result'];
  if (!isRecord(result) || typeof result['type'] !== 'string') return null;
  const inner = isRecord(result['options']) && isRecord(result['options']['result']) ? result['options']['result']['type'] : null;
  return result['type'] === 'multipleLookupValues' && typeof inner === 'string' ? inner : result['type'];
}

const STATIC_HELP = 'Copied from Airtable as plain values: it does not recalculate here.';

function staticCopy(f: AtField, what: string, forceText = false): FieldPlan {
  const result = forceText ? null : resultTypeOf(f);
  const base = { airtable: f, how: 'static_copy' as const, description: STATIC_HELP, lost: `${what} is not recalculated in StoryOS: its values are copied once as plain data.` };
  switch (result) {
    case 'number': case 'currency': case 'percent': case 'count': case 'autoNumber': case 'rating': case 'duration':
      return { ...base, type: 'number', config: { ...(precisionOf(f) !== undefined ? { precision: precisionOf(f) } : {}) }, convert: toStaticNumber, mappedTo: `number field "${f.name}" (static copy, ${what})` };
    case 'checkbox':
      return { ...base, type: 'checkbox', config: {}, convert: toStaticCheckbox, mappedTo: `checkbox field "${f.name}" (static copy, ${what})` };
    case 'date': case 'dateTime': case 'createdTime': case 'lastModifiedTime':
      return { ...base, type: 'date', config: { include_time: result !== 'date' }, convert: toStaticDate(result !== 'date'), mappedTo: `date field "${f.name}" (static copy, ${what})` };
    default:
      return { ...base, type: 'text', config: {}, convert: toStaticText, mappedTo: `text field "${f.name}" (static copy, ${what})` };
  }
}

const dropped = (f: AtField, why: string): FieldPlan => ({ airtable: f, how: 'dropped', config: {}, mappedTo: 'not imported', lost: why });

/** Airtable type to what it becomes. A type nobody listed here is DROPPED AND REPORTED, never guessed at. */
const BY_TYPE: Record<string, (f: AtField) => FieldPlan> = {
  singleLineText: (f) => ({ airtable: f, how: 'native', type: 'text', config: {}, convert: toText, mappedTo: `text field "${f.name}"` }),
  multilineText: (f) => ({ airtable: f, how: 'native', type: 'text', config: { multiline: true }, convert: toText, mappedTo: `long text field "${f.name}"` }),
  richText: (f) => ({ airtable: f, how: 'native', type: 'rich_text', config: {}, convert: toRichText, mappedTo: `rich text field "${f.name}" (Airtable's markup becomes formatted text)` }),
  phoneNumber: (f) => ({ airtable: f, how: 'native', type: 'text', config: {}, convert: toText, mappedTo: `text field "${f.name}" (phone numbers are kept as text)` }),
  email: (f) => ({ airtable: f, how: 'native', type: 'email', config: {}, convert: toEmail, mappedTo: `email field "${f.name}"` }),
  url: (f) => ({ airtable: f, how: 'native', type: 'url', config: {}, convert: toUrl, mappedTo: `link field "${f.name}"` }),
  number: (f) => ({ airtable: f, how: 'native', type: 'number', config: { ...(precisionOf(f) !== undefined ? { precision: precisionOf(f) } : {}) }, convert: toNumber(), mappedTo: `number field "${f.name}"` }),
  currency: (f) => {
    const symbol = typeof f.options?.['symbol'] === 'string' ? (f.options['symbol'] as string) : '';
    const code = CURRENCY_CODES[symbol];
    return {
      airtable: f, how: 'native', type: 'number', convert: toNumber(),
      config: { ...(code ? { format: 'currency', currency_code: code } : {}), ...(precisionOf(f, 7) !== undefined ? { precision: precisionOf(f, 7) } : {}) },
      mappedTo: code ? `number field "${f.name}" shown as ${code}` : `number field "${f.name}"`,
      ...(code ? {} : { lost: `The currency symbol "${clip(symbol, 5)}" has no matching currency code, so the amounts come across as plain numbers.` }),
    };
  },
  // Airtable's API gives a percent as a fraction (0.12 for 12%); StoryOS keeps the number you read (12) and draws the sign.
  percent: (f) => ({ airtable: f, how: 'native', type: 'number', config: { format: 'percent', ...(precisionOf(f) !== undefined ? { precision: precisionOf(f) } : {}) }, convert: toNumber(100), mappedTo: `number field "${f.name}" shown as a percentage` }),
  rating: (f) => ({ airtable: f, how: 'native', type: 'number', config: { precision: 0 }, convert: toNumber(), mappedTo: `number field "${f.name}" (the rating, 1 to ${typeof f.options?.['max'] === 'number' ? f.options['max'] : 5})`, lost: 'The star icon and colour of the rating are not carried over; the value is a plain number.' }),
  duration: (f) => ({ airtable: f, how: 'native', type: 'number', config: {}, convert: toNumber(), description: 'Seconds.', mappedTo: `number field "${f.name}" in seconds`, lost: 'A duration is stored as a number of seconds, not as h:mm.' }),
  checkbox: (f) => ({ airtable: f, how: 'native', type: 'checkbox', config: {}, convert: toCheckbox, mappedTo: `checkbox field "${f.name}"` }),
  date: (f) => ({ airtable: f, how: 'native', type: 'date', config: { include_time: false }, convert: toDate(false), mappedTo: `date field "${f.name}"` }),
  dateTime: (f) => ({ airtable: f, how: 'native', type: 'date', config: { include_time: true }, convert: toDate(true), mappedTo: `date field "${f.name}" with time (stored in UTC)` }),
  singleSelect: (f) => ({ airtable: f, how: 'native', type: 'select', config: {}, options: choicesOf(f), convert: toSelect, mappedTo: `select field "${f.name}" (${choicesOf(f).length} options, colours kept by hue)` }),
  multipleSelects: (f) => ({ airtable: f, how: 'native', type: 'multi_select', config: {}, options: choicesOf(f), convert: toMultiSelect, mappedTo: `multi-select field "${f.name}" (${choicesOf(f).length} options, colours kept by hue)` }),
  singleCollaborator: (f) => ({ airtable: f, how: 'collaborator', type: 'user', config: { multi: false }, convert: toUser(false), mappedTo: `person field "${f.name}" (matched to existing members by email; nobody is invited)` }),
  multipleCollaborators: (f) => ({ airtable: f, how: 'collaborator', type: 'user', config: { multi: true }, convert: toUser(true), mappedTo: `people field "${f.name}" (matched to existing members by email; nobody is invited)` }),
  multipleAttachments: (f) => ({ airtable: f, how: 'attachment', type: 'attachment', config: {}, mappedTo: `file field "${f.name}" (every file is downloaded and stored in StoryOS; the Airtable links are not kept)` }),
  multipleRecordLinks: (f) => ({ airtable: f, how: 'relation', config: {}, mappedTo: `a relation (paired with its other side)` }),
  // Computed in Airtable: copied once as plain values (see the header).
  formula: (f) => staticCopy(f, 'a formula'),
  multipleLookupValues: (f) => staticCopy(f, 'a lookup'),
  rollup: (f) => staticCopy(f, 'a rollup'),
  count: (f) => staticCopy(f, 'a count'),
  autoNumber: (f) => staticCopy(f, 'an auto number'),
  createdTime: (f) => staticCopy(f, 'a created time'),
  lastModifiedTime: (f) => staticCopy(f, 'a last-modified time'),
  // No honest equivalent for the type itself; the VALUE is kept as text where there is one.
  barcode: (f) => ({ ...staticCopy(f, 'a barcode', true), lost: 'The barcode type is not carried over: the code text comes across as plain text.', convert: (raw) => (isRecord(raw) && typeof raw['text'] === 'string' ? { value: raw['text'] } : toStaticText(raw, {})) }),
  aiText: (f) => ({ ...staticCopy(f, 'an AI text field', true), lost: 'The AI prompt is not carried over: the generated text comes across as plain text (nothing for a cell that is still generating or failed).', convert: (raw) => (isRecord(raw) && raw['state'] === 'generated' && typeof raw['value'] === 'string' ? { value: raw['value'] } : { value: undefined }) }),
  externalSyncSource: (f) => staticCopy(f, 'a synced-source label', true),
  button: (f) => dropped(f, 'A button is an action in Airtable, not data. StoryOS has no equivalent that could run it, so it is not imported.'),
  createdBy: (f) => dropped(f, 'Who created the record in Airtable is not imported: in StoryOS the person who ran the import is the creator.'),
  lastModifiedBy: (f) => dropped(f, 'Who last changed the record in Airtable is not imported.'),
};

/** The plan for one field. `tableIds` is every table of the base, so a link to a table outside it (another base) is recognised. */
export function planField(f: AtField, tableIds: ReadonlySet<string>): FieldPlan {
  const decide = BY_TYPE[f.type];
  if (!decide) return dropped(f, `The field type "${clip(f.type, 40)}" is not supported by the importer yet, so the field is not imported.`);
  const plan = decide(f);
  if (plan.how === 'relation') {
    const target = f.options?.['linkedTableId'];
    if (typeof target !== 'string' || !tableIds.has(target)) {
      return dropped(f, 'It links to a table that is not in this base (another base), which StoryOS cannot link to. The field and its links are not imported.');
    }
  }
  return plan;
}

/** Types the importer can write a scalar value into; a relation is NOT in this set (ticket #477: never a plain column destination). */
export const SCALAR_DESTINATIONS = new Set(['text', 'rich_text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'url', 'email', 'user']);
