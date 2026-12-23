import { UnprocessableEntityException } from '@nestjs/common';
import { SQL, sql } from 'drizzle-orm';
import type { FieldDef, FilterNode, FilterOp, RelativeDateRange } from '@storyos/schemas';
import { resolveSampleDate, STATE_CATEGORIES, SYSTEM_FIELD_BY_API_NAME, SYSTEM_FIELD_TYPES } from '@storyos/schemas';
import { isPickOneOp } from './rollup-pick-one';
import { recordLinks, records, user } from '../db/schema';

/**
 * The filter-AST → SQL compiler (ADR-0002). Everything is parameterized;
 * field references are resolved against live FieldDefs BEFORE compilation,
 * so no user input ever reaches SQL as an identifier.
 *
 * This module and RecordsService are the storage seam — query logic lives
 * here and nowhere else.
 */

export interface CompilerContext {
  defs: Map<string, FieldDef>; // by api_name
  currentUserId: string;
  /**
   * #881 — for a NARROWED caller (a guest, which includes a token bound to specific spaces or
   * databases): per relation FIELD id, which linked records a filter may see. 'none' = the caller
   * can read nothing on the far side, so a filter behaves as though the field had no links at all;
   * a list = only links to those records exist for the purpose of this query. Absent = the caller
   * sees every link (admin, member, a guest with a database grant on the target).
   *
   * The point is that `has [id]` must not confirm or deny a link to a record the caller cannot
   * read: against a hidden id it must answer exactly what it answers for an id that does not exist.
   */
  linkScope?: Map<string, 'none' | string[]>;
  /**
   * #884 — for a caller who sees the LOCAL title of this database: the SQL expression to match, sort and test emptiness
   * against INSTEAD of `records.title`. The stored title contains another database's data; a filter, `q` or sort over it
   * would be an oracle for text the caller cannot read, even with the rendered title redacted.
   */
  titleExpr?: SQL;
}

const err = (message: string) => new UnprocessableEntityException(message);

/**
 * Ticket #1479 — ONE identifier to filter on.
 *
 * A database that carries an identifier prefix (ticket #1363) answers to `<PREFIX>-<number>` for every record, derived from the record's
 * own number. A database imported from Linear ALSO has an ordinary text field named `identifier` that the import filled with the same
 * string — and that StoryOS-created records never had. A filter on `identifier` therefore found the imported records and silently
 * missed every new one.
 *
 * So the text field NAMED `identifier` resolves to the built-in value whenever the database has a prefix: it is marked on the defs
 * (never persisted, like `config.multi`). The stored text is not consulted, so a record whose stored text disagrees with its number
 * answers by its NUMBER — the one value that cannot drift. Without a prefix it is an ordinary text field again and nothing changes.
 *
 * Deliberately NOT a virtual field for databases that have no `identifier` field: saved views, personal filters and the web field
 * picker all read the stored fields, so a name only the query endpoint understood would be a filter the app cannot offer or keep.
 * Those databases filter on `number` (ISSUE-5921 is number 5921), and the unknown-field error below says so.
 */
export const IDENTIFIER_FILTER_FIELD = 'identifier';
const BUILTIN_IDENTIFIER_KEY = '__builtin_identifier_prefix';

export function builtinIdentifierPrefix(def: FieldDef): string | null {
  const prefix = def.type === 'text' && def.api_name === IDENTIFIER_FILTER_FIELD ? def.config[BUILTIN_IDENTIFIER_KEY] : undefined;
  return typeof prefix === 'string' && prefix !== '' ? prefix : null;
}

/** Marks the text field named `identifier` (if any) of a prefixed database, IN PLACE (callers key a WeakMap by the array). */
export function markBuiltinIdentifier(defs: FieldDef[], prefix: string | null): FieldDef[] {
  if (!prefix) return defs;
  for (const def of defs) {
    if (def.type === 'text' && def.api_name === IDENTIFIER_FILTER_FIELD) def.config = { ...def.config, [BUILTIN_IDENTIFIER_KEY]: prefix };
  }
  return defs;
}

/** The SQL value of the built-in identifier: `ISSUE-5921`, NULL for a record with no number yet. */
function builtinIdentifierExpr(prefix: string): SQL {
  return sql`(${prefix}::text || '-' || ${records.number}::text)`;
}

/**
 * #590 — the counterpart to the system-field op error at line ~162: names
 * BOTH the field and its full allowed-op set, not just the rejected op and
 * the type. `allowed` is each branch's actual accepted set (including
 * is_empty/not_empty, which the generic presence check above the switch in
 * `compileCondition` already accepts for every type reaching these branches)
 * so a caller learns what WOULD work without a second `describe_database` call.
 */
function opErr(def: FieldDef, op: FilterOp, allowed: readonly FilterOp[]): never {
  throw err(`op "${op}" not valid for field "${def.api_name}" (allowed: ${allowed.join(', ')})`);
}

const CHECKBOX_OPS: readonly FilterOp[] = ['eq', 'neq', 'is_empty', 'not_empty'];
const TEXTISH_OPS: readonly FilterOp[] = ['eq', 'neq', 'contains', 'not_contains', 'is_empty', 'not_empty'];
const NUMBER_OPS: readonly FilterOp[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'is_empty', 'not_empty'];
const DATE_FIELD_OPS: readonly FilterOp[] = ['eq', 'neq', 'before', 'after', 'within', 'is_empty', 'not_empty'];
const ID_SET_SCALAR_OPS: readonly FilterOp[] = ['eq', 'neq', 'has', 'has_none', 'is_empty', 'not_empty'];
const ID_SET_ARRAY_OPS: readonly FilterOp[] = ['has', 'has_none', 'is_empty', 'not_empty'];
const RELATION_OPS: readonly FilterOp[] = ['has', 'has_none', 'is_empty', 'not_empty'];

export function compileFilter(node: FilterNode, ctx: CompilerContext): SQL {
  if ('and' in node) {
    return joinNodes(node.and.map((n) => compileFilter(n, ctx)), sql` AND `);
  }
  if ('or' in node) {
    return joinNodes(node.or.map((n) => compileFilter(n, ctx)), sql` OR `);
  }
  return compileCondition(node.field, node.op, node.value, ctx);
}

function joinNodes(parts: SQL[], separator: SQL): SQL {
  const joined = sql.join(parts, separator);
  return sql`(${joined})`;
}

/**
 * MN-295: every field api_name referenced anywhere in a filter tree — used by
 * a filtered rollup's invalidation check (RecordsService.invalidateRollupsForChange)
 * to decide whether a related record's changed field could flip the filter's
 * result for it, not just to compile SQL.
 */
export function filterReferencedFields(node: FilterNode): Set<string> {
  const names = new Set<string>();
  const walk = (n: FilterNode) => {
    if ('and' in n) return n.and.forEach(walk);
    if ('or' in n) return n.or.forEach(walk);
    names.add(n.field);
  };
  walk(node);
  return names;
}

/** Typed value expression for a field, extracted from the JSONB values column. */
function fieldExpr(def: FieldDef): SQL {
  if (def.type === 'id') return sql`${records.number}`;
  if (def.type === 'title') return sql`${records.title}`;
  if (def.type === 'created_at') return sql`${records.createdAt}`;
  if (def.type === 'updated_at') return sql`${records.updatedAt}`;
  if (def.type === 'created_by') return sql`${records.createdBy}`;
  if (def.type === 'updated_by') return sql`${records.updatedBy}`;
  if (def.type === 'number') return sql`((${records.values}->>${def.id})::numeric)`;
  if (def.type === 'checkbox') return sql`((${records.values}->>${def.id})::boolean)`;
  // MN-260: formula fields have nothing in `values` (never client-writable) —
  // their materialized sort value lives in the separate computed_values column,
  // written by RecordsService.materializeFormulas on the record's own write.
  // Cast by result_type same as a normal field of that type; text/date compare
  // correctly as plain text (ISO dates sort lexicographically).
  if (def.type === 'formula') {
    const resultType = def.config['result_type'];
    if (resultType === 'number') return sql`((${records.computedValues}->>${def.id})::numeric)`;
    if (resultType === 'checkbox') return sql`((${records.computedValues}->>${def.id})::boolean)`;
    return sql`(${records.computedValues}->>${def.id})`;
  }
  // MN-267: rollup fields have nothing in `values` either — every op (count,
  // sum, avg, min, max) is numeric, so unlike formula there's no result_type
  // branch needed. Materialized by RecordsService.recomputeRollupsForRelationField,
  // invalidated on the related record's/relation's change (RollupInvalidationSubscriber).
  // #300: a first/last rollup returns whatever the SHOWN field holds — text, a
  // date, a number, or the winning record's title when it resolves to a chip —
  // so unlike count/sum/avg/min/max it cannot share the numeric cast. The type
  // is recorded on the field's config at create time (pickOneValueType),
  // mirroring formula's result_type. Absent (a field created before #300) it
  // reads as text, which is the safe default: every value serializes to text,
  // and text ordering is wrong only for numbers, which is still strictly better
  // than the 422 these fields used to return.
  if (def.type === 'rollup' && isPickOneOp(def.config['op'])) {
    const valueType = def.config['value_type'];
    if (valueType === 'number') return sql`((${records.computedValues}->>${def.id})::numeric)`;
    if (valueType === 'checkbox') return sql`((${records.computedValues}->>${def.id})::boolean)`;
    return sql`(${records.computedValues}->>${def.id})`;
  }
  if (def.type === 'rollup') return sql`((${records.computedValues}->>${def.id})::numeric)`;
  // #571 — an AI field's value (free text or a chosen label) lives in
  // computed_values too, materialized by the ai_field_recompute job
  // executor. Always text: neither output shape is ever numeric/boolean.
  if (def.type === 'ai') return sql`(${records.computedValues}->>${def.id})`;
  // #657 — sortable ONLY when validateSorts() already refused the multi-
  // valued case (config['multi'], set by RecordsService.fieldDefs from the
  // relation's own cardinality+side), so exactly zero or one linked record
  // can ever match here — no ordering-among-many decision to make, unlike a
  // pick-one rollup. Same myCol/otherCol convention as compileRelation's own
  // EXISTS query, just resolving to the linked record's TITLE instead of a
  // membership check.
  if (def.type === 'relation') {
    const relationId = def.config['relation_id'] as string;
    const side = (def.config['side'] as 'a' | 'b' | undefined) ?? 'a';
    // Plain SQL aliasing (`records lnk`) rather than drizzle-orm's alias() —
    // interpolating an alias()'d table object into a raw `sql` template
    // renders only its bare identifier, with no `AS` linkage back to the
    // real `records` table, which Postgres then reads as "relation
    // sort_..._linked_record does not exist". `myCol`/`otherCol` are one of
    // two hardcoded literals (never user input), so sql.raw() here is the
    // same safety class as every other literal column name in this file.
    const myCol = side === 'a' ? 'from_record_id' : 'to_record_id';
    const otherCol = side === 'a' ? 'to_record_id' : 'from_record_id';
    return sql`(SELECT lnk.title FROM ${recordLinks} rl JOIN ${records} lnk ON lnk.id = rl.${sql.raw(otherCol)} WHERE rl.relation_id = ${relationId} AND rl.${sql.raw(myCol)} = ${records.id} AND lnk.deleted_at IS NULL LIMIT 1)`;
  }
  return sql`(${records.values}->>${def.id})`;
}

function presentExpr(def: FieldDef): SQL {
  // #300: rollup and formula values live in computed_values, never in `values` —
  // asking `values ? id` for them answered "empty" for every row, which made
  // is_empty match everything and not_empty match nothing. Only reachable now
  // that pick-one rollups are filterable at all.
  if (def.type === 'rollup' || def.type === 'formula' || def.type === 'ai') {
    return sql`(${records.computedValues} ? ${def.id} AND ${records.computedValues}->${def.id} <> 'null'::jsonb)`;
  }
  if (def.type === 'id') return sql`(${records.number} IS NOT NULL)`;
  if (def.type === 'title') return sql`(${records.title} <> '')`;
  if (def.type === 'created_at' || def.type === 'updated_at') return sql`TRUE`;
  if (def.type === 'created_by') return sql`(${records.createdBy} IS NOT NULL)`;
  if (def.type === 'updated_by') return sql`(${records.updatedBy} IS NOT NULL)`;
  if (
    def.type === 'multi_select' ||
    // #391 — "posts with no cover image" is the ticket's headline filter, and an
    // attachment field that has been emptied leaves an EMPTY ARRAY behind rather
    // than a missing key. Without this it would read as present-but-empty and the
    // filter would answer nothing.
    def.type === 'attachment' ||
    (def.type === 'user' && def.config['multi'] === true)
  ) {
    return sql`(${records.values} ? ${def.id} AND jsonb_array_length(${records.values}->${def.id}) > 0)`;
  }
  return sql`(${records.values} ? ${def.id})`;
}

function compileCondition(fieldName: string, op: FilterOp, value: unknown, ctx: CompilerContext): SQL {
  const def = ctx.defs.get(fieldName);
  if (!def) {
    /*
     * #405 — name what DOES exist.
     *
     * An unknown field already refused rather than matching nothing, so this was
     * never the silent-zero bug the database case was. But half the time a miss
     * is a WORDING mismatch rather than a wrong belief, and a bare "unknown
     * field" leaves the caller — human or model — to guess again. Listing the
     * real names makes a near-miss recoverable in one step, exactly as
     * `resolveDatabase` already does for databases.
     *
     * Capped, because a wide database would otherwise put a hundred names into
     * an error message and bury the sentence that matters.
     */
    const known = [...ctx.defs.keys()].sort();
    const shown = known.slice(0, 25).join(', ');
    const more = known.length > 25 ? `, and ${known.length - 25} more` : '';
    // Ticket #1479 — "identifier" is a name people reach for (ISSUE-5921), and a bare unknown-field would not say why the one value they
    // can open a record by cannot be filtered here, or what to filter on instead.
    const hint =
      fieldName === IDENTIFIER_FILTER_FIELD
        ? ' A record\'s identifier is its database\'s identifier prefix and its number (ISSUE-5921 is number 5921): filter on "number". A database with no identifier prefix has no identifier.'
        : '';
    throw err(
      (known.length
        ? `unknown field "${fieldName}" in filter. Available fields: ${shown}${more}.`
        : `unknown field "${fieldName}" in filter.`) + hint,
    );
  }

  // #351: system fields advertise an exact op vocabulary in the registry. Reject an
  // unsupported op up front with a clear, registry-sourced error, so MCP and API
  // agree on precisely which ops each built-in column accepts. Gated on the field's
  // system TYPE (not just its name) so a user field that merely shares a name — a
  // database with its own `number` field — is never wrongly constrained.
  const systemSpec = SYSTEM_FIELD_TYPES.has(def.type)
    ? SYSTEM_FIELD_BY_API_NAME.get(def.api_name)
    : undefined;
  if (systemSpec && !systemSpec.filter_ops.includes(op)) {
    throw err(
      `op "${op}" not valid for system field "${def.api_name}" (allowed: ${systemSpec.filter_ops.join(', ')})`,
    );
  }

  if (def.type === 'relation') return compileRelation(def, op, value, ctx);

  // Ticket #1479 — the built-in identifier of a prefixed database (see IDENTIFIER_FILTER_FIELD). Text semantics, so eq is exact and
  // contains is case-insensitive, exactly as on the legacy text field it replaces. Every record of such a database has a number,
  // so it is never empty.
  const builtinPrefix = builtinIdentifierPrefix(def);
  if (builtinPrefix) {
    if (op === 'is_empty') return sql`(${records.number} IS NULL)`;
    if (op === 'not_empty') return sql`(${records.number} IS NOT NULL)`;
    return compileTextish(def, op, value, builtinIdentifierExpr(builtinPrefix));
  }

  if (def.type === 'title' && ctx.titleExpr) {
    if (op === 'is_empty') return sql`(${ctx.titleExpr} = '')`;
    if (op === 'not_empty') return sql`(${ctx.titleExpr} <> '')`;
  }
  if (op === 'is_empty') return sql`NOT ${presentExpr(def)}`;
  if (op === 'not_empty') return presentExpr(def);

  switch (def.type) {
    case 'title':
    case 'text':
    case 'url':
    case 'email':
      return compileTextish(def, op, value, def.type === 'title' ? ctx.titleExpr : undefined);
    case 'id':
    case 'number':
      return compileNumber(def, op, value);
    case 'checkbox': {
      if (op !== 'eq' && op !== 'neq') opErr(def, op, CHECKBOX_OPS);
      if (typeof value !== 'boolean') throw err('checkbox filters expect a boolean value');
      const expr = fieldExpr(def);
      // Missing key counts as false.
      const isTrue = sql`(COALESCE(${expr}, FALSE) = ${value})`;
      return op === 'eq' ? isTrue : sql`NOT ${isTrue}`;
    }
    case 'date':
    case 'created_at':
    case 'updated_at':
      return compileDate(def, op, value);
    // #172: a workflow value is a single option id — filtered exactly like select.
    case 'select':
    case 'workflow':
      if (op === 'category_is' || op === 'category_is_not') return compileCategory(def, op, value);
      return compileIdSet(def, op, value, ctx, 'scalar');
    case 'multi_select':
      if (op === 'category_is' || op === 'category_is_not') {
        throw err(`op "${op}" is not valid for multi_select field "${def.api_name}": a multi-select option has no state category (use has/has_none)`);
      }
      return compileIdSet(def, op, value, ctx, 'array');
    case 'created_by':
    case 'updated_by':
      return compileIdSet(def, op, value, ctx, 'scalar');
    case 'user':
      return compileIdSet(def, op, value, ctx, def.config['multi'] === true ? 'array' : 'scalar');
    /*
     * #391 — attachments filter on PRESENCE only.
     *
     * `is_empty` / `not_empty` fall through to `presentExpr` above, which is the
     * whole of what AC5 asks for ("posts with no cover"). Deliberately no eq/has
     * against an attachment id: nobody types a file uuid into a filter, and
     * offering an op that is unusable in practice is worse than not offering it —
     * the picker would show a control with nothing sensible to put in it.
     */
    case 'attachment':
      throw err(`field "${fieldName}" supports only is_empty / not_empty`);
    /*
     * #300: rollups are filterable now. Every rollup value is materialized into
     * computed_values — the numeric ops always were (MN-267), and pick-one is as
     * of this change — so there is a real stored column to compare against. It
     * simply had no case here and fell to the default below, which is why
     * "filter by Open Issues" answered "not supported" for a field the same
     * query could already SORT by.
     *
     * Dispatched on how the value is stored, not on the field type: fieldExpr
     * casts a pick-one by its config's value_type, and the comparator has to
     * agree with the cast or Postgres compares a numeric against a string.
     */
    /*
     * #300: a formula is filterable on the same terms it is sortable — its value
     * is materialized into computed_values. It had no case here either, so
     * "filter by Days Left" answered "not supported" for a column the same query
     * could sort by.
     *
     * A formula reaching a LOOKUP is still not materialized (nothing recomputes
     * a stored copy of one), and RecordsService rejects sorting by it. Filtering
     * it would match nothing at all, so it is left to the default refusal below
     * rather than silently returning an empty page.
     */
    case 'formula': {
      const resultType = def.config['result_type'];
      // An uncompiled formula has no stored value to compare — refuse it by the
      // same message as any other unsupported field rather than matching nothing.
      if (!def.config['ast']) throw err(`filters on "${def.type}" fields are not supported`);
      if (resultType === 'number') return compileNumber(def, op, value);
      if (resultType === 'checkbox') {
        if (op !== 'eq' && op !== 'neq') opErr(def, op, CHECKBOX_OPS);
        if (typeof value !== 'boolean') throw err('checkbox filters expect a boolean value');
        return op === 'eq' ? sql`${fieldExpr(def)} = ${value}` : sql`${fieldExpr(def)} IS DISTINCT FROM ${value}`;
      }
      if (resultType === 'date') return compileDate(def, op, value);
      return compileTextish(def, op, value);
    }
    case 'rollup': {
      const valueType = isPickOneOp(def.config['op']) ? def.config['value_type'] : 'number';
      if (valueType === 'number') return compileNumber(def, op, value);
      if (valueType === 'checkbox') {
        if (op !== 'eq' && op !== 'neq') opErr(def, op, CHECKBOX_OPS);
        if (typeof value !== 'boolean') throw err('checkbox filters expect a boolean value');
        return op === 'eq' ? sql`${fieldExpr(def)} = ${value}` : sql`${fieldExpr(def)} IS DISTINCT FROM ${value}`;
      }
      if (valueType === 'date') return compileDate(def, op, value);
      return compileTextish(def, op, value);
    }
    // #571 — always text (free text or a chosen label); no result-type branch
    // needed, unlike formula/rollup.
    case 'ai':
      return compileTextish(def, op, value);
    default:
      throw err(`filters on "${def.type}" fields are not supported`);
  }
}

function compileTextish(def: FieldDef, op: FilterOp, value: unknown, exprOverride?: SQL): SQL {
  if (typeof value !== 'string') throw err(`op "${op}" on "${def.api_name}" expects a string value`);
  const expr = exprOverride ?? fieldExpr(def);
  switch (op) {
    case 'eq':
      return sql`(${expr} = ${value})`;
    case 'neq':
      return sql`(${expr} IS DISTINCT FROM ${value})`;
    case 'contains':
      return sql`(${expr} ILIKE ${'%' + escapeLike(value) + '%'})`;
    // #429 — the negation people reach for first ("everything that isn't a
    // Tyron ticket"). COALESCE'd to '' rather than a bare `NOT (expr ILIKE …)`:
    // ILIKE against a NULL expr evaluates to NULL, and `NOT NULL` is NULL too
    // (excluded by WHERE), which would silently drop every record with the
    // field unset — exactly the rows "does not contain X" should include.
    case 'not_contains':
      return sql`(COALESCE(${expr}, '') NOT ILIKE ${'%' + escapeLike(value) + '%'})`;
    default:
      opErr(def, op, TEXTISH_OPS);
  }
}

function compileNumber(def: FieldDef, op: FilterOp, value: unknown): SQL {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw err(`op "${op}" on "${def.api_name}" expects a number value`);
  }
  const expr = fieldExpr(def);
  switch (op) {
    case 'eq':
      return sql`(${expr} = ${value})`;
    case 'neq':
      return sql`(${expr} IS DISTINCT FROM ${value})`;
    case 'gt':
      return sql`(${expr} > ${value})`;
    case 'gte':
      return sql`(${expr} >= ${value})`;
    case 'lt':
      return sql`(${expr} < ${value})`;
    case 'lte':
      return sql`(${expr} <= ${value})`;
    default:
      opErr(def, op, NUMBER_OPS);
  }
}

/**
 * #488 — every window here is half-open [from, to) and spans EXACTLY the number
 * of days its name claims.
 *
 * #523 — `last_7_days` and `next_7_days` (and `next_30_days`) are NOT symmetric
 * around today: `last_N_days` is inclusive of today (today-(N-1) .. today,
 * "the week so far"), while `next_N_days` is EXCLUSIVE of today (today+1 ..
 * today+N, "what's coming"). #488 made both windows exactly N days long but
 * left them both including today, so a record dated today matched BOTH — two
 * people looking at "last 7 days" and "next 7 days" side by side would each
 * reasonably believe the other didn't cover it. `today` already exists as its
 * own single-day filter, so a `next` window claiming it too was the anomaly;
 * `last` keeping it is deliberate and unchanged; this decision applies once to
 * every `next_N_days` variant, not per N.
 *
 * They were off by one before #488: last_7_days was dayRange(-7, 1) and
 * next_7_days dayRange(0, 8) — eight days each — and next_30_days was 31.
 * Nobody counts the days a "next 7 days" view returns, which is the entire
 * reason for using it instead of a manual range, so the error was invisible
 * and inherited by every count, automation condition and screenshot
 * downstream of it.
 */
const RELATIVE_RANGES: Record<RelativeDateRange, () => { from: Date; to: Date }> = {
  today: () => dayRange(0, 1),
  yesterday: () => dayRange(-1, 0),
  tomorrow: () => dayRange(1, 2),
  last_7_days: () => dayRange(-6, 1),
  next_7_days: () => dayRange(1, 8),
  this_month: () => {
    const now = new Date();
    const from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const to = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
    return { from, to };
  },
  next_30_days: () => dayRange(1, 31),
};

function dayRange(fromOffsetDays: number, toOffsetDays: number): { from: Date; to: Date } {
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return {
    from: new Date(midnight + fromOffsetDays * 86_400_000),
    to: new Date(midnight + toOffsetDays * 86_400_000),
  };
}

function compileDate(def: FieldDef, op: FilterOp, value: unknown): SQL {
  const expr = fieldExpr(def);
  const isTimestampCol = def.type === 'created_at' || def.type === 'updated_at';

  if (op === 'within') {
    const range = RELATIVE_RANGES[value as RelativeDateRange];
    if (!range) throw err(`"within" expects one of: ${Object.keys(RELATIVE_RANGES).join(', ')}`);
    const { from, to } = range();
    // created_at/updated_at are real timestamp columns: compare Dates, no slicing.
    if (isTimestampCol) return sql`(${expr} >= ${from} AND ${expr} < ${to})`;
    /*
     * #488 — a date field's value is a STRING, so both bounds compare
     * lexicographically, and both must therefore be sliced to 'YYYY-MM-DD'.
     *
     * Only `from` was. `to` kept its full ISO timestamp, and a 10-character
     * date is a PREFIX of that timestamp — so it sorts BEFORE it:
     *
     *     '2026-09-07' < '2026-09-07T00:00:00.000Z'   ->  true
     *
     * which made the EXCLUSIVE upper bound include its own boundary day, and
     * every relative range a day too wide. Measured before the fix, on a
     * date-only field: today and yesterday spanned 2 days each, last_7_days
     * and next_7_days 9, this_month 32.
     *
     * Slicing `to` rather than un-slicing `from` is the deliberate choice: a
     * day boundary is a date, and comparing a stored 'YYYY-MM-DD' against a
     * date keeps the comparison in one vocabulary. It is also correct for a
     * date field that happens to store a full timestamp — '2026-09-06T10:00'
     * is not < '2026-09-06', so the boundary day stays excluded, while
     * '2026-09-05T23:00' < '2026-09-06' still falls inside.
     */
    const fromStr = from.toISOString().slice(0, 10);
    const toStr = to.toISOString().slice(0, 10);
    return sql`(${expr} >= ${fromStr} AND ${expr} < ${toStr})`;
  }

  /*
   * ticket #1147 — `before`/`after` also take the relative-date token `$date:-90d` / `$date:+3d` (the same vocabulary a pack's sample
   * records use), resolved HERE, at query time, against the clock of the moment: "not reviewed in 90 days" is a filter that stays true
   * as the days pass, which a static date (stale the day after it is written) and a formula (materialized when the record is written)
   * cannot be. A view, a scheduled automation's selection and an automation's condition all compile through this function, so all
   * three read the token the same way.
   */
  const relative = (op === 'before' || op === 'after') && typeof value === 'string' ? resolveSampleDate(value) : null;
  const resolved = relative ?? value;
  // A `$date:` string that is not a day token for before/after is a mistake, never a date: Date.parse is lenient enough to read some of them.
  const strayToken = relative === null && typeof value === 'string' && value.startsWith('$date:');
  if (strayToken || typeof resolved !== 'string' || Number.isNaN(Date.parse(resolved))) {
    throw err(`op "${op}" on "${def.api_name}" expects an ISO date value`);
  }
  const cmp = isTimestampCol ? new Date(resolved) : resolved;
  switch (op) {
    case 'eq':
      return sql`(${expr} = ${cmp})`;
    case 'neq':
      return sql`(${expr} IS DISTINCT FROM ${cmp})`;
    case 'before':
      return sql`(${expr} < ${cmp})`;
    case 'after':
      return sql`(${expr} > ${cmp})`;
    default:
      opErr(def, op, DATE_FIELD_OPS);
  }
}

/** select / user / created_by (scalar id) and multi_select / multi user (id array). */
function compileIdSet(
  def: FieldDef,
  op: FilterOp,
  value: unknown,
  ctx: CompilerContext,
  shape: 'scalar' | 'array',
): SQL {
  if (op === 'eq' || op === 'neq') {
    if (shape !== 'scalar') throw err(`use has/has_none for ${def.type} fields`);
    const resolved = resolveMe(def, value, ctx);
    if (typeof resolved !== 'string') throw err(`op "${op}" on "${def.api_name}" expects an id`);
    assertValidOptionId(def, resolved);
    const expr = fieldExpr(def);
    return op === 'eq' ? sql`(${expr} = ${resolved})` : sql`(${expr} IS DISTINCT FROM ${resolved})`;
  }

  if (op !== 'has' && op !== 'has_none') opErr(def, op, shape === 'scalar' ? ID_SET_SCALAR_OPS : ID_SET_ARRAY_OPS);
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string')) {
    throw err(`op "${op}" on "${def.api_name}" expects a non-empty array of ids`);
  }
  const ids = (value as string[]).map((v) => resolveMe(def, v, ctx) as string);
  ids.forEach((id) => assertValidOptionId(def, id));

  const list = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  let match: SQL;
  if (shape === 'scalar') {
    match = sql`(${fieldExpr(def)} IN (${list}))`;
  } else {
    match = sql`(${records.values}->${def.id} ?| ARRAY[${list}]::text[])`;
  }
  return op === 'has' ? match : sql`(NOT COALESCE(${match}, FALSE))`;
}

/**
 * #1154 — `category_is` / `category_is_not` on a select or workflow field: "the record's option is in a completed state", whatever
 * the option is called. The categories are resolved to option ids HERE, at query time, from the field's live options, and the result is
 * the same `field IN (ids)` an option filter compiles to, so a completed state added after the filter was written is counted with no
 * edit to the filter, and a rollup / view / query / automation all read it the same way (they all compile through this function).
 *
 * `category_is_not` is the complement exactly as `has_none` is: a record with no value, or an option with no category, is NOT in the
 * category. A category that no option currently has is not an error (unconfigured is not invalid): `is` then matches nothing and
 * `is_not` matches everything. An unknown category NAME is an error, because it can never match anything.
 */
function compileCategory(def: FieldDef, op: FilterOp, value: unknown): SQL {
  const wanted = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(wanted) || wanted.length === 0 || wanted.some((v) => typeof v !== 'string')) {
    throw err(`op "${op}" on "${def.api_name}" expects a state category or a non-empty array of them (${STATE_CATEGORIES.join(', ')})`);
  }
  const unknown = (wanted as string[]).find((c) => !(STATE_CATEGORIES as readonly string[]).includes(c));
  if (unknown !== undefined) {
    throw err(`unknown state category "${unknown}" for "${def.api_name}" (valid: ${STATE_CATEGORIES.join(', ')})`);
  }
  const ids = Object.entries(def.option_categories ?? {})
    .filter(([, category]) => category !== null && (wanted as string[]).includes(category))
    .map(([id]) => id);
  const match = ids.length === 0 ? sql`FALSE` : sql`(${fieldExpr(def)} IN (${sql.join(ids.map((id) => sql`${id}`), sql`, `)}))`;
  return op === 'category_is' ? match : sql`(NOT COALESCE(${match}, FALSE))`;
}

/** Relation filters compile to EXISTS over record_links (ADR-0002). */
function compileRelation(def: FieldDef, op: FilterOp, value: unknown, ctx: CompilerContext): SQL {
  const relationId = def.config['relation_id'] as string;
  const side = def.config['side'] as 'a' | 'b';
  const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
  const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;

  // #881 — a narrowed caller only "sees" links to records they can read. The op and value are
  // validated BELOW exactly as for everyone else, so a malformed request fails identically and the
  // only difference is which links the (otherwise identical) predicate can match.
  const scope = ctx.linkScope?.get(def.id);
  const visibleOnly =
    scope === undefined || scope === 'none'
      ? sql``
      : scope.length === 0
        ? sql` AND FALSE`
        : sql` AND ${otherCol} IN (${sql.join(scope.map((id) => sql`${id}`), sql`, `)})`;
  const hidden = scope === 'none';

  const anyLink = hidden
    ? sql`FALSE`
    : sql`EXISTS (SELECT 1 FROM ${recordLinks} WHERE ${recordLinks.relationId} = ${relationId} AND ${myCol} = ${records.id}${visibleOnly})`;

  if (op === 'is_empty') return sql`(NOT ${anyLink})`;
  if (op === 'not_empty') return sql`(${anyLink})`;

  if (op !== 'has' && op !== 'has_none') opErr(def, op, RELATION_OPS);
  if (!Array.isArray(value) || value.length === 0 || value.some((v) => typeof v !== 'string')) {
    throw err(`op "${op}" on "${def.api_name}" expects a non-empty array of record ids`);
  }
  const list = sql.join(
    (value as string[]).map((id) => sql`${id}`),
    sql`, `,
  );
  const match = hidden
    ? sql`FALSE`
    : sql`EXISTS (SELECT 1 FROM ${recordLinks} WHERE ${recordLinks.relationId} = ${relationId} AND ${myCol} = ${records.id} AND ${otherCol} IN (${list})${visibleOnly})`;
  return op === 'has' ? sql`(${match})` : sql`(NOT ${match})`;
}

/** The field types on which a stored `'me'` means "the signed-in caller". ONE list: `resolveMe` and `filterMeReference` both read it. */
export const ME_FIELD_TYPES: ReadonlySet<string> = new Set(['user', 'created_by', 'updated_by']);

function resolveMe(def: FieldDef, value: unknown, ctx: CompilerContext): unknown {
  if (ME_FIELD_TYPES.has(def.type) && value === 'me') {
    return ctx.currentUserId;
  }
  return value;
}

/**
 * #938 — the api_name of the first leaf in a filter tree that uses `'me'` on a field where it means the signed-in caller,
 * or undefined. A public link has NO signed-in caller, so such a condition matches nobody and the page is silently empty;
 * the share path refuses it with this. Type-checked, not a text search: `title contains "me"` is an ordinary value.
 * `typeOf` resolves an api_name to its field type (a live field or a system field such as `created_by`).
 */
export function filterMeReference(node: unknown, typeOf: (apiName: string) => string | undefined): string | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if ('and' in node) return (node as { and: unknown[] }).and.map((n) => filterMeReference(n, typeOf)).find((f) => f !== undefined);
  if ('or' in node) return (node as { or: unknown[] }).or.map((n) => filterMeReference(n, typeOf)).find((f) => f !== undefined);
  const leaf = node as { field?: string; value?: unknown };
  if (!leaf.field) return undefined;
  const type = typeOf(leaf.field);
  if (!type || !ME_FIELD_TYPES.has(type)) return undefined;
  const usesMe = leaf.value === 'me' || (Array.isArray(leaf.value) && leaf.value.includes('me'));
  return usesMe ? leaf.field : undefined;
}

function assertValidOptionId(def: FieldDef, id: string) {
  if (
    (def.type === 'select' || def.type === 'multi_select' || def.type === 'workflow') &&
    !def.option_ids?.includes(id)
  ) {
    throw err(`unknown option id "${id}" for field "${def.api_name}"`);
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => `\\${m}`);
}

// --- Sorting & keyset cursors ---

export interface SortSpec {
  def: FieldDef;
  direction: 'asc' | 'desc';
}

/**
 * #662 — a `user`/`created_by`/`updated_by` field's own storage is a bare user
 * id (records.values->>id for `user`; the dedicated created_by/updated_by
 * columns for the other two), so sorting by `fieldExpr` directly would order
 * by that id string — alphabetical-looking but meaningless, and NOT the
 * person's name #662's AC promises. Resolve to the name via a correlated
 * scalar subquery instead; a record whose assignee id doesn't match any row
 * (a removed member — ADR-0017 tombstones rather than deletes, so this is
 * mostly theoretical) naturally sorts as NULL, same bucket as "unset".
 */
export function sortExpr(def: FieldDef, titleExpr?: SQL): SQL {
  if (def.type === 'title' && titleExpr) return titleExpr; // #884
  if (def.type === 'created_by' || def.type === 'updated_by') {
    const idExpr = def.type === 'created_by' ? sql`${records.createdBy}` : sql`${records.updatedBy}`;
    return sql`(SELECT ${user.name} FROM ${user} WHERE ${user.id} = ${idExpr})`;
  }
  if (def.type === 'user') {
    return sql`(SELECT ${user.name} FROM ${user} WHERE ${user.id} = (${records.values}->>${def.id}))`;
  }
  /**
   * #961 — a select / workflow stores an option ID, and sorting by the text of a uuid is an order nobody chose (the UI even
   * said "A → Z"). Order by the option's RANK in the field's own option order instead: Low → Urgent, Triage → Done.
   *   - select / workflow: the rank of the stored option.
   *   - multi_select: the rank of its FIRST stored value (array order, as stored); a record with no values is empty.
   *   - a value whose option no longer exists is empty, the same bucket as unset (`project()` already reads it as null).
   * The rank map is ONE bound jsonb parameter ({optionId: rank}) and the lookup is a key probe, not a scan: measured on 50k
   * rows ordering by it costs what the old `->>` did (11 ms against 12 ms at 200 options). An `array_position` over the same
   * list was fine at 8 options and 6x slower at 200, so it is not used.
   * Empty values follow the query's `nulls` placement like any other sort, and ties fall back to the record id.
   */
  if (def.type === 'select' || def.type === 'workflow' || def.type === 'multi_select') {
    const stored = def.type === 'multi_select' ? sql`(${records.values}->${def.id}->>0)` : sql`(${records.values}->>${def.id})`;
    const ranks = JSON.stringify(Object.fromEntries((def.option_order ?? []).map((id, i) => [id, i + 1])));
    return sql`((${ranks}::jsonb) ->> ${stored})::int`;
  }
  return fieldExpr(def);
}

/** The JS twin of `sortExpr`'s choice rank (1-based; null when the option is not in the list). */
export function optionRank(optionOrder: string[] | undefined, id: unknown): number | null {
  if (typeof id !== 'string') return null;
  const at = (optionOrder ?? []).indexOf(id);
  return at < 0 ? null : at + 1;
}

/**
 * Keyset "after cursor" comparison for multi-key sorts:
 * (k1 after v1) OR (k1 == v1 AND k2 after v2) OR (... AND id > vid)
 * where equality is IS NOT DISTINCT FROM (null-safe) and "after" for each
 * level depends on `nullsFirst` (MN-252 — the whole-query empty-values
 * placement toggle; default false preserves the pre-MN-252 NULLS LAST shape):
 *   - NULLS LAST (default): a non-null cursor value's "after" set is
 *     `expr > v` (asc) plus `OR expr IS NULL` (nulls always trail); a NULL
 *     cursor value has nothing after it at this level — everything else in
 *     the null bucket is a tie, resolved by the next level/id.
 *   - NULLS FIRST: mirrored — a NULL cursor value's "after" set is any
 *     non-null row (`expr IS NOT NULL`); a non-null cursor value's "after"
 *     set is the plain comparison with no `OR IS NULL` escape hatch, since
 *     nulls already sorted before it.
 */
export function cursorCondition(
  sorts: SortSpec[],
  sortValues: unknown[],
  afterId: string,
  nullsFirst = false,
  titleExpr?: SQL,
): SQL {
  const levels: SQL[] = [];
  const equalities: SQL[] = [];

  sorts.forEach((spec, i) => {
    const expr = sortExpr(spec.def, titleExpr);
    const value = sortValues[i] ?? null;
    let after: SQL;
    if (value === null) {
      after = nullsFirst ? sql`(${expr} IS NOT NULL)` : sql`FALSE`;
    } else if (nullsFirst) {
      after = spec.direction === 'asc' ? sql`(${expr} > ${value})` : sql`(${expr} < ${value})`;
    } else {
      after =
        spec.direction === 'asc'
          ? sql`(${expr} > ${value} OR ${expr} IS NULL)`
          : sql`(${expr} < ${value} OR ${expr} IS NULL)`;
    }
    levels.push(
      equalities.length > 0
        ? sql`(${sql.join(equalities, sql` AND `)} AND ${after})`
        : sql`(${after})`,
    );
    equalities.push(sql`(${expr} IS NOT DISTINCT FROM ${value})`);
  });

  const idAfter = sql`(${records.id} > ${afterId})`;
  levels.push(
    equalities.length > 0 ? sql`(${sql.join(equalities, sql` AND `)} AND ${idAfter})` : idAfter,
  );

  return sql`(${sql.join(levels, sql` OR `)})`;
}
