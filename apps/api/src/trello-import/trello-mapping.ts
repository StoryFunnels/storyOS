import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { PaletteColor, StateCategory } from '@storyos/schemas';
import { isRecord } from './trello-types';
import type { TrCard, TrChecklist, TrCustomFieldDef } from './trello-types';

/**
 * Ticket #1490 - THE ONE PLACE that says what Trello's things become in StoryOS (the same discipline as the ClickUp and Asana mappings).
 * Everything else in the importer asks `builtInFields` / `planCustomFields`; nothing re-decides a type somewhere else. The tables are DATA: a
 * recording of real Trello answers can change what flows INTO them, and the person editing them changes a row, never the flow.
 *
 * THE DECISIONS (each is a sentence the preview shows, so a surprise is never found afterwards):
 *  - A thing with a StoryOS equivalent becomes that field, editable.                                                       `how: 'native'`
 *  - People (card members) match an EXISTING member by email; nobody is ever invited.                                     `how: 'collaborator'`
 *  - Uploaded files are FETCHED and stored, never linked. A link attachment is kept as a link (text) and listed.            `how: 'attachment'`
 *  - Anything with no honest equivalent (an unknown custom field type) is NOT imported and listed by name.                  `how: 'dropped'`
 *  - A list is a Status option, in Trello's order. Trello gives a list no meaning, so every list is "in progress" and nothing is guessed
 *    from its name; "Due complete" is its own checkbox.
 *  - Checklists, with each item's state, go into the card's description as task lists, because StoryOS has no checklist field.
 */
export type FieldHow = 'native' | 'collaborator' | 'attachment' | 'dropped';
export type StoryFieldType = 'text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'workflow' | 'url' | 'user' | 'attachment';

export interface PlannedOption {
  label: string;
  color: PaletteColor;
  category?: StateCategory;
}

export interface TrPerson {
  name: string;
  email: string | null;
}

export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for a Trello person, or null. Records the person for the report. */
  member?: (person: TrPerson) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing. `null`: the cell is empty, so clear the value. */
  value?: unknown;
  warning?: string;
}
export type ValueConverter = (raw: unknown, env: ConvertEnv) => Converted;

export interface FieldPlan {
  /** Stable within a board: `status`, `labels`, `cf:<custom field id>`. */
  key: string;
  label: string;
  /** What it is in Trello's words, for the report. */
  source: string;
  how: FieldHow;
  type?: StoryFieldType;
  config: Record<string, unknown>;
  options?: PlannedOption[];
  /** Options this card needs that the field may not have yet (a label met only on a card): added as they are seen. */
  optionsFor?: (card: TrCard) => PlannedOption[];
  description?: string;
  read: (card: TrCard) => unknown;
  convert?: ValueConverter;
  mappedTo: string;
  lost?: string;
}

// ───── colours ─────

/** Trello names its colours (`green`, `green_dark`, `sky_light`, `black`). The HUE is kept; none and an unknown one are grey. */
const COLOR_BY_NAME: Record<string, PaletteColor> = {
  green: 'green', yellow: 'gold', orange: 'orange', red: 'red', purple: 'purple', blue: 'blue', sky: 'cyan', lime: 'lime', pink: 'pink', black: 'gray', gray: 'gray', grey: 'gray',
  teal: 'teal', brown: 'brown', indigo: 'indigo', magenta: 'magenta',
};
export function paletteColorForTrello(name: unknown): PaletteColor {
  if (typeof name !== 'string') return 'gray';
  const base = name.trim().toLowerCase().replace(/_(dark|light)$/, '');
  return COLOR_BY_NAME[base] ?? 'gray';
}

// ───── small helpers ─────

const text = (v: unknown): string | null => (typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : null);
const finiteNumber = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const clip = (s: string, max: number) => (s.length > max ? s.slice(0, max) : s);
const isEmpty = (v: unknown) => v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0);

/** A Trello timestamp (`2027-01-15T12:00:00.000Z`) as a Date, or null. */
export function trelloDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A card has no creation field: Trello's ids carry it (the first eight hex digits are the creation time in seconds). */
export function createdAtOfId(id: string): Date | null {
  if (!/^[0-9a-f]{24}$/.test(id)) return null;
  const seconds = Number.parseInt(id.slice(0, 8), 16);
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000) : null;
}

const toText: ValueConverter = (raw) => {
  if (isEmpty(raw)) return { value: raw === undefined ? undefined : null };
  return { value: text(raw) };
};
const toNumber: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const n = finiteNumber(raw);
  return n === null ? { value: null, warning: 'not a number' } : { value: Number(n.toPrecision(12)) };
};
const toCheckbox: ValueConverter = (raw) => ({ value: raw === true || raw === 'true' });
const toDay: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = trelloDate(raw);
  return d ? { value: typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : d.toISOString().slice(0, 10) } : { value: null, warning: 'not a date' };
};
const toDateTime: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = trelloDate(raw);
  return d ? { value: d.toISOString() } : { value: null, warning: 'not a date' };
};
const toUrl: ValueConverter = (raw) => {
  const s = text(raw)?.trim();
  if (!s) return { value: raw === undefined ? undefined : null };
  return /^https?:\/\/\S+$/i.test(s) ? { value: s } : { value: null, warning: 'not a web address' };
};
const toSelectName: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const name = text(raw);
  const id = name === null ? undefined : env.optionIds?.get(name);
  return id ? { value: id } : { value: null, warning: `option "${clip(name ?? '?', 60)}" is not in the field's options` };
};
const toMultiNames: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const items = Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw];
  const ids: string[] = [];
  const missing: string[] = [];
  for (const item of items) {
    const name = typeof item === 'string' ? item : null;
    const id = name === null ? undefined : env.optionIds?.get(name);
    if (id) ids.push(id);
    else missing.push(name ?? '?');
  }
  return { value: [...new Set(ids)], ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};
const toUsers: ValueConverter = (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const people = (Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw]).filter(isRecord) as unknown as TrPerson[];
  const matched: string[] = [];
  for (const p of people) {
    const id = env.member?.(p) ?? null;
    if (id) matched.push(id);
  }
  return { value: [...new Set(matched)] };
};

// ───── the built-in card properties ─────

/** One board's own list options, in Trello's order. A list that is archived says so in its name. */
export const listOption = (name: string, closed: boolean): PlannedOption => ({ label: clip(`${name.trim() || 'Untitled list'}${closed ? ' (archived list)' : ''}`.trim(), 100), color: 'gray', category: 'started' });

export const labelName = (l: { name?: unknown; color?: unknown }): string => {
  const n = typeof l.name === 'string' ? l.name.trim() : '';
  if (n) return clip(n, 100);
  return typeof l.color === 'string' && l.color ? clip(l.color.replace(/_/g, ' '), 100) : 'Unnamed label';
};

export interface BoardMaps {
  /** List id to the Status option label it becomes. */
  listLabels: Map<string, string>;
  /** Member id to the person. */
  members: Map<string, TrPerson>;
}

/** Fields a StoryOS card database gets for ONE board, in order. */
export function builtInFields(maps: BoardMaps, lists: Array<{ id: string; name: string; closed: boolean }>, labels: Array<{ name: string; color: string | null }>, includeArchived: boolean): FieldPlan[] {
  const statusOptions: PlannedOption[] = [];
  const seen = new Set<string>();
  for (const l of lists) {
    const label = maps.listLabels.get(l.id);
    if (label && !seen.has(label)) {
      seen.add(label);
      statusOptions.push({ ...listOption(l.name, l.closed), label });
    }
  }
  const labelOptions: PlannedOption[] = [];
  const labelSeen = new Set<string>();
  for (const l of labels) {
    const name = labelName(l);
    if (!labelSeen.has(name)) { labelSeen.add(name); labelOptions.push({ label: name, color: paletteColorForTrello(l.color) }); }
  }
  const labelsOf = (c: TrCard) => (Array.isArray(c['labels']) ? c['labels'] : []).filter(isRecord);
  const fields: FieldPlan[] = [
    {
      key: 'status', label: 'Status', source: 'list', how: 'native', type: 'workflow', config: {}, options: statusOptions,
      optionsFor: (c) => { const n = typeof c['idList'] === 'string' ? maps.listLabels.get(c['idList']) : undefined; return n ? [{ label: n, color: 'gray', category: 'started' }] : []; },
      read: (c) => (typeof c['idList'] === 'string' ? (maps.listLabels.get(c['idList']) ?? null) : undefined), convert: toSelectName,
      mappedTo: `workflow field "Status" with the board's own ${statusOptions.length} lists in Trello's order (Trello gives a list no meaning, so each counts as "in progress"; nothing is guessed from a name)`,
    },
    {
      key: 'labels', label: 'Labels', source: 'labels', how: 'native', type: 'multi_select', config: {}, options: labelOptions,
      optionsFor: (c) => labelsOf(c).map((l) => ({ label: labelName(l), color: paletteColorForTrello(l['color']) })),
      read: (c) => (Array.isArray(c['labels']) ? labelsOf(c).map((l) => labelName(l)) : undefined), convert: toMultiNames,
      mappedTo: `multi-select field "Labels" (${labelOptions.length} labels; a label with no name is called by its colour; colours kept by hue)`,
    },
    {
      key: 'members', label: 'Members', source: 'card members', how: 'collaborator', type: 'user', config: { multi: true },
      read: (c) => (Array.isArray(c['idMembers']) ? (c['idMembers'] as unknown[]).map((id) => (typeof id === 'string' ? (maps.members.get(id) ?? { name: 'Unknown member', email: null }) : null)).filter((p) => p !== null) : undefined), convert: toUsers,
      mappedTo: 'people field "Members" (matched to existing members by email; Trello often hides emails, so a person without one is listed in the report; nobody is invited)',
    },
    { key: 'start', label: 'Start date', source: 'card start date', how: 'native', type: 'date', config: { include_time: false }, read: (c) => c['start'], convert: toDay, mappedTo: 'date field "Start date"' },
    { key: 'due', label: 'Due date', source: 'card due date', how: 'native', type: 'date', config: { include_time: true }, read: (c) => c['due'], convert: toDateTime, mappedTo: 'date field "Due date" (with time, UTC)' },
    { key: 'due_complete', label: 'Due complete', source: 'card dueComplete', how: 'native', type: 'checkbox', config: {}, read: (c) => c['dueComplete'], convert: toCheckbox, mappedTo: 'checkbox field "Due complete"' },
  ];
  if (includeArchived) {
    fields.push({ key: 'archived', label: 'Archived', source: 'card closed', how: 'native', type: 'checkbox', config: {}, read: (c) => c['closed'], convert: toCheckbox, mappedTo: 'checkbox field "Archived" (this import was told to bring archived cards)' });
  }
  fields.push(
    { key: 'url', label: 'Trello link', source: 'card shortUrl', how: 'native', type: 'url', config: {}, read: (c) => c['shortUrl'], convert: toUrl, mappedTo: 'link field "Trello link"' },
    {
      key: 'links', label: 'Link attachments', source: 'attachments that are links', how: 'native', type: 'text', config: { multiline: true },
      read: (c) => {
        if (!Array.isArray(c['attachments'])) return undefined;
        const lines = (c['attachments'] as unknown[]).filter(isRecord).filter((a) => a['isUpload'] !== true && typeof a['url'] === 'string').map((a) => `${typeof a['name'] === 'string' && a['name'] && a['name'] !== a['url'] ? `${a['name']}: ` : ''}${a['url'] as string}`);
        return lines.length ? lines.join('\n') : null;
      },
      convert: toText, mappedTo: 'text field "Link attachments" (a link is kept as a link, one per line; it is not downloaded)',
    },
    {
      key: 'attachments', label: 'Attachments', source: 'uploaded attachments', how: 'attachment', type: 'attachment', config: {}, read: () => undefined,
      mappedTo: 'file field "Attachments" (every file uploaded to Trello is downloaded and stored in StoryOS; the Trello addresses are never kept)',
    },
  );
  return fields;
}

// ───── custom fields ─────

const source = (d: TrCustomFieldDef) => `custom field (${d.type})`;
const dropped = (d: TrCustomFieldDef, why: string): FieldPlan => ({ key: `cf:${d.id}`, label: d.name, source: source(d), how: 'dropped', config: {}, read: () => undefined, mappedTo: 'not imported', lost: why });
const native = (d: TrCustomFieldDef, type: StoryFieldType, config: Record<string, unknown>, read: FieldPlan['read'], convert: ValueConverter, mappedTo: string, extra: Partial<FieldPlan> = {}): FieldPlan => ({
  key: `cf:${d.id}`, label: d.name, source: source(d), how: 'native', type, config, read, convert, mappedTo, ...extra,
});

/** The custom field item a card carries for one definition: `undefined` when the card does not carry the list at all, `null` when the field is empty on it. */
const itemOf = (defId: string) => (c: TrCard): Record<string, unknown> | undefined | null => {
  const list = c['customFieldItems'];
  if (!Array.isArray(list)) return undefined;
  return list.filter(isRecord).find((i) => i['idCustomField'] === defId) ?? null;
};
const cfRead = (defId: string, pick: (item: Record<string, unknown>, d?: TrCustomFieldDef) => unknown, d?: TrCustomFieldDef) => (c: TrCard): unknown => {
  const item = itemOf(defId)(c);
  if (item === undefined) return undefined;
  return item === null ? null : pick(item, d);
};
const valueOf = (item: Record<string, unknown>, key: string): unknown => (isRecord(item['value']) ? item['value'][key] : null);

const optionsOf = (d: TrCustomFieldDef): PlannedOption[] => {
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const o of d.options) {
    const label = clip(o.text, 100);
    if (seen.has(label)) continue;
    seen.add(label);
    out.push({ label, color: paletteColorForTrello(o.color) });
  }
  return out;
};

/** Trello custom field type to what it becomes. A type nobody listed is DROPPED AND REPORTED, never guessed at. */
export const CUSTOM_FIELD_TYPES: Record<string, (d: TrCustomFieldDef) => FieldPlan> = {
  text: (d) => native(d, 'text', { multiline: true }, cfRead(d.id, (i) => valueOf(i, 'text')), toText, `text field "${d.name}"`),
  number: (d) => native(d, 'number', {}, cfRead(d.id, (i) => valueOf(i, 'number')), toNumber, `number field "${d.name}"`),
  date: (d) => native(d, 'date', { include_time: true }, cfRead(d.id, (i) => valueOf(i, 'date')), toDateTime, `date field "${d.name}" (with time, UTC)`),
  checkbox: (d) => native(d, 'checkbox', {}, cfRead(d.id, (i) => valueOf(i, 'checked') === 'true'), toCheckbox, `checkbox field "${d.name}"`),
  list: (d) => native(d, 'select', {}, (c) => {
    const item = itemOf(d.id)(c);
    if (item === undefined) return undefined;
    if (item === null) return null;
    return d.options.find((o) => o.id === item['idValue'])?.text ?? null;
  }, toSelectName, `select field "${d.name}" (${optionsOf(d).length} options, resolved by name; colours kept by hue)`, { options: optionsOf(d) }),
};

export function planCustomFields(defs: TrCustomFieldDef[]): FieldPlan[] {
  return defs.map((d) => {
    const decide = CUSTOM_FIELD_TYPES[d.type];
    return decide ? decide(d) : dropped(d, `The custom field type "${clip(d.type, 40)}" is not supported by the importer yet, so the field is not imported.`);
  });
}

export const SCALAR_DESTINATIONS = new Set<string>(['text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'workflow', 'url', 'user']);

// ───── card text ─────

/** `- [x] item` lines for each checklist, under a heading of its name. Trello item state is `complete` or `incomplete`. */
export function checklistMarkdown(checklists: TrChecklist[]): string {
  return checklists
    .map((c) => `### ${c.name.replace(/\s+/g, ' ').trim() || 'Checklist'}\n\n${c.items.length ? c.items.map((i) => `- [${i.done ? 'x' : ' '}] ${i.name.replace(/\s+/g, ' ').trim() || 'Untitled item'}`).join('\n') : '_No items_'}`)
    .join('\n\n');
}

/** The record's description as blocks: Trello's description, then each checklist as a task list. */
export function bodyBlocks(card: TrCard, checklists: TrChecklist[]): ReturnType<typeof markdownToBlocks> {
  const desc = typeof card['desc'] === 'string' ? card['desc'].trim() : '';
  const lists = checklists.length ? checklistMarkdown(checklists) : '';
  const md = [desc, lists].filter(Boolean).join('\n\n');
  return md ? markdownToBlocks(md) : [];
}

export const titleOf = (card: TrCard): string => clip((card.name ?? '').trim(), 500) || 'Untitled';

// ───── what is never imported (said in every preview and report) ─────

export const NOT_IMPORTED: Array<{ what: string; why: string }> = [
  { what: 'Card covers, stickers and the board background', why: 'They are decoration; StoryOS cards have no cover.' },
  { what: 'Power-Up data (Calendar, Voting, Card Repeater, Map and any other Power-Up)', why: 'A Power-Up keeps its data in its own format; only the standard card data and custom fields come across.' },
  { what: 'Votes', why: 'Voting is a Power-Up and its data is not part of the card.' },
  { what: 'Automation (Butler rules, buttons and scheduled commands)', why: 'Their logic does not translate; recreate them as StoryOS automations.' },
  { what: 'Board views (Calendar, Timeline, Table, Dashboard, Map), saved filters and card sort order inside a list', why: 'Only the data is imported: views are recreated in StoryOS, and a card\'s position inside its list is not carried.' },
  { what: 'Card and board templates, and board collections (Star and Workspace views)', why: 'They hold no card data.' },
  { what: 'Card activity history, comment edits and reactions, and mentions', why: 'In StoryOS the person who runs the import is the creator and history starts at the import; only the text, author and date of a comment come across.' },
  { what: 'Card watchers and notifications', why: 'Nobody is subscribed on the person\'s behalf.' },
  { what: 'Board and Workspace permissions, members\' roles and board invitations', why: 'Access is set in StoryOS; nobody is invited.' },
  { what: 'Card locations and map data', why: 'StoryOS cards have no location.' },
  { what: 'Attachments that are links to other services (Drive, Dropbox, a web page, another Trello card)', why: 'They are kept as links in "Link attachments", not downloaded: only files uploaded to Trello are copied.' },
  { what: 'Custom fields of a type the importer does not know', why: 'They are named in the report and not imported (Trello adds field types without notice).' },
  { what: 'Archived boards, and archived cards and lists unless the import was told to bring them', why: 'The archived option is off by default.' },
];
