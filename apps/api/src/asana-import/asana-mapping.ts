import { markdownToBlocks } from '@storyos/schemas/markdown';
import type { PaletteColor, StateCategory } from '@storyos/schemas';
import { isRecord } from './asana-types';
import type { AsCustomFieldDef, AsPerson, AsTask } from './asana-types';

/**
 * Ticket #1505 - THE ONE PLACE that says what Asana's things become in StoryOS (the same discipline as the ClickUp mapping). Everything else
 * in the importer asks `builtInFields` / `planCustomFields`; nothing re-decides a type somewhere else. The tables are DATA: a recording of
 * real Asana answers can change what flows INTO them, and the person editing them changes a row, never the flow.
 *
 * THE DECISIONS (each is a sentence the preview shows, so a surprise is never found afterwards):
 *  - A thing with a StoryOS equivalent becomes that field, editable.                                                       `how: 'native'`
 *  - A formula custom field is COMPUTED in Asana; its values come across ONCE as plain data and the report says so.         `how: 'static_copy'`
 *  - People (assignee, a people field) match an EXISTING member by email; nobody is ever invited.                          `how: 'collaborator'`
 *  - Files are FETCHED and stored, never linked.                                                                            `how: 'attachment'`
 *  - Anything with no honest equivalent (a reference field, an unknown type) is NOT imported and listed by name.            `how: 'dropped'`
 *  - A section is a Status option, in Asana's order. Asana gives a section no meaning, so every section is "in progress" and nothing is
 *    guessed from its name; "Completed" is its own checkbox.
 */
export type FieldHow = 'native' | 'static_copy' | 'collaborator' | 'attachment' | 'dropped';
export type StoryFieldType = 'text' | 'number' | 'checkbox' | 'date' | 'select' | 'multi_select' | 'workflow' | 'url' | 'user' | 'attachment';

export interface PlannedOption {
  label: string;
  color: PaletteColor;
  category?: StateCategory;
}

export interface ConvertEnv {
  optionIds?: Map<string, string>;
  /** The member's user id for an Asana person, or null. Records the person for the report. */
  member?: (person: AsPerson) => string | null;
}

export interface Converted {
  /** `undefined`: write nothing. `null`: the cell is empty, so clear the value. */
  value?: unknown;
  warning?: string;
}
export type ValueConverter = (raw: unknown, env: ConvertEnv) => Converted;

export interface FieldPlan {
  /** Stable within a project: `status`, `assignee`, `cf:<custom field gid>`. */
  key: string;
  label: string;
  /** What it is in Asana's words, for the report. */
  source: string;
  how: FieldHow;
  type?: StoryFieldType;
  config: Record<string, unknown>;
  options?: PlannedOption[];
  /** Options this task needs that the field may not have yet (tags): added as they are seen. */
  optionsFor?: (task: AsTask) => PlannedOption[];
  description?: string;
  read: (task: AsTask) => unknown;
  convert?: ValueConverter;
  mappedTo: string;
  lost?: string;
}

// ───── colours ─────

/** Asana names its colours (`dark-pink`, `blue-green`, `none`). The HUE is kept; none is grey. */
const COLOR_BY_NAME: Record<string, PaletteColor> = {
  red: 'red', 'red-orange': 'orange', orange: 'orange', 'yellow-orange': 'gold', yellow: 'gold', 'yellow-green': 'lime', green: 'green', 'blue-green': 'teal', aqua: 'cyan',
  blue: 'blue', indigo: 'indigo', purple: 'purple', magenta: 'magenta', 'hot-pink': 'pink', pink: 'pink', 'cool-gray': 'gray', 'warm-gray': 'gray', none: 'gray',
  brown: 'orange', teal: 'teal',
};
export function paletteColorForAsana(name: unknown): PaletteColor {
  if (typeof name !== 'string') return 'gray';
  const base = name.trim().toLowerCase().replace(/^(dark|light)-/, '');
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

/** An Asana date (`2026-12-24`) or timestamp as a Date, or null. */
export function asanaDate(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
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
const toCheckbox: ValueConverter = (raw) => ({ value: raw === true });
const toDay: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = asanaDate(raw);
  return d ? { value: (typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : d.toISOString().slice(0, 10)) } : { value: null, warning: 'not a date' };
};
const toDateTime: ValueConverter = (raw) => {
  if (raw === undefined) return { value: undefined };
  if (isEmpty(raw)) return { value: null };
  const d = asanaDate(raw);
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
    const name = typeof item === 'string' ? item : isRecord(item) && typeof item['name'] === 'string' ? item['name'] : null;
    const id = name === null ? undefined : env.optionIds?.get(name);
    if (id) ids.push(id);
    else missing.push(name ?? '?');
  }
  return { value: [...new Set(ids)], ...(missing.length ? { warning: `option(s) not in the field's options: ${missing.map((m) => clip(m, 40)).join(', ')}` } : {}) };
};
const toUsers = (multi: boolean): ValueConverter => (raw, env) => {
  if (raw === undefined) return { value: undefined };
  const people = (Array.isArray(raw) ? raw : isEmpty(raw) ? [] : [raw]).filter(isRecord) as AsPerson[];
  const matched: string[] = [];
  for (const p of people) {
    const id = env.member?.(p) ?? null;
    if (id) matched.push(id);
  }
  const unique = [...new Set(matched)];
  return { value: multi ? unique : (unique[0] ?? null) };
};
const toStaticText: ValueConverter = (raw) => (raw === undefined ? { value: undefined } : isEmpty(raw) ? { value: null } : { value: clip(String(raw), 20000) });

// ───── the built-in task properties ─────

/** One project's own section options, in Asana's order. */
export const sectionOption = (name: string): PlannedOption => ({ label: clip(name.trim() || 'Untitled section', 100), color: 'gray', category: 'started' });

/** The membership of a task in ONE project: its section there. */
export const membershipOf = (task: AsTask, projectGid: string): { sectionName: string | null } | null => {
  const ms = Array.isArray(task['memberships']) ? task['memberships'] : [];
  for (const m of ms) {
    if (isRecord(m) && isRecord(m['project']) && m['project']['gid'] === projectGid) {
      return { sectionName: isRecord(m['section']) && typeof m['section']['name'] === 'string' ? m['section']['name'] : null };
    }
  }
  return null;
};

/** The projects (gids) a task is in, in the order Asana lists them. */
export const projectGidsOf = (task: AsTask): string[] =>
  (Array.isArray(task['memberships']) ? task['memberships'] : []).flatMap((m) => (isRecord(m) && isRecord(m['project']) && typeof m['project']['gid'] === 'string' ? [m['project']['gid']] : []));

/** Fields a StoryOS task database gets for ONE project, in order. `sections` are the project's own, in Asana's order. */
export function builtInFields(projectGid: string, sections: string[]): FieldPlan[] {
  const statusOptions = sections.map(sectionOption);
  const sectionOf = (t: AsTask) => membershipOf(t, projectGid)?.sectionName ?? null;
  return [
    {
      key: 'status', label: 'Status', source: 'section', how: 'native', type: 'workflow', config: {}, options: statusOptions,
      optionsFor: (t) => { const n = sectionOf(t); return n ? [sectionOption(n)] : []; },
      read: (t) => (Array.isArray(t['memberships']) ? sectionOf(t) : undefined), convert: toSelectName,
      mappedTo: `workflow field "Status" with the project's own ${statusOptions.length} sections in Asana's order (Asana gives a section no meaning, so each counts as "in progress"; nothing is guessed from a name)`,
    },
    {
      key: 'completed', label: 'Completed', source: 'task completed', how: 'native', type: 'checkbox', config: {}, read: (t) => t['completed'], convert: toCheckbox,
      mappedTo: 'checkbox field "Completed"',
    },
    {
      key: 'completed_at', label: 'Completed at', source: 'task completed_at', how: 'native', type: 'date', config: { include_time: true }, read: (t) => t['completed_at'], convert: toDateTime,
      mappedTo: 'date field "Completed at" (with time, UTC)',
    },
    {
      key: 'assignee', label: 'Assignee', source: 'task assignee', how: 'collaborator', type: 'user', config: { multi: false }, read: (t) => t['assignee'], convert: toUsers(false),
      mappedTo: 'people field "Assignee" (matched to existing members by email; nobody is invited)',
    },
    {
      key: 'tags', label: 'Tags', source: 'task tags', how: 'native', type: 'multi_select', config: {}, options: [],
      optionsFor: (t) => (Array.isArray(t['tags']) ? t['tags'] : []).filter(isRecord).flatMap((g) => (typeof g['name'] === 'string' && g['name'].trim() ? [{ label: clip(g['name'], 100), color: paletteColorForAsana(g['color']) }] : [])),
      read: (t) => (Array.isArray(t['tags']) ? t['tags'] : t['tags'] === undefined ? undefined : []), convert: toMultiNames,
      mappedTo: 'multi-select field "Tags" (made as the tags are met; colours kept by hue)',
    },
    {
      key: 'start_on', label: 'Start date', source: 'task start_on', how: 'native', type: 'date', config: { include_time: false }, read: (t) => t['start_on'], convert: toDay,
      mappedTo: 'date field "Start date"',
    },
    {
      key: 'due_on', label: 'Due date', source: 'task due_on', how: 'native', type: 'date', config: { include_time: false }, read: (t) => t['due_on'], convert: toDay,
      mappedTo: 'date field "Due date"', lost: 'A due date with a time of day comes across as the day only.',
    },
    {
      key: 'other_sections', label: 'Sections in other projects', source: 'task memberships', how: 'native', type: 'text', config: {},
      read: (t) => {
        if (!Array.isArray(t['memberships'])) return undefined;
        const lines = (t['memberships'] as unknown[]).filter(isRecord).flatMap((m) => {
          const p = isRecord(m['project']) ? m['project'] : null;
          if (!p || p['gid'] === projectGid) return [];
          const s = isRecord(m['section']) && typeof m['section']['name'] === 'string' ? m['section']['name'] : null;
          return [`${typeof p['name'] === 'string' ? p['name'] : 'Another project'}${s ? `: ${s}` : ''}`];
        });
        return lines.length ? lines.join('; ') : null;
      },
      convert: toText, mappedTo: 'text field "Sections in other projects" (a task in several projects keeps only its first project\'s section as Status; the others\' sections are written here)',
    },
    { key: 'url', label: 'Asana link', source: 'task permalink', how: 'native', type: 'url', config: {}, read: (t) => t['permalink_url'], convert: toUrl, mappedTo: 'link field "Asana link"' },
    {
      key: 'attachments', label: 'Attachments', source: 'task attachments', how: 'attachment', type: 'attachment', config: {}, read: () => undefined,
      mappedTo: 'file field "Attachments" (every Asana-hosted file is downloaded and stored in StoryOS; the Asana addresses are never kept)',
    },
  ];
}

// ───── custom fields ─────

const plannedOptionsOf = (d: AsCustomFieldDef): PlannedOption[] => {
  const seen = new Set<string>();
  const out: PlannedOption[] = [];
  for (const o of d.enum_options) {
    if (o.enabled === false || seen.has(o.name)) continue;
    seen.add(o.name);
    out.push({ label: clip(o.name, 100), color: paletteColorForAsana(o.color) });
  }
  return out;
};

/** The entry of a task's `custom_fields` for one custom field gid, or undefined when the task does not carry the list at all. */
const entryOf = (gid: string) => (t: AsTask): Record<string, unknown> | undefined | null => {
  const list = t['custom_fields'];
  if (!Array.isArray(list)) return undefined;
  return list.filter(isRecord).find((c) => c['gid'] === gid) ?? null;
};
const cfRead = (gid: string, pick: (e: Record<string, unknown>) => unknown) => (t: AsTask): unknown => {
  const e = entryOf(gid)(t);
  if (e === undefined) return undefined;
  return e === null ? null : pick(e);
};

const source = (d: AsCustomFieldDef) => `custom field (${d.resource_subtype}${d.is_formula_field ? ', formula' : ''})`;
const dropped = (d: AsCustomFieldDef, why: string): FieldPlan => ({ key: `cf:${d.gid}`, label: d.name, source: source(d), how: 'dropped', config: {}, read: () => undefined, mappedTo: 'not imported', lost: why });
const native = (d: AsCustomFieldDef, type: StoryFieldType, config: Record<string, unknown>, read: FieldPlan['read'], convert: ValueConverter, mappedTo: string, extra: Partial<FieldPlan> = {}): FieldPlan => ({
  key: `cf:${d.gid}`, label: d.name, source: source(d), how: 'native', type, config, read, convert, mappedTo, ...(d.description ? { description: d.description.slice(0, 200) } : {}), ...extra,
});

const dateEntry = (e: Record<string, unknown>): unknown => {
  const v = e['date_value'];
  if (v === null || v === undefined) return null;
  return isRecord(v) ? (v['date'] ?? v['date_time'] ?? null) : v;
};

/** Asana custom field type (`resource_subtype`) to what it becomes. A type nobody listed is DROPPED AND REPORTED, never guessed at. */
export const CUSTOM_FIELD_TYPES: Record<string, (d: AsCustomFieldDef) => FieldPlan> = {
  text: (d) => (d.id_prefix
    ? native(d, 'text', {}, cfRead(d.gid, (e) => e['display_value'] ?? e['text_value']), toStaticText, `text field "${d.name}" (a custom ID, copied as the text Asana shows)`, { lost: 'A custom ID is generated by Asana; here it is plain text and new tasks do not get one.' })
    : native(d, 'text', { multiline: true }, cfRead(d.gid, (e) => e['text_value']), toText, `text field "${d.name}"`)),
  number: (d) => (d.is_formula_field
    ? { key: `cf:${d.gid}`, label: d.name, source: source(d), how: 'static_copy', type: 'number', config: { precision: 2 }, description: 'Copied from Asana as plain values: it does not recalculate here.', read: cfRead(d.gid, (e) => e['number_value']), convert: toNumber, mappedTo: `number field "${d.name}" (static copy, a formula)`, lost: 'A formula is not recalculated in StoryOS: its values are copied once as plain data.' }
    : native(d, 'number', { ...(typeof d.precision === 'number' && d.precision >= 0 && d.precision <= 10 ? { precision: d.precision } : {}), ...(d.format === 'currency' && d.currency_code && /^[A-Z]{3}$/.test(d.currency_code) ? { format: 'currency', currency_code: d.currency_code } : {}) },
      cfRead(d.gid, (e) => e['number_value']), toNumber, `number field "${d.name}"${d.format === 'currency' && d.currency_code ? ` shown as ${d.currency_code}` : ''}`)),
  enum: (d) => native(d, 'select', {}, cfRead(d.gid, (e) => (isRecord(e['enum_value']) ? e['enum_value']['name'] : null)), toSelectName, `select field "${d.name}" (${plannedOptionsOf(d).length} options, resolved by name; colours kept by hue)`, { options: plannedOptionsOf(d) }),
  multi_enum: (d) => native(d, 'multi_select', {}, cfRead(d.gid, (e) => e['multi_enum_values']), toMultiNames, `multi-select field "${d.name}" (${plannedOptionsOf(d).length} options, resolved by name; colours kept by hue)`, { options: plannedOptionsOf(d) }),
  date: (d) => native(d, 'date', { include_time: false }, cfRead(d.gid, dateEntry), toDay, `date field "${d.name}"`, { lost: 'A time of day on the date is not carried over: the date only.' }),
  people: (d) => ({ key: `cf:${d.gid}`, label: d.name, source: source(d), how: 'collaborator', type: 'user', config: { multi: true }, read: cfRead(d.gid, (e) => e['people_value']), convert: toUsers(true), mappedTo: `people field "${d.name}" (matched to existing members by email; nobody is invited)` }),
  reference: (d) => dropped(d, 'A reference field points at tasks, projects, portfolios or goals; the links cannot be made reliably, so it is not imported.'),
};

export function planCustomFields(defs: AsCustomFieldDef[]): FieldPlan[] {
  return defs.map((d) => {
    const decide = CUSTOM_FIELD_TYPES[d.resource_subtype];
    return decide ? decide(d) : dropped(d, `The field type "${clip(d.resource_subtype, 40)}" is not supported by the importer yet, so the field is not imported.`);
  });
}

export const SCALAR_DESTINATIONS = new Set<string>(['text', 'number', 'checkbox', 'date', 'select', 'multi_select', 'workflow', 'url', 'user']);

// ───── task text ─────

/** The record's description as blocks: Asana's plain-text notes. */
export function descriptionBlocks(task: AsTask): ReturnType<typeof markdownToBlocks> {
  const notes = typeof task['notes'] === 'string' ? task['notes'].trim() : '';
  return notes ? markdownToBlocks(notes) : [];
}

export const titleOf = (task: AsTask): string => clip((task.name ?? '').trim(), 500) || 'Untitled';

/** The names of the custom fields a task carries that its home project does not declare (their values are not written). */
export function foreignCustomFields(task: AsTask, declared: ReadonlySet<string>): string[] {
  return (Array.isArray(task['custom_fields']) ? task['custom_fields'] : []).filter(isRecord).flatMap((c) => (typeof c['gid'] === 'string' && !declared.has(c['gid']) && !isEmpty(c['display_value']) ? [typeof c['name'] === 'string' ? c['name'] : c['gid']] : []));
}

// ───── what is never imported (said in every preview and report) ─────

export const NOT_IMPORTED: Array<{ what: string; why: string }> = [
  { what: 'Portfolios', why: 'They sit above projects and hold no task data; the projects in them come across on their own.' },
  { what: 'Goals and Objectives & key results', why: 'They are outside the project > task hierarchy.' },
  { what: 'Forms', why: 'A form is an intake setup in Asana; recreate it as a StoryOS form.' },
  { what: 'Rules and automations', why: 'Their logic does not translate; recreate them as StoryOS automations.' },
  { what: 'Timeline, Gantt, Calendar, Board and Workflow views, saved filters and sorts', why: 'Only the data is imported: views are recreated in StoryOS.' },
  { what: 'Milestone and approval task types', why: 'They come across as ordinary tasks; an approval\'s approval status is not carried.' },
  { what: 'Time tracking entries and estimates', why: 'StoryOS has no equivalent that keeps who tracked what and when.' },
  { what: 'Followers (collaborators), likes and hearts, and the activity history', why: 'In StoryOS the person who runs the import is the creator, and history starts at the import.' },
  { what: 'Task and project templates, project status updates, briefs and messages', why: 'They hold no task data.' },
  { what: 'Reference custom fields, and custom fields on a task that its home project does not declare', why: 'Their links or values have no honest place in a task database.' },
  { what: 'Archived projects, and archived or deleted tasks', why: 'Asana does not return them unless asked; the importer does not ask.' },
  { what: 'Files kept at Dropbox, Google Drive, OneDrive, Box, Vimeo or any other link', why: 'Only files Asana hosts itself are copied; an external link is listed in the report, not fetched.' },
  { what: 'Comment attachments, reactions and edits, and system activity stories', why: 'Only the text, author and date of a comment come across.' },
  { what: 'Project colour and icon, and sharing and permissions', why: 'Access is set in StoryOS.' },
];
