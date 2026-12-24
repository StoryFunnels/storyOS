import type { PaletteColor } from '@storyos/schemas';
import { PALETTE } from '@storyos/schemas';
import { isRecord } from './notion-types';
import type { Json, NtDatabase, NtPage, NtPropertySchema } from './notion-types';
import { plainOf } from './notion-blocks';

/**
 * Ticket #258 - THE ONE TABLE that says what each Notion PROPERTY type becomes in StoryOS (the body of a page is `notion-blocks.ts`). The dry
 * run, the schema build, the value writer and the report all ask `planDatabase`; nothing re-decides a type somewhere else.
 *
 *   native        a StoryOS field of the same meaning, editable.
 *   static_copy   COMPUTED in Notion (formula, rollup, created/edited time, unique id): copied ONCE as plain values and flagged in the field's
 *                 help text and the report. StoryOS's formula language is not Notion's, and a translation that silently differs is worse than none.
 *   relation      a REAL relation (never a plain column, ticket #477). Notion's two-sided relation is ONE StoryOS relation with a field on each side.
 *   attachment    files are FETCHED and stored, never linked (Notion's links expire within the hour).
 *   person        matched to an EXISTING member by email, and only by email. Nobody is invited; anyone else is listed in the report.
 *   dropped       no honest equivalent (created_by, last_edited_by, verification, button, an unknown type): named in the preview and the report.
 * The page TITLE is the record's name. Select and status values are resolved by NAME to the option ids StoryOS made.
 */

export type PropHow = 'title' | 'native' | 'static_copy' | 'relation' | 'attachment' | 'person' | 'dropped';

export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for a Notion person, or null. Records the person for the report. */
  member?: (p: { name: string; email: string | null }) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing. `null`: the cell is empty, so clear the value (a value removed in Notion is removed here on the next run). */
  value?: unknown;
  /** Something about this cell did not come across, in words; counted in the report. */
  warning?: string;
}

export type ValueConverter = (prop: Json | undefined, env: ConvertEnv) => Converted;

export interface PlannedOption { label: string; color: PaletteColor }

export interface PropPlan {
  notion: NtPropertySchema;
  how: PropHow;
  type?: 'text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'url' | 'email' | 'user' | 'attachment';
  config: Record<string, unknown>;
  options?: PlannedOption[];
  description?: string;
  convert?: ValueConverter;
  mappedTo: string;
  lost?: string;
}

export interface RelationPlan {
  /** Stable across runs: the two property ids (database id + property id each), sorted. A re-run finds the relation it made. */
  key: string;
  a: { databaseId: string; propId: string; name: string };
  b: { databaseId: string; propId: string; name: string };
  /** A one-sided relation in Notion: StoryOS makes the reverse field. */
  reverseCreated: boolean;
}

export interface DatabasePlan {
  database: NtDatabase;
  title: NtPropertySchema;
  props: PropPlan[];
  /** Properties this database READS links from (one side of each relation pair). */
  relationSources: Array<{ rel: RelationPlan; prop: NtPropertySchema; targetDatabaseId: string }>;
  dropped: Array<{ property: string; type: string; why: string }>;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);
const asRecord = (v: unknown): Json => (isRecord(v) ? v : {});

// ───── colours ─────

const COLOR_MAP: Record<string, PaletteColor> = { default: 'gray', gray: 'gray', brown: 'brown', orange: 'orange', yellow: 'gold', green: 'green', blue: 'blue', purple: 'purple', pink: 'pink', red: 'red' };
export const paletteColorFor = (c: unknown): PaletteColor => {
  const mapped = typeof c === 'string' ? COLOR_MAP[c] : undefined;
  return mapped && (PALETTE as readonly string[]).includes(mapped) ? mapped : 'gray';
};

function optionsOf(config: Json): PlannedOption[] {
  const raw = config['options'];
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const o of raw) {
    if (!isRecord(o) || typeof o['name'] !== 'string' || o['name'].trim() === '' || seen.has(o['name'])) continue;
    seen.add(o['name']);
    out.push({ label: clip(o['name'], 100), color: paletteColorFor(o['color']) });
  }
  return out;
}

// ───── converters (each takes the page's property VALUE object: `{ id, type, <type>: ... }`) ─────

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toPrecision(12)) : null);
const textOf = (v: unknown): string => plainOf(v);

const toTitleText: ValueConverter = (p) => ({ value: clip(textOf(p?.['title']).trim(), 500) || 'Untitled' });
const toText: ValueConverter = (p) => {
  const s = textOf(p?.['rich_text']);
  return { value: s === '' ? null : clip(s, 20000) };
};
const toNumber: ValueConverter = (p) => ({ value: finite(p?.['number']) });
const toCheckbox: ValueConverter = (p) => ({ value: p?.['checkbox'] === true });
const toUrl: ValueConverter = (p) => {
  const s = typeof p?.['url'] === 'string' ? p['url'].trim() : '';
  if (!s) return { value: null };
  return /^https?:\/\/\S+$/i.test(s) ? { value: s } : { value: null, warning: 'not a web address' };
};
const toEmail: ValueConverter = (p) => {
  const s = typeof p?.['email'] === 'string' ? p['email'].trim() : '';
  if (!s) return { value: null };
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { value: s } : { value: null, warning: 'not an email address' };
};
const toPhone: ValueConverter = (p) => ({ value: typeof p?.['phone_number'] === 'string' && p['phone_number'] !== '' ? clip(p['phone_number'], 100) : null });

const nameOfOption = (v: unknown): string | null => (isRecord(v) && typeof v['name'] === 'string' ? v['name'] : null);
const pick = (name: string | null, env: ConvertEnv): Converted => {
  if (name === null) return { value: null };
  const id = env.optionIds?.get(name);
  return id ? { value: id } : { value: null, warning: `option "${clip(name, 60)}" is not in the field's options` };
};
const toSelect = (key: 'select' | 'status'): ValueConverter => (p, env) => pick(nameOfOption(p?.[key]), env);
const toMultiSelect: ValueConverter = (p, env) => {
  const items = Array.isArray(p?.['multi_select']) ? (p!['multi_select'] as unknown[]) : [];
  const ids: string[] = [];
  const missing: string[] = [];
  for (const it of items) {
    const name = nameOfOption(it);
    const id = name === null ? undefined : env.optionIds?.get(name);
    if (id) ids.push(id);
    else missing.push(name ?? '?');
  }
  return { value: ids, ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};

/** A Notion date is `{ start, end, time_zone }`; start is `YYYY-MM-DD` or an ISO date-time. The END of a range has nowhere to go (one date per field). */
const toDate = (withTime: boolean) => (raw: unknown): Converted => {
  if (!isRecord(raw)) return { value: null };
  const start = typeof raw['start'] === 'string' ? raw['start'] : null;
  if (!start || Number.isNaN(Date.parse(start))) return { value: null, ...(start ? { warning: 'not a date' } : {}) };
  const value = withTime ? new Date(start).toISOString() : start.slice(0, 10);
  const timeLost = !withTime && start.includes('T');
  const endLost = typeof raw['end'] === 'string' && raw['end'] !== '';
  const warning = [endLost ? 'the end of the date range was not kept' : '', timeLost ? 'the time of day was not kept' : ''].filter(Boolean).join('; ');
  return { value, ...(warning ? { warning } : {}) };
};
const toDateProp = (withTime: boolean): ValueConverter => (p) => toDate(withTime)(p?.['date']);

const toPeople: ValueConverter = (p, env) => {
  const items = Array.isArray(p?.['people']) ? (p!['people'] as unknown[]) : [];
  const matched: string[] = [];
  for (const it of items) {
    if (!isRecord(it)) continue;
    const email = isRecord(it['person']) && typeof it['person']['email'] === 'string' ? it['person']['email'] : null;
    const name = typeof it['name'] === 'string' && it['name'] ? it['name'] : (email ?? 'Unnamed');
    // A Notion bot has no email and so can never match: it is listed as a person who matched no member.
    const id = env.member?.({ name, email }) ?? null;
    if (id) matched.push(id);
  }
  return { value: [...new Set(matched)] };
};

/** A formula's result is one of string, number, boolean, date. */
const formulaPart = (p: Json | undefined): { type: string; value: unknown } => {
  const f = asRecord(p?.['formula']);
  const type = typeof f['type'] === 'string' ? f['type'] : 'string';
  return { type, value: f[type] };
};
const printed = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : isRecord(v) && typeof v['start'] === 'string' ? v['start'] : '');
const toStaticFormula = (as: 'text' | 'number' | 'checkbox' | 'date', withTime: boolean): ValueConverter => (p) => {
  const { type, value } = formulaPart(p);
  if (value === null || value === undefined) return { value: null };
  if (as === 'number') return type === 'number' ? { value: finite(value) } : { value: null, warning: 'the formula gave a different kind of value than the field holds' };
  if (as === 'checkbox') return { value: value === true };
  if (as === 'date') return type === 'date' ? toDate(withTime)(value) : { value: null, warning: 'the formula gave a different kind of value than the field holds' };
  const s = printed(value);
  return { value: s === '' ? null : clip(s, 20000) };
};
const toStaticRollup = (as: 'text' | 'number' | 'date', withTime: boolean): ValueConverter => (p) => {
  const r = asRecord(p?.['rollup']);
  const type = typeof r['type'] === 'string' ? r['type'] : '';
  if (type === 'incomplete' || type === 'unsupported') return { value: null, warning: 'Notion could not compute the rollup' };
  if (as === 'number') return type === 'number' ? { value: finite(r['number']) } : { value: null, warning: 'the rollup gave a different kind of value than the field holds' };
  if (as === 'date') return type === 'date' ? toDate(withTime)(r['date']) : { value: null, warning: 'the rollup gave a different kind of value than the field holds' };
  if (type === 'number') return { value: finite(r['number']) === null ? null : String(finite(r['number'])) };
  if (type === 'date') return { value: printed(r['date']) || null };
  const parts = (Array.isArray(r['array']) ? r['array'] : []).map((item) => {
    if (!isRecord(item)) return '';
    const t = typeof item['type'] === 'string' ? item['type'] : '';
    if (t === 'title' || t === 'rich_text') return textOf(item[t]);
    if (t === 'number') return item['number'] === null ? '' : String(item['number']);
    if (t === 'select' || t === 'status') return nameOfOption(item[t]) ?? '';
    if (t === 'date') return printed(item['date']);
    return '';
  }).filter((s) => s !== '');
  return { value: parts.length ? clip(parts.join(', '), 20000) : null };
};
const toStaticTime = (key: 'created_time' | 'last_edited_time'): ValueConverter => (p) => toDate(true)({ start: p?.[key] });
const toUniqueId: ValueConverter = (p) => {
  const u = asRecord(p?.['unique_id']);
  const n = finite(u['number']);
  if (n === null) return { value: null };
  return { value: typeof u['prefix'] === 'string' && u['prefix'] ? `${u['prefix']}-${n}` : String(n) };
};

// ───── the table ─────

const STATIC_HELP = 'Copied from Notion as plain values: it does not recalculate here.';
const dropped = (n: NtPropertySchema, why: string): PropPlan => ({ notion: n, how: 'dropped', config: {}, mappedTo: 'not imported', lost: why });

interface Sample {
  /** The types the first rows really hold, for properties whose type the schema does not say (formula, rollup) and whether any date has a time. */
  formula: Map<string, string>;
  rollup: Map<string, string>;
  dateTime: Set<string>;
}

function sampleOf(rows: NtPage[]): Sample {
  const s: Sample = { formula: new Map(), rollup: new Map(), dateTime: new Set() };
  for (const row of rows) {
    for (const [name, p] of Object.entries(row.properties)) {
      if (p['type'] === 'formula') {
        const f = asRecord(p['formula']);
        if (!s.formula.has(name) && typeof f['type'] === 'string' && f[f['type']] !== null && f[f['type']] !== undefined) s.formula.set(name, f['type']);
        if (f['type'] === 'date' && isRecord(f['date']) && typeof f['date']['start'] === 'string' && f['date']['start'].includes('T')) s.dateTime.add(name);
      } else if (p['type'] === 'rollup') {
        const r = asRecord(p['rollup']);
        if (!s.rollup.has(name) && typeof r['type'] === 'string' && r['type'] !== 'incomplete' && r['type'] !== 'unsupported') s.rollup.set(name, r['type']);
        if (r['type'] === 'date' && isRecord(r['date']) && typeof r['date']['start'] === 'string' && r['date']['start'].includes('T')) s.dateTime.add(name);
      } else if (p['type'] === 'date' && isRecord(p['date']) && typeof p['date']['start'] === 'string' && p['date']['start'].includes('T')) {
        s.dateTime.add(name);
      }
    }
  }
  return s;
}

function planProp(n: NtPropertySchema, sample: Sample): PropPlan {
  const label = n.name;
  switch (n.type) {
    case 'rich_text': return { notion: n, how: 'native', type: 'text', config: { multiline: true }, convert: toText, mappedTo: `long text field "${label}"`, lost: 'formatting inside the text (bold, links, mentions): it comes across as plain text' };
    case 'number': return { notion: n, how: 'native', type: 'number', config: {}, convert: toNumber, mappedTo: `number field "${label}"`, ...(typeof n.config['format'] === 'string' && n.config['format'] !== 'number' ? { lost: `the number format "${clip(n.config['format'] as string, 30)}" (shown as a plain number)` } : {}) };
    case 'select': return { notion: n, how: 'native', type: 'select', config: {}, options: optionsOf(n.config), convert: toSelect('select'), mappedTo: `select field "${label}" (${optionsOf(n.config).length} options, colours kept)` };
    case 'status': return { notion: n, how: 'native', type: 'select', config: {}, options: optionsOf(n.config), convert: toSelect('status'), mappedTo: `select field "${label}" (${optionsOf(n.config).length} status options)`, lost: 'the grouping of statuses into To-do / In progress / Complete' };
    case 'multi_select': return { notion: n, how: 'native', type: 'multi_select', config: {}, options: optionsOf(n.config), convert: toMultiSelect, mappedTo: `multi-select field "${label}" (${optionsOf(n.config).length} options, colours kept)` };
    case 'date': { const t = sample.dateTime.has(label); return { notion: n, how: 'native', type: 'date', config: { include_time: t }, convert: toDateProp(t), mappedTo: `date field "${label}"${t ? ' with time (stored in UTC)' : ''}`, lost: 'the END of a date range (a field holds one date) and the time zone name' }; }
    case 'checkbox': return { notion: n, how: 'native', type: 'checkbox', config: {}, convert: toCheckbox, mappedTo: `checkbox field "${label}"` };
    case 'url': return { notion: n, how: 'native', type: 'url', config: {}, convert: toUrl, mappedTo: `link field "${label}"` };
    case 'email': return { notion: n, how: 'native', type: 'email', config: {}, convert: toEmail, mappedTo: `email field "${label}"` };
    case 'phone_number': return { notion: n, how: 'native', type: 'text', config: {}, convert: toPhone, mappedTo: `text field "${label}" (phone numbers are kept as text)` };
    case 'people': return { notion: n, how: 'person', type: 'user', config: { multi: true }, convert: toPeople, mappedTo: `people field "${label}" (matched to existing members by email; nobody is invited)` };
    case 'files': return { notion: n, how: 'attachment', type: 'attachment', config: {}, mappedTo: `file field "${label}" (every file Notion hosts is downloaded and stored in StoryOS; a file linked from another site is reported, not copied)` };
    case 'relation': return { notion: n, how: 'relation', config: {}, mappedTo: 'a relation (paired with its other side)' };
    case 'formula': {
      const t = sample.formula.get(label) ?? 'string';
      const base = { notion: n, how: 'static_copy' as const, description: STATIC_HELP, lost: 'a formula is not recalculated in StoryOS: its values are copied once as plain data' };
      if (t === 'number') return { ...base, type: 'number', config: {}, convert: toStaticFormula('number', false), mappedTo: `number field "${label}" (static copy of a formula)` };
      if (t === 'boolean') return { ...base, type: 'checkbox', config: {}, convert: toStaticFormula('checkbox', false), mappedTo: `checkbox field "${label}" (static copy of a formula)` };
      if (t === 'date') { const wt = sample.dateTime.has(label); return { ...base, type: 'date', config: { include_time: wt }, convert: toStaticFormula('date', wt), mappedTo: `date field "${label}" (static copy of a formula)` }; }
      return { ...base, type: 'text', config: {}, convert: toStaticFormula('text', false), mappedTo: `text field "${label}" (static copy of a formula)` };
    }
    case 'rollup': {
      const t = sample.rollup.get(label) ?? 'array';
      const base = { notion: n, how: 'static_copy' as const, description: STATIC_HELP, lost: 'a rollup is not recalculated in StoryOS: its values are copied once as plain data' };
      if (t === 'number') return { ...base, type: 'number', config: {}, convert: toStaticRollup('number', false), mappedTo: `number field "${label}" (static copy of a rollup)` };
      if (t === 'date') { const wt = sample.dateTime.has(label); return { ...base, type: 'date', config: { include_time: wt }, convert: toStaticRollup('date', wt), mappedTo: `date field "${label}" (static copy of a rollup)` }; }
      return { ...base, type: 'text', config: {}, convert: toStaticRollup('text', false), mappedTo: `text field "${label}" (static copy of a rollup)` };
    }
    case 'created_time': return { notion: n, how: 'static_copy', type: 'date', config: { include_time: true }, description: STATIC_HELP, convert: toStaticTime('created_time'), mappedTo: `date field "${label}" with time (static copy)`, lost: 'it is not maintained: new records here get no value' };
    case 'last_edited_time': return { notion: n, how: 'static_copy', type: 'date', config: { include_time: true }, description: STATIC_HELP, convert: toStaticTime('last_edited_time'), mappedTo: `date field "${label}" with time (static copy)`, lost: 'it is not maintained: it keeps the time Notion last edited the page' };
    case 'unique_id': return { notion: n, how: 'static_copy', type: 'text', config: {}, description: STATIC_HELP, convert: toUniqueId, mappedTo: `text field "${label}" (the id as text, e.g. TASK-12)`, lost: 'it does not count up for new records here' };
    case 'created_by': return dropped(n, 'Who created the page in Notion is not imported: in StoryOS the person who ran the import is the creator.');
    case 'last_edited_by': return dropped(n, 'Who last edited the page in Notion is not imported.');
    case 'verification': return dropped(n, 'A page verification has no equivalent.');
    case 'button': return dropped(n, 'A button is an action in Notion, not data.');
    default: return dropped(n, `The property type "${clip(n.type, 40)}" is not supported by the importer yet, so the property is not imported.`);
  }
}

/** The plan for one database. `selected` is every database this import brings, so a relation to another one is recognised. `sample` is the first rows (types the schema does not state). */
export function planDatabase(database: NtDatabase, selected: ReadonlyMap<string, NtDatabase>, sample: NtPage[]): DatabasePlan {
  const s = sampleOf(sample);
  const all = Object.values(database.properties);
  const title = all.find((p) => p.type === 'title') ?? { id: 'title', name: 'Name', type: 'title', config: {} };
  const props: PropPlan[] = [];
  const out: DatabasePlan = { database, title, props, relationSources: [], dropped: [] };
  for (const n of all) {
    if (n.type === 'title') continue;
    let plan = planProp(n, s);
    if (plan.how === 'relation') {
      const target = typeof n.config['database_id'] === 'string' ? (n.config['database_id'] as string) : '';
      if (!selected.has(target)) plan = dropped(n, 'It links to a database that is not part of this import (not selected, or not shared with the integration). Select that database too to bring the relation.');
    }
    props.push(plan);
    if (plan.how === 'dropped') out.dropped.push({ property: n.name, type: n.type, why: plan.lost ?? 'not supported' });
  }
  return out;
}

/** Collapse every relation property of the selected databases into ONE pair each (a Notion two-way relation is two properties). Pure. */
export function planRelations(plans: DatabasePlan[]): RelationPlan[] {
  const byKey = new Map<string, RelationPlan>();
  const sources = new Map<string, { plan: DatabasePlan; prop: NtPropertySchema; target: string }>();
  for (const plan of plans) {
    for (const p of plan.props) {
      if (p.how !== 'relation') continue;
      const target = p.notion.config['database_id'] as string;
      const dual = isRecord(p.notion.config['dual_property']) ? (p.notion.config['dual_property'] as Json) : null;
      const otherPropId = dual && typeof dual['synced_property_id'] === 'string' ? dual['synced_property_id'] : null;
      const otherName = dual && typeof dual['synced_property_name'] === 'string' ? dual['synced_property_name'] : null;
      const mine = `${plan.database.id}.${p.notion.id}`;
      const theirs = otherPropId ? `${target}.${otherPropId}` : null;
      const key = theirs ? [mine, theirs].sort().join('+') : mine;
      if (byKey.has(key)) continue;
      const rel: RelationPlan = theirs
        ? { key, a: { databaseId: plan.database.id, propId: p.notion.id, name: p.notion.name }, b: { databaseId: target, propId: otherPropId!, name: otherName ?? `${plan.database.title} (reverse)` }, reverseCreated: false }
        : { key, a: { databaseId: plan.database.id, propId: p.notion.id, name: p.notion.name }, b: { databaseId: target, propId: `reverse-of-${p.notion.id}`, name: `${p.notion.name} (reverse)` }, reverseCreated: true };
      byKey.set(key, rel);
      sources.set(key, { plan, prop: p.notion, target });
    }
  }
  for (const [key, src] of sources) src.plan.relationSources.push({ rel: byKey.get(key)!, prop: src.prop, targetDatabaseId: src.target });
  return [...byKey.values()];
}

/** Types the importer can write a scalar value into; a relation is NOT in this set (ticket #477: never a plain column destination). */
export const SCALAR_DESTINATIONS = new Set(['text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'url', 'email', 'user']);
