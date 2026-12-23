import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { isEmptyFieldValue } from './field-value-emptiness';
import { countRecordsWithValue, type FieldUsageCount } from './field-usage-count';
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { codedException } from '../common/coded-exception';
import { withTimeout } from '../common/with-timeout';
import { safeErrorText } from '../records/computed-field-guard';
import type {
  CreatableFieldType,
  FilterNode,
  FormulaDiagnostic,
  FormulaFieldInfo,
  FormulaPreviewResponse,
  FormulaNode,
  FormulaType,
  StateCategory,
  SystemFieldType,
  ViewConfig,
} from '@storyos/schemas';
import {
  activeFilter,
  aiFieldConfigSchema,
  aiPromptRefs,
  CONVERTIBLE,
  FIELD_DESCRIPTION_MAX,
  FormulaError,
  FORMULA_PREVIEW_MAX_SAMPLES,
  formulaErrorToDiagnostic,
  formulaConfigSchema,
  normalizeFieldDescription,
  NUMBER_FORMAT_KEYS,
  rollupConfigSchema,
  rollupInheritsFormat,
  formulaRefs,
  formulaTypeOfFieldType,
  inferStateCategory,
  DEFAULT_WORKFLOW_OPTIONS,
  isNumericRollupTarget,
  isTextToChoice,
  OPTION_COLORS,
  parseFormula,
  SYSTEM_FIELDS,
  systemFieldDefsFor,
  titleConfigSchema,
  numberConfigSchema,
  TEXT_TO_CHOICE_MAX_OPTIONS,
  textConfigSchema,
  typecheck,
} from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { automations, databases, fields, records, relations, selectOptions, validationRules, views } from '../db/schema';
import { AccessService } from '../access/access.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { slugify } from '../databases/databases.service';
import { presentFieldConfig, restoreFieldConfig } from '../common/webhook-headers';
import { RecordsService, formulaDependsOnlyOnOwnRecord } from '../records/records.service';
import { compileFilter, filterReferencedFields } from '../records/query-compiler';
import { ValidationEnforcer } from '../validation-rules/validation-enforcer';
import { isPickOneOp, pickOneValueType } from '../records/rollup-pick-one';
import type { CompilerContext } from '../records/query-compiler';
import { OPTION_ORDER } from './option-order';
import { insertBulkStatusMove, insertStatusChanges } from '../status-history/capture';
import { liveStateFieldIds } from '../status-history/state-field';

type Field = typeof fields.$inferSelect;

/** #172: field types that carry coloured select_options (single- or multi-valued). */
export const OPTIONED_FIELD_TYPES = new Set(['select', 'multi_select', 'workflow']);
/**
 * #218 — optioned fields holding exactly ONE option id. `workflow` belongs here
 * with `select`: it is a select that the product treats as canonical status.
 * Exported because template installation had its own inlined `type === 'select'`
 * checks, so converting a lifecycle field to `workflow` silently stopped its
 * option LABELS resolving to ids and every affected template 422'd on install.
 * A named predicate is the rule (see CLAUDE.md, field surfaces); a second
 * hand-written list is how this broke.
 */
export const SINGLE_OPTION_FIELD_TYPES = new Set(['select', 'workflow']);

/** Plain text of a BlockNote document (lossy rich_text → text). */
function richTextToPlain(blocks: unknown): string {
  const out: string[] = [];
  const walk = (nodes: unknown[]) => {
    for (const node of nodes) {
      if (typeof node !== 'object' || node === null) continue;
      const block = node as { content?: unknown; children?: unknown[]; text?: unknown };
      if (typeof block.text === 'string') out.push(block.text);
      if (Array.isArray(block.content)) walk(block.content);
      if (Array.isArray(block.children)) walk(block.children);
    }
  };
  if (Array.isArray(blocks)) walk(blocks);
  return out.join(' ').trim();
}

/** MN-295: finds a "me"-valued condition on a user/created_by field anywhere in a
 * filter tree, or undefined if there isn't one. Returns the offending field's api_name. */
function findMeReference(node: FilterNode, ctx: CompilerContext): string | undefined {
  if ('and' in node)
    return node.and.map((n) => findMeReference(n, ctx)).find((f) => f !== undefined);
  if ('or' in node) return node.or.map((n) => findMeReference(n, ctx)).find((f) => f !== undefined);
  const def = ctx.defs.get(node.field);
  if (!def || (def.type !== 'user' && def.type !== 'created_by')) return undefined;
  const usesMe = node.value === 'me' || (Array.isArray(node.value) && node.value.includes('me'));
  return usesMe ? node.field : undefined;
}

/**
 * #681 — true if a filter tree (view filters, automation conditions: the same
 * FilterNode AST, leaves keyed by api_name) names this field anywhere. A
 * detector, not a pruner — the read-time-cleaning sibling of this walk is
 * `cleanFilterNode` (views.service.ts), which drops rather than reports.
 */
function filterReferencesField(node: unknown, apiName: string): boolean {
  if (!node || typeof node !== 'object') return false;
  if ('and' in node) return (node as { and: unknown[] }).and.some((c) => filterReferencesField(c, apiName));
  if ('or' in node) return (node as { or: unknown[] }).or.some((c) => filterReferencesField(c, apiName));
  return (node as { field?: string }).field === apiName;
}

/**
 * #681 — true if a view's config names this field anywhere. Mirrors
 * `cleanViewConfig`'s (views.service.ts) key-by-key enumeration of every spot
 * a field can be named, as a detector instead of a pruner — the two should
 * be kept in sync if a future ticket adds a new field-naming key to either.
 */
function viewConfigReferencesField(config: ViewConfig, fieldId: string, apiName: string): boolean {
  const byId = [
    config.hidden_field_ids,
    config.card_field_ids,
    [config.group_by_field_id, config.color_by_field_id, config.cover_field_id],
    [config.date_field_id, config.calendar_end_date_field_id, config.start_date_field_id, config.end_date_field_id],
    [config.baseline_start_date_field_id, config.baseline_end_date_field_id],
  ]
    .flat()
    .filter((id): id is string => Boolean(id));
  if (byId.includes(fieldId)) return true;

  if (config.filters && filterReferencesField(config.filters, apiName)) return true;
  if ((config.sorts ?? []).some((s) => s.field === apiName)) return true;

  for (const tile of config.dashboard_tiles ?? []) {
    if (tile.field_api_name === apiName) return true;
    if (tile.filter && filterReferencesField(tile.filter, apiName)) return true;
  }
  for (const widget of config.dashboard_widgets ?? []) {
    if (widget.group_by_field_api_name === apiName || widget.measure.field_api_name === apiName) return true;
    if (widget.filter && filterReferencesField(widget.filter, apiName)) return true;
  }
  for (const summary of config.summary_widgets ?? []) {
    if (summary.field_api_name === apiName || summary.group_by_field_api_name === apiName) return true;
  }
  return false;
}

/**
 * #681 — true if an automation's trigger, condition, or the id-keyed halves of
 * its actions name this field. See usageDetail's own doc comment for what is
 * deliberately NOT covered here (action `values`/interpolation).
 */
function automationReferencesField(
  automation: { trigger: unknown; condition: unknown; actions: unknown },
  fieldId: string,
  apiName: string,
): boolean {
  const trigger = automation.trigger as { field_id?: string; relation_field_id?: string };
  if (trigger.field_id === fieldId || trigger.relation_field_id === fieldId) return true;

  if (automation.condition && filterReferencesField(automation.condition, apiName)) return true;

  const actions = (automation.actions as Array<Record<string, unknown>>) ?? [];
  for (const action of actions) {
    const idKeys = [
      action.link_via_relation_field_id,
      action.relation_field_id,
      action.target_field_id,
      (action.upsert as { key_field_id?: string } | undefined)?.key_field_id,
    ];
    if (idKeys.includes(fieldId)) return true;
    const capture = action.capture as Array<{ target_field_id?: string }> | undefined;
    if (capture?.some((c) => c.target_field_id === fieldId)) return true;
  }
  return false;
}

/**
 * #681 — true if a formula's ast has a cross-relation `rel` node reading
 * `{relationApiName.targetApiName}` — the one dependency `formulaRefs` alone
 * can't surface, since it collects only the relation field's OWN api_name,
 * not what it points at on the far side (packages/schemas/formula.ts).
 */
function formulaNodeHasRelRef(node: FormulaNode, relationApiName: string, targetApiName: string): boolean {
  switch (node.kind) {
    case 'rel':
      return node.relation === relationApiName && node.field === targetApiName;
    case 'unary':
      return formulaNodeHasRelRef(node.operand, relationApiName, targetApiName);
    case 'binary':
      return (
        formulaNodeHasRelRef(node.left, relationApiName, targetApiName) ||
        formulaNodeHasRelRef(node.right, relationApiName, targetApiName)
      );
    case 'call':
      return node.args.some((a) => formulaNodeHasRelRef(a, relationApiName, targetApiName));
    default:
      return false;
  }
}

/** Ticket #1263 — a formula that does not compile: `message` is the exact text save answers with, `diagnostic` the structured form. */
class FormulaCompileFailure extends Error {
  constructor(
    message: string,
    public readonly diagnostic: FormulaDiagnostic,
  ) {
    super(message);
  }
}

/** Ticket #1314: the longest a formula dry-run waits for its sample evaluation. */
const FORMULA_PREVIEW_TIMEOUT_MS = 15_000;

@Injectable()
export class FieldsService {
  /** Ticket #1314: how long a formula dry-run may take. A property, not a constant, so a test can shorten it. */
  formulaPreviewTimeoutMs = FORMULA_PREVIEW_TIMEOUT_MS;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly recordsService: RecordsService,
    /** #1070 — read access on a lookup/rollup's related database. */
    private readonly access: AccessService,
  ) {}

  async getField(databaseId: string, fieldId: string): Promise<Field> {
    const field = await this.db.query.fields.findFirst({
      where: and(
        eq(fields.id, fieldId),
        eq(fields.databaseId, databaseId),
        isNull(fields.deletedAt),
      ),
    });
    if (!field) throw new NotFoundException('Field not found');
    return field;
  }

  private async uniqueApiName(databaseId: string, displayName: string): Promise<string> {
    const root = slugify(displayName);
    const taken = new Set(
      (
        await this.db.query.fields.findMany({
          where: eq(fields.databaseId, databaseId), // includes soft-deleted: api_name unique index covers them
          columns: { apiName: true },
        })
      ).map((f) => f.apiName),
    );
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? root : `${root}_${i + 1}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /**
   * Count of live records carrying a NON-EMPTY value for this field (ticket #984). This used to test whether the key EXISTS, so a
   * record holding null, "" or whitespace counted as data and the delete warning over-reported. "Non-empty" is the one definition in
   * `field-value-emptiness.ts`, the same one the text → choice dry run uses for `empty_records`.
   */
  async usageCount(databaseId: string, fieldId: string, membership?: Membership): Promise<number> {
    return (await this.usageCounted(databaseId, fieldId, membership)).count;
  }

  /**
   * Ticket #1308 — the count together with where it was counted from and whether it is complete for this caller.
   * `usageCount` used to read only `records.values`, so a relation (rows in `record_links`), the title, the system fields, the computed
   * types and lookups all reported 0 records while holding data. `field-usage-count.ts` counts each type from its own storage
   * (`FIELD_VALUE_STORAGE`), in one aggregate query, and narrows what a guest may count the way a record query narrows what they may read.
   */
  async usageCounted(databaseId: string, fieldId: string, membership?: Membership): Promise<FieldUsageCount> {
    const field = await this.getField(databaseId, fieldId);
    return countRecordsWithValue(
      { db: this.db, access: this.access, fieldDefs: (id) => this.recordsService.fieldDefs(id) },
      field,
      membership,
    );
  }

  /**
   * #681 — everything that structurally DEPENDS on a field, the question an
   * agent needs answered before deleting one: `usageCount` above only says
   * how many records carry a VALUE, which is silent about a view that
   * groups by the field, an automation that fires on it, or a formula that
   * reads it — none of which store a value in `records`, all of which break
   * (silently, for views; loudly at run time, for automations/formulas) the
   * moment the field is gone.
   *
   * Read-only, no schema change: this correlates data that already exists
   * (views.config, automations.trigger/condition, formula fields' compiled
   * ast) rather than introducing a new dependency-tracking store. Two
   * existing pieces do almost all the work: `cleanViewConfig`
   * (views.service.ts) already enumerates every config key that can name a
   * field, since it has to defensively prune dangling ones on every read —
   * `viewConfigReferencesField` below mirrors that same key list as a
   * detector instead of a pruner. `formulaRefs` (packages/schemas/formula.ts)
   * already walks a formula's ast for dependency ordering — reused directly
   * for same-database refs.
   *
   * Automations have no equivalent existing "find dangling refs" pass (a
   * dangling one just throws at run time today), so the automation walk
   * here is new, scoped deliberately: trigger.field_id / relation_field_id
   * (direct), condition (the same FilterNode AST views use, api_name-keyed),
   * and the id-keyed action fields that name a field structurally. NOT
   * covered: `set_values`/`values` object keys and `{Field Name}` free-text
   * interpolation tokens in action strings — those aren't reliably
   * resolvable to a field id without re-implementing the interpolation
   * engine, and a false negative here (reporting "safe" when it isn't) is
   * the actual danger this ticket exists to prevent, not a false positive —
   * so this is named explicitly rather than silently under-covered.
   *
   * Formula coverage includes cross-relation refs: a formula on a DIFFERENT
   * database can read this field through `{RelationField.ThisField}`
   * (packages/schemas/formula.ts's `rel` node), which `formulaRefs` alone
   * can't surface (it returns the relation field's own api_name, not what it
   * points at). Resolved via the same `relations` row shape
   * compileFormulaConfig already reads elsewhere in this file.
   */
  async usageDetail(databaseId: string, fieldId: string, membership?: Membership) {
    const field = await this.getField(databaseId, fieldId);
    const apiName = field.apiName;

    const [viewRows, automationRows, sameDbFields] = await Promise.all([
      this.db.query.views.findMany({
        where: and(eq(views.databaseId, databaseId), isNull(views.deletedAt)),
      }),
      this.db.query.automations.findMany({ where: eq(automations.databaseId, databaseId) }),
      this.db.query.fields.findMany({ where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)) }),
    ]);

    const referencingViews = viewRows
      .filter((v) => viewConfigReferencesField(v.config as ViewConfig, fieldId, apiName))
      .map((v) => ({ id: v.id, name: v.name }));

    const referencingAutomations = automationRows
      .filter((a) => automationReferencesField(a, fieldId, apiName))
      .map((a) => ({ id: a.id, name: a.name }));

    const referencingFormulas: Array<{ id: string; display_name: string; database_id: string }> = [];
    for (const f of sameDbFields) {
      // Not formulaTypeOf: that resolves what a formula may REFERENCE, and
      // deliberately returns null for 'formula' itself (its result type is
      // per-field, from config.result_type) — the opposite of what's needed
      // here, "is this field itself a formula".
      if (f.type !== 'formula') continue;
      const ast = (f.config as { ast?: FormulaNode }).ast;
      if (ast && formulaRefs(ast).includes(apiName)) {
        referencingFormulas.push({ id: f.id, display_name: f.displayName, database_id: databaseId });
      }
    }
    // Cross-relation: a formula on a database reached via a relation FROM this
    // one can name this field as `{RelationField.thisField}` without this
    // field's api_name ever appearing in formulaRefs' own output (see the
    // method doc above). `relations` rows are symmetric (A/B), so either side
    // may be "this database" — the OTHER side is the one whose formulas might
    // reference back into it.
    const incomingRelations = await this.db.query.relations.findMany({
      where: sql`${relations.databaseAId} = ${databaseId} OR ${relations.databaseBId} = ${databaseId}`,
    });
    for (const rel of incomingRelations) {
      const otherDbId = rel.databaseAId === databaseId ? rel.databaseBId : rel.databaseAId;
      const otherRelationFieldId = rel.databaseAId === databaseId ? rel.fieldBId : rel.fieldAId;
      const otherRelationField = await this.db.query.fields.findFirst({
        where: eq(fields.id, otherRelationFieldId),
      });
      if (!otherRelationField) continue; // dangling relation-field ref — nothing to walk
      const otherDbFormulas = await this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, otherDbId), isNull(fields.deletedAt)),
      });
      for (const f of otherDbFormulas) {
        // Not formulaTypeOf: that resolves what a formula may REFERENCE, and
      // deliberately returns null for 'formula' itself (its result type is
      // per-field, from config.result_type) — the opposite of what's needed
      // here, "is this field itself a formula".
      if (f.type !== 'formula') continue;
        const ast = (f.config as { ast?: FormulaNode }).ast;
        if (ast && formulaNodeHasRelRef(ast, otherRelationField.apiName, apiName)) {
          referencingFormulas.push({ id: f.id, display_name: f.displayName, database_id: otherDbId });
        }
      }
    }

    // #1308 — `records_with_value` is counted from the field's own storage; `storage` names it, and `complete: false` says the caller's
    // view of a relation is partial (so the number is a floor for THEM, never a verdict that nothing is stored).
    const usage = await this.usageCounted(databaseId, fieldId, membership);
    return {
      records_with_value: usage.count,
      storage: usage.storage,
      complete: usage.complete,
      views: referencingViews,
      automations: referencingAutomations,
      formulas: referencingFormulas,
    };
  }

  /**
   * MN-212: display-name uniqueness within a database (case-insensitive, trimmed).
   * apiName was always unique; the display NAME wasn't, so two fields could render
   * the same label on a card. A user-typed name is hard-blocked — never silently
   * suffixed. Soft-deleted fields don't count (their label is gone from the UI).
   */
  async assertUniqueDisplayName(databaseId: string, displayName: string, excludeFieldId?: string) {
    const existing = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
      columns: { id: true, displayName: true },
    });
    const wanted = displayName.trim().toLowerCase();
    const clash = existing.find(
      (f) => f.id !== excludeFieldId && f.displayName.trim().toLowerCase() === wanted,
    );
    if (clash) {
      throw new UnprocessableEntityException(
        `A field named "${displayName.trim()}" already exists in this database`,
      );
    }
  }

  /**
   * #172: enforce "at most one Workflow (canonical status) field per database".
   * Called on create AND on change-type-to-workflow; `excludeFieldId` lets a
   * field being converted ignore itself. Soft-deleted fields don't count.
   */
  async assertNoExistingWorkflowField(databaseId: string, excludeFieldId?: string) {
    const existing = await this.db.query.fields.findFirst({
      where: and(
        eq(fields.databaseId, databaseId),
        eq(fields.type, 'workflow'),
        isNull(fields.deletedAt),
      ),
      // #337: the NAME too — the old message said only "already has a Workflow
      // field", leaving the caller to go hunting for which one. An agent over
      // MCP has no UI to look at, so it either guessed or gave up.
      columns: { id: true, displayName: true },
    });
    if (existing && existing.id !== excludeFieldId) {
      throw new ConflictException(
        `This database already has a Workflow field ("${existing.displayName}"). A database has at most one — edit that field's options, or use a plain select for a different list of choices.`,
      );
    }
  }

  /**
   * #704 - the ONE place a description is normalised for storage: trimmed, empty/whitespace/null all mean "none" (null), absent stays
   * undefined (leave as it is). The 200-character cap is enforced here as well as by `fieldDescriptionSchema`, because a pack manifest
   * or an architect plan reaches `create` without the controller's DTO, and a column with no cap would be a way round the one on the API.
   */
  private checkedDescription(value: string | null | undefined): string | null | undefined {
    const normalized = normalizeFieldDescription(value);
    if (typeof normalized === 'string' && normalized.length > FIELD_DESCRIPTION_MAX) {
      throw new UnprocessableEntityException(`A field description is at most ${FIELD_DESCRIPTION_MAX} characters`);
    }
    return normalized;
  }

  async create(
    databaseId: string,
    input: {
      display_name: string;
      type: CreatableFieldType;
      /** #704 - help text: trimmed, at most 200 chars; null/empty/absent = none (the service stores null). Validated at the schema AND here, because pack and architect installs reach this method without the controller's schema. */
      description?: string | null;
      config?: Record<string, unknown>;
      options?: Array<{ label: string; color?: string; icon?: string | null; category?: StateCategory }>; // #202, #1014
    },
    /** #1070 — the caller; omitted by internal/system callers. Set, it must be able to read a lookup/rollup's related database. */
    membership?: Membership,
  ) {
    await this.assertUniqueDisplayName(databaseId, input.display_name);
    const description = this.checkedDescription(input.description) ?? null;
    // #1087 — a workflow field created with no options (none, or an empty list) starts as To do / In progress / Done, not with zero
    // columns to type by hand. Decided HERE, in the one place every surface creates a field through, so REST, MCP and the web dialog
    // agree. Options a caller gives are used exactly as given, and every other type is untouched.
    const options: typeof input.options =
      input.type === 'workflow' && !(input.options && input.options.length > 0)
        ? DEFAULT_WORKFLOW_OPTIONS.map((o) => ({ ...o }))
        : input.options;
    // #172: a database is allowed at most one Workflow (canonical status) field.
    if (input.type === 'workflow') await this.assertNoExistingWorkflowField(databaseId);
    if (input.type === 'lookup') await this.assertLookupConfig(databaseId, input.config ?? {}, membership);
    if (input.type === 'rollup') await this.assertRollupConfig(databaseId, input.config ?? {}, membership);
    // #579 — number was the one creatable type with NO server-side config
    // validation at all (unlike select/lookup/rollup/formula, each re-validated
    // above or below); a malformed `bins` array would have corrupted every
    // board grouped by this field with a silent 200. assertNumberConfig closes
    // this at both create() and update() — see the sibling call there.
    if (input.type === 'number') this.assertNumberConfig(input.config ?? {});
    // #229 — text had the same no-validation gap number did before #579; a
    // non-boolean `unique` would otherwise land in storage and corrupt the
    // truthy checks applyUniqueToggle/createUniqueIndex depend on.
    if (input.type === 'text') this.assertTextConfig(input.config ?? {});
    // MN-129: resolve the api_name before compiling, so a formula field can be
    // guarded against referencing its own (about-to-exist) field.
    const apiName = await this.uniqueApiName(databaseId, input.display_name);
    if (input.type === 'formula') {
      // ticket #1200: layer the compiled trio OVER the caller's config, as update() has always done. Returning only the
      // trio here silently dropped `format` (a percent formula created with format: 'percent' came back unformatted),
      // and would have dropped currency the same way.
      input.config = this.assertFormulaFormat({
        ...(input.config ?? {}),
        ...(await this.compileFormulaConfig(databaseId, input.config ?? {}, apiName)),
      });
    }
    // #571 — no selfFieldId on create: nothing can already depend on a field
    // that doesn't exist yet, so a cycle can't form through it here.
    if (input.type === 'ai') {
      input.config = await this.assertAiFieldConfig(databaseId, input.config ?? {});
    }
    // No prior config to preserve against on create — this only strips any stray
    // presence flags so a `{ __keep: true }` never lands in storage (#249).
    const config = restoreFieldConfig(input.config ?? {}, {});
    /*
     * #475 — a select/workflow `default` is given here by OPTION LABEL, not id:
     * the options this field will have don't exist yet, so there is no id to
     * name. Validated against the options THIS SAME REQUEST is about to create;
     * resolved to the real id once they exist, inside the transaction below.
     */
    let pendingDefaultLabel: string | undefined;
    if (
      (input.type === 'select' || input.type === 'workflow') &&
      typeof config['default'] === 'string' &&
      config['default']
    ) {
      pendingDefaultLabel = config['default'] as string;
      if (!options?.some((o) => o.label === pendingDefaultLabel)) {
        throw new UnprocessableEntityException(
          "default must match the label of one of this field's options",
        );
      }
      delete config['default'];
    }
    const siblings = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), eq(fields.isSystem, false)),
      columns: { position: true },
    });
    const position = Math.max(0, ...siblings.map((f) => f.position)) + 1;

    const created = await this.db.transaction(async (tx) => {
      const [field] = await tx
        .insert(fields)
        .values({
          databaseId,
          displayName: input.display_name,
          apiName,
          type: input.type,
          config,
          description,
          position,
        })
        .returning();

      let finalField = field!;
      if (OPTIONED_FIELD_TYPES.has(input.type) && options && options.length > 0) {
        const optionRows = await tx
          .insert(selectOptions)
          .values(
            options.map((option, i, all) => ({
              fieldId: field!.id,
              label: option.label,
              color: option.color ?? 'gray',
              icon: option.icon ?? null, // #202
              position: i, // #961 — dense, 0..n-1
              // #1014 — a workflow is an ordered flow: its last option is the terminal state unless a label or the caller says otherwise
              category: this.optionCategory(input.type, option.category, option.label, all.length > 1 && i === all.length - 1),
            })),
          )
          .returning();
        if (pendingDefaultLabel) {
          const match = optionRows.find((o) => o.label === pendingDefaultLabel);
          if (match) {
            const [updated] = await tx
              .update(fields)
              .set({ config: { ...config, default: match.id } })
              .where(eq(fields.id, field!.id))
              .returning();
            finalField = updated!;
          }
        }
      }
      return this.withOptions(tx as unknown as Db, finalField);
    });
    await this.backfillFormulaField(databaseId, created);
    await this.backfillRollupField(databaseId, created);
    // #229 — a brand-new field has no records referencing it yet, so no
    // conflict scan is needed; only the DB-level index has to exist before the
    // first write can rely on it. CONCURRENTLY can't run inside the transaction
    // above, so this runs after it commits, same as the backfills.
    if (
      (input.type === 'text' || input.type === 'number') &&
      (created.config as Record<string, unknown>)['unique']
    ) {
      await this.createUniqueIndex(
        databaseId,
        created.id,
        (created.config as Record<string, unknown>)['unique_normalize'] !== false,
      );
    }
    return created;
  }

  /**
   * MN-260: a formula field is only useful for sorting once existing records
   * carry a materialized value, not just ones written after the field existed
   * — without this, "add a formula field, sort by it" would show every
   * pre-existing record as an empty sort value until it was next touched.
   * Best-effort/isolated: never fails the field-create response the caller is
   * waiting on. No-ops for a field that isn't a same-record-only formula
   * (materializeFormulaFieldForAllRecords checks the type; the sortability gate
   * itself lives in RecordsService.query's SORTABLE check).
   */
  private async backfillFormulaField(
    databaseId: string,
    field: { id: string; type: string },
  ): Promise<void> {
    if (field.type !== 'formula') return;
    await this.recordsService
      .materializeFormulaFieldForAllRecords(databaseId, field.id)
      .catch(() => undefined);
  }

  /**
   * MN-267: same reasoning as backfillFormulaField, for a newly-created rollup
   * field — without this, "add a rollup field, sort by it" would show every
   * pre-existing record as null until its relation next changed.
   * Best-effort/isolated: never fails the field-create response.
   */
  private async backfillRollupField(
    databaseId: string,
    field: { id: string; type: string },
  ): Promise<void> {
    if (field.type !== 'rollup') return;
    await this.recordsService
      .recomputeRollupFieldForAllRecords(databaseId, field.id)
      .catch(() => undefined);
  }

  /**
   * Field types a formula may reference, mapped to formula types. Delegates to
   * the shared `formulaTypeOfFieldType` (#615) so this and the web formula
   * editor's identical need can no longer drift into two lists.
   */
  static formulaTypeOf(type: string): FormulaType | null {
    if (type === 'formula') return null; // resolved per-field from its result_type
    return formulaTypeOfFieldType(type);
  }

  /**
   * MN-129: formula type for a purely-synthetic system field (one with no stored
   * `fields` row, e.g. the canonical `number` handle). Reuses formulaTypeOf on the
   * compiler type so `number`/`id` land as numbers and the date system fields as
   * dates; `created_by`/`updated_by` (user) stay unreferenceable (no clean scalar).
   */
  static systemFieldFormulaType(type: SystemFieldType): FormulaType | null {
    if (type === 'created_by' || type === 'updated_by') return null;
    return FieldsService.formulaTypeOf(type);
  }

  /**
   * MN-043: parse + typecheck + cycle-check; stores {expression, ast, result_type}.
   *
   * MN-129: `selfApiName` is the api_name of the field this formula is being
   * attached to. It powers the self-reference guard — a formula must not
   * reference its own field, or it forms an infinite cycle (the formula's output
   * feeds the field, which feeds the formula…). This matters for computed Names
   * (#130), which put a formula ON the title field: `{Name}` would otherwise
   * resolve to that very field. The referenceable set also now includes the
   * record's public number and the other purely-synthetic system fields that
   * have no stored `fields` row.
   */
  private async compileFormulaConfig(
    databaseId: string,
    config: Record<string, unknown>,
    selfApiName?: string,
  ) {
    try {
      return await this.compileFormulaCore(databaseId, String(config['expression'] ?? ''), selfApiName);
    } catch (error) {
      // The save path keeps its exact historical 422 text; only the dry-run reads the structured diagnostic.
      if (error instanceof FormulaCompileFailure) throw new UnprocessableEntityException(error.message);
      throw error;
    }
  }

  /**
   * Ticket #1263 — dry-run a formula: the SAME compile as save (`compileFormulaCore`), then the SAME evaluation as a read
   * (`RecordsService.previewFormulaSamples`), on up to 5 of the caller's most recent records. Writes nothing: no field row, no
   * record value, no computed value. A formula that does not compile returns `valid: false` with positioned diagnostics (HTTP 200,
   * because the dry-run itself worked: that is the answer an agent asked for).
   */
  async previewFormula(
    databaseId: string,
    input: { expression: string; field?: string; samples?: number },
    membership: Membership,
  ): Promise<FormulaPreviewResponse> {
    let selfApiName: string | undefined;
    if (input.field) {
      const f = await this.getField(databaseId, input.field);
      if (f.type !== 'formula') {
        throw new UnprocessableEntityException('That field is not a formula field, so there is nothing to edit: omit `field` to preview a new formula');
      }
      selfApiName = f.apiName;
    }
    let compiled: { ast: FormulaNode; result_type: string };
    try {
      compiled = await this.compileFormulaCore(databaseId, input.expression, selfApiName);
    } catch (error) {
      if (error instanceof FormulaCompileFailure) {
        return { valid: false, return_type: null, samples: [], errors: [error.diagnostic] };
      }
      throw error;
    }
    // Ticket #1314: the dry-run ran for more than two minutes once. A bounded wait with a readable error beats a hung request.
    const samples = await withTimeout(
      this.recordsService.previewFormulaSamples(
        databaseId,
        compiled.ast,
        compiled.result_type,
        Math.min(input.samples ?? FORMULA_PREVIEW_MAX_SAMPLES, FORMULA_PREVIEW_MAX_SAMPLES),
        membership,
      ),
      this.formulaPreviewTimeoutMs,
      () =>
        codedException(
          504,
          'formula_preview_timeout',
          `The formula preview did not finish within ${Math.round(this.formulaPreviewTimeoutMs / 1000)} seconds, so it was stopped. The expression may be too expensive for this database (a lookup or rollup over many linked records), or a field it reads cannot be computed. Try a simpler expression, or save it and read a record.`,
          { timeout_ms: this.formulaPreviewTimeoutMs },
        ),
    );
    return { valid: true, return_type: compiled.result_type as FormulaPreviewResponse['return_type'], samples, errors: [] };
  }

  private async compileFormulaCore(
    databaseId: string,
    expression: string,
    selfApiName?: string,
  ) {
    const live = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
    });
    const infos: FormulaFieldInfo[] = [];
    for (const f of live) {
      if (f.type === 'formula') {
        const rt = (f.config as { result_type?: string }).result_type;
        if (rt)
          infos.push({
            api_name: f.apiName,
            display_name: f.displayName,
            formula_type: rt as never,
          });
        continue;
      }
      // #286: formulaTypeOf maps every rollup to `number`, which was true while
      // the only ops were count/sum/avg/min/max. A first/last rollup returns the
      // TARGET field's value (often text) or a record chip, so typing it as a
      // number would let `{Last Ticket} + 1` typecheck and then evaluate to null.
      if (f.type === 'rollup' && isPickOneOp((f.config as Record<string, unknown>)['op'])) {
        if ((f.config as Record<string, unknown>)['target_field_api_name']) {
          infos.push({ api_name: f.apiName, display_name: f.displayName, formula_type: 'text' });
        }
        // A chip-valued rollup has no scalar formula type at all — leaving it out
        // makes a reference to it a clear "unknown field" rather than a silent null.
        continue;
      }
      const ft = FieldsService.formulaTypeOf(f.type);
      if (ft) infos.push({ api_name: f.apiName, display_name: f.displayName, formula_type: ft });
    }
    /*
     * #298 — relation fields, carrying the SCOPE that makes `{Issues.Estimate}`
     * resolvable: the related database's own fields.
     *
     * Only one level deep, deliberately. `{A.B.C}` would need the parser to walk
     * an arbitrary chain and the loader to issue a query per hop, and every hop
     * multiplies the rows read — a feature that quietly degrades with data size
     * is worse than one that isn't offered.
     */
    for (const f of live) {
      if (f.type !== 'relation') continue;
      const relConfig = f.config as { relation_id?: string; side?: 'a' | 'b' };
      if (!relConfig.relation_id) continue;
      const relation = await this.db.query.relations.findFirst({
        where: eq(relations.id, relConfig.relation_id),
      });
      if (!relation) continue; // dangling — resolves to nothing, same as a rollup
      const targetDbId = relConfig.side === 'a' ? relation.databaseBId : relation.databaseAId;
      const targetFields = await this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, targetDbId), isNull(fields.deletedAt)),
      });
      const related: FormulaFieldInfo[] = [];
      for (const t of targetFields) {
        // A related FORMULA is readable (it has a result_type); a related
        // relation is not, since that would be the second hop ruled out above.
        if (t.type === 'relation') continue;
        if (t.type === 'formula') {
          const rt = (t.config as { result_type?: string }).result_type;
          if (rt)
            related.push({
              api_name: t.apiName,
              display_name: t.displayName,
              formula_type: rt as never,
            });
          continue;
        }
        const ft = FieldsService.formulaTypeOf(t.type);
        if (ft) {
          related.push({ api_name: t.apiName, display_name: t.displayName, formula_type: ft });
        } else {
          // #615 criterion 5 — kept as a named placeholder, not dropped, so a
          // dotted reference to it fails with a named reason, not a
          // misleading "not a field" as if it didn't exist.
          related.push({
            api_name: t.apiName,
            display_name: t.displayName,
            formula_type: 'null',
            unsupported_reason: `is a "${t.type}" field and can't be used in a formula`,
          });
        }
      }
      infos.push({
        api_name: f.apiName,
        display_name: f.displayName,
        formula_type: 'relation',
        related,
      });
    }
    // MN-129: additive system fields with no stored row (e.g. the canonical
    // `number` handle for the sequential #id). A real field row of the same
    // api_name always wins, so a user field literally named `number` is unaffected.
    for (const spec of SYSTEM_FIELDS) {
      if (infos.some((i) => i.api_name === spec.api_name)) continue;
      const ft = FieldsService.systemFieldFormulaType(spec.type);
      if (ft)
        infos.push({ api_name: spec.api_name, display_name: spec.display_name, formula_type: ft });
    }
    // MN-129: make the field's own name resolvable even if it has no row yet (a
    // brand-new formula field), so a self-reference produces the dedicated guard
    // error below rather than a bare "unknown field".
    if (selfApiName && !infos.some((i) => i.api_name === selfApiName)) {
      infos.push({ api_name: selfApiName, display_name: selfApiName, formula_type: 'text' });
    }
    let ast;
    let resultType;
    try {
      ast = parseFormula(expression, infos);
      resultType = typecheck(ast, infos);
    } catch (error) {
      if (error instanceof FormulaError)
        throw new FormulaCompileFailure(`Formula error: ${error.message}`, formulaErrorToDiagnostic(error, expression));
      throw error;
    }
    const wholeExpression = (message: string, suggestion: string | null): FormulaDiagnostic => ({
      message,
      position: { start: 0, end: expression.length },
      expected: null,
      got: null,
      suggestion,
    });
    // MN-129: self-reference guard — reject before storing an AST that would cycle.
    if (selfApiName && formulaRefs(ast).includes(selfApiName)) {
      const message = 'A formula cannot reference its own field — it would create a cycle';
      throw new FormulaCompileFailure(message, wholeExpression(message, "remove the reference to this formula's own field"));
    }
    if (resultType === 'null') resultType = 'text';

    // Cycle check: walking refs into other formulas must terminate within depth 5.
    const formulaByApi = new Map(
      live.filter((f) => f.type === 'formula').map((f) => [f.apiName, f]),
    );
    const visit = (refs: string[], depth: number): void => {
      if (depth > 5) {
        const message = 'Formula chains are limited to 5 levels';
        throw new FormulaCompileFailure(message, wholeExpression(message, 'read a plain field instead of a formula that reads another formula'));
      }
      for (const ref of refs) {
        const target = formulaByApi.get(ref);
        if (!target) continue;
        const targetAst = (target.config as { ast?: unknown }).ast;
        if (targetAst) visit(formulaRefs(targetAst as never), depth + 1);
      }
    };
    visit(formulaRefs(ast), 1);

    return { expression, ast, result_type: resultType };
  }

  /**
   * Field types an AI prompt may depend on — plain, directly-written fields
   * only. Excludes 'ai' (own cycle-check branch handles that), and, more
   * load-bearingly, 'formula'/'rollup'/'lookup': recompute dispatch
   * (AiFieldSubscriber) fires off `record_updated`'s `changedFieldIds`, which
   * is the diff of the WRITTEN `values` bag — a computed field's own id never
   * appears there (formula/rollup write only to `computed_values`, on a
   * schedule this record's own write doesn't control; a lookup is never
   * materialized at all). Allowing one as a dependency would compile and look
   * configured, then silently never recompute again after the first write —
   * exactly the "confident but wrong" failure this ticket's own AC (and
   * Tyron's grounding rules) refuse to ship. A real fix needs the rollup/
   * lookup invalidation paths to emit their own domain event; until then this
   * is a deliberate v1 narrowing, disclosed on the ticket rather than left
   * for #620 or a future reader to discover as unexplained staleness.
   */
  private static readonly AI_DEPENDABLE_FIELD_TYPES = new Set([
    'text',
    'rich_text',
    'number',
    'checkbox',
    'date',
    'select',
    'multi_select',
    'workflow',
    'url',
    'email',
    'color',
    'user',
    'attachment',
  ]);

  /**
   * #571 — validates and compiles an AI field's config. `prompt`'s
   * `{Field Name}` tokens are resolved against this database's LIVE fields
   * (own-record only in v1 — no `{Relation.Field}` reach yet, unlike
   * formula's one-level-deep relation traversal; the record bag an AI
   * prompt renders against is built the same way automation actions'
   * `interpolate()` builds its bag, and that bag has no relation-field
   * scope to walk into). An unresolved token is a 422 naming it, never a
   * silently-blank substitution the model would confidently reason over.
   *
   * `selfFieldId` is only known on update (a create has no id yet, and
   * nothing else could already depend on a field that doesn't exist) — it's
   * what makes the cycle walk below concrete rather than name-based.
   */
  private async assertAiFieldConfig(
    databaseId: string,
    config: Record<string, unknown>,
    selfFieldId?: string,
  ): Promise<Record<string, unknown>> {
    const parsed = aiFieldConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new UnprocessableEntityException(
        parsed.error.issues[0]?.message ?? 'invalid ai field config',
      );
    }
    const { prompt, output } = parsed.data;
    const live = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
    });
    const byDisplayName = new Map(live.map((f) => [f.displayName, f]));

    const dependencyFieldIds: string[] = [];
    const unknownRefs: string[] = [];
    for (const ref of aiPromptRefs(prompt)) {
      if (ref.toLowerCase() === 'name' || ref.toLowerCase() === 'title') continue; // the record's own title — no field row to depend on
      const field = byDisplayName.get(ref);
      if (!field) {
        unknownRefs.push(ref);
        continue;
      }
      if (field.id === selfFieldId) {
        throw new UnprocessableEntityException(
          'An AI field cannot reference its own field — it would create a cycle',
        );
      }
      if (field.type === 'ai') {
        dependencyFieldIds.push(field.id); // own-cycle branch below covers this
        continue;
      }
      if (!FieldsService.AI_DEPENDABLE_FIELD_TYPES.has(field.type)) {
        throw new UnprocessableEntityException(
          `prompt references "${ref}", a ${field.type} field — AI fields cannot depend on a computed field (formula/rollup/lookup) in v1, since a change to it would not trigger recompute`,
        );
      }
      dependencyFieldIds.push(field.id);
    }
    if (unknownRefs.length > 0) {
      throw new UnprocessableEntityException(
        `prompt references unknown field(s): ${unknownRefs.join(', ')}`,
      );
    }

    // Cycle check: this field's prompt must not depend, directly or
    // transitively (through other AI fields), on itself. Only reachable on
    // update — see selfFieldId's doc above.
    if (selfFieldId) {
      const aiDeps = new Map(
        live
          .filter((f) => f.type === 'ai')
          .map((f) => [
            f.id,
            ((f.config as Record<string, unknown>)['dependency_field_ids'] as string[] | undefined) ?? [],
          ]),
      );
      aiDeps.set(selfFieldId, dependencyFieldIds); // this save's fresh deps, not the stale stored ones
      const reachesSelf = (ids: string[], depth: number): boolean => {
        if (depth > 5) {
          throw new UnprocessableEntityException('AI field prompt chains are limited to 5 levels');
        }
        for (const id of ids) {
          if (id === selfFieldId) return true;
          const nested = aiDeps.get(id);
          if (nested && reachesSelf(nested, depth + 1)) return true;
        }
        return false;
      };
      if (reachesSelf(dependencyFieldIds, 1)) {
        throw new UnprocessableEntityException(
          'An AI field prompt cannot depend, directly or transitively, on another AI field that depends on it — this would create a recompute cycle',
        );
      }
    }

    return { prompt, output, dependency_field_ids: dependencyFieldIds };
  }

  /** Types a lookup can surface — no chains (lookup-of-lookup) or nested relations in v1. */
  private static readonly LOOKUPABLE = new Set([
    'title',
    'text',
    'number',
    'checkbox',
    'date',
    'select',
    'multi_select',
    'workflow',
    'url',
    'email',
  ]);

  /** Resolves the related database behind a relation field of THIS database, or 422s. */
  private async resolveRelationTargetDb(
    databaseId: string,
    relationFieldId: string | undefined,
  ): Promise<string> {
    const relationField = relationFieldId
      ? await this.db.query.fields.findFirst({
          where: and(
            eq(fields.id, relationFieldId),
            eq(fields.databaseId, databaseId),
            isNull(fields.deletedAt),
          ),
        })
      : undefined;
    if (!relationField || relationField.type !== 'relation') {
      throw new UnprocessableEntityException(
        'relation_field_id must be a relation field of this database',
      );
    }
    const relConfig = relationField.config as { relation_id: string; side: 'a' | 'b' };
    // #1070 — the relation must have THIS database on the field's own side, so a
    // relation_id pointing at another database (or tenant) resolves to nothing.
    const relation = await this.db.query.relations.findFirst({
      where: and(
        eq(relations.id, relConfig.relation_id),
        eq(relConfig.side === 'b' ? relations.databaseBId : relations.databaseAId, databaseId),
      ),
    });
    if (!relation)
      throw new UnprocessableEntityException('The underlying relation no longer exists');
    return relConfig.side === 'a' ? relation.databaseBId : relation.databaseAId;
  }

  /**
   * #1070 — a lookup/rollup materializes the related database's values onto this
   * one. Reads are narrowed (#503/#778), but someone who cannot read the related
   * database must not be able to create one at all.
   */
  private async assertRelatedDbReadable(membership: Membership | undefined, targetDbId: string) {
    if (!membership) return;
    const targetDb = await this.db.query.databases.findFirst({
      where: eq(databases.id, targetDbId),
      columns: { id: true, spaceId: true },
    });
    if (!targetDb || (await this.access.effectiveForDatabase(membership, targetDb)) === null) {
      throw new ForbiddenException('You need access to the related database to look up or roll up its fields');
    }
  }

  /** MN-040: the relation must live on this database; the target field on the related one. */
  /** #579 — number's config (including `bins`, once configured) is a real shape, not free-form JSON. */
  private assertNumberConfig(config: Record<string, unknown>) {
    const result = numberConfigSchema.safeParse(config);
    if (!result.success) {
      throw new UnprocessableEntityException(
        result.error.issues[0]?.message ?? 'invalid number field config',
      );
    }
  }

  /** #229 — see the create()-side comment for why text needs this now too. */
  private assertTextConfig(config: Record<string, unknown>) {
    const result = textConfigSchema.safeParse(config);
    if (!result.success) {
      throw new UnprocessableEntityException(result.error.issues[0]?.message ?? 'invalid text field config');
    }
  }

  /**
   * #229 — deterministic name so toggling off can find and drop the exact index
   * this field created; fieldId is a server-generated UUID (never user text), so
   * it's safe to fold straight into a raw identifier. Kept under Postgres' 63-char
   * identifier limit ("field_unique_" + 32 hex chars = 45).
   */
  private uniqueIndexName(fieldId: string): string {
    if (!/^[0-9a-f-]{36}$/.test(fieldId)) throw new Error('invalid field id');
    return `field_unique_${fieldId.replace(/-/g, '')}`;
  }

  /**
   * The expression the unique index (and the conflict scan) both key on.
   * `unique_normalize` folds case/whitespace so "SKU-1" and " sku-1 " collide —
   * see textConfigSchema's uniqueConfigFields doc. Numbers round-trip through
   * ->> as their canonical JSON text form either way, so normalization is a
   * text-only concern in practice.
   */
  private uniqueValueExpr(fieldId: string, normalize: boolean): string {
    const raw = `values->>'${fieldId}'`;
    return normalize ? `lower(trim(${raw}))` : raw;
  }

  /**
   * #229 AC1 — toggling Unique on scans existing LIVE records instead of
   * silently enabling; reports every conflicting group so the caller can name
   * the colliding records rather than just "duplicates exist". Empty/absent
   * values never conflict (multiple blanks are always permitted).
   */
  private async scanUniqueConflicts(databaseId: string, fieldId: string, normalize: boolean) {
    const rows = await this.db.query.records.findMany({
      where: and(
        eq(records.databaseId, databaseId),
        isNull(records.deletedAt),
        sql`${records.values} ? ${fieldId}`,
      ),
      columns: { id: true, number: true, title: true, values: true },
    });
    const groups = new Map<string, Array<{ id: string; number: number | null; title: string }>>();
    for (const row of rows) {
      const raw = (row.values as Record<string, unknown>)[fieldId];
      if (raw === null || raw === undefined || raw === '') continue;
      const key = normalize ? String(raw).trim().toLowerCase() : String(raw);
      if (key === '') continue;
      const group = groups.get(key) ?? [];
      group.push({ id: row.id, number: row.number, title: row.title });
      groups.set(key, group);
    }
    return [...groups.entries()]
      .filter(([, group]) => group.length > 1)
      .map(([value, group]) => ({ value, records: group }));
  }

  /**
   * #229 AC5 — the app-level scan above can't stop a concurrent insert racing
   * in between the scan and this call, so the real guarantee is this DB-level
   * partial unique index. CONCURRENTLY can't run inside a transaction (callers
   * must invoke this outside one); IF NOT EXISTS makes re-toggling on idempotent.
   */
  private async createUniqueIndex(databaseId: string, fieldId: string, normalize: boolean) {
    const name = this.uniqueIndexName(fieldId);
    const expr = this.uniqueValueExpr(fieldId, normalize);
    await this.db.execute(
      sql.raw(
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "${name}" ON records ((${expr})) ` +
          `WHERE database_id = '${databaseId}' AND deleted_at IS NULL AND values ? '${fieldId}'`,
      ),
    );
  }

  /** #229 AC6 — turning the flag off drops the constraint without touching any data. */
  private async dropUniqueIndex(fieldId: string) {
    const name = this.uniqueIndexName(fieldId);
    await this.db.execute(sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS "${name}"`));
  }

  /**
   * Shared by create() (a brand-new field can be born already marked Unique —
   * no scan needed, there are no values yet) and update()'s text/number
   * branches (toggling an existing field, where a scan is the whole point).
   */
  private async applyUniqueToggle(
    databaseId: string,
    fieldId: string,
    wasUnique: boolean,
    willBeUnique: boolean,
    normalize: boolean,
  ) {
    if (wasUnique === willBeUnique) return;
    if (willBeUnique) {
      const conflicts = await this.scanUniqueConflicts(databaseId, fieldId, normalize);
      if (conflicts.length > 0) {
        const sample = conflicts[0]!;
        const names = sample.records.map((r) => `#${r.number} ("${r.title}")`).join(', ');
        throw new ConflictException(
          `Can't enable Unique — ${conflicts.length} value${conflicts.length === 1 ? '' : 's'} already ` +
            `repeat${conflicts.length === 1 ? 's' : ''} across existing records. Example: "${sample.value}" is shared by ${names}.`,
        );
      }
      await this.createUniqueIndex(databaseId, fieldId, normalize);
    } else {
      await this.dropUniqueIndex(fieldId);
    }
  }

  private async assertLookupConfig(databaseId: string, config: Record<string, unknown>, membership?: Membership) {
    const targetApiName = config['target_field_api_name'] as string | undefined;
    const targetDbId = await this.resolveRelationTargetDb(
      databaseId,
      config['relation_field_id'] as string | undefined,
    );
    await this.assertRelatedDbReadable(membership, targetDbId);
    const targetField = await this.db.query.fields.findFirst({
      where: and(
        eq(fields.databaseId, targetDbId),
        eq(fields.apiName, targetApiName ?? ''),
        isNull(fields.deletedAt),
      ),
    });
    if (!targetField) {
      throw new UnprocessableEntityException(
        'target_field_api_name does not exist on the related database',
      );
    }
    if (!FieldsService.LOOKUPABLE.has(targetField.type)) {
      throw new UnprocessableEntityException(`Cannot look up ${targetField.type} fields`);
    }
  }

  /**
   * #475 — a select/workflow field's `default`, if present, must name a real
   * option of THIS field. Checked at configure time so `fieldDefaultValue`
   * (packages/schemas/src/fields.ts) can trust whatever it finds in storage,
   * the same contract every other type's default already relies on.
   */
  private assertSelectDefaultOption(
    config: Record<string, unknown>,
    optionIds: ReadonlySet<string>,
  ): void {
    const def = config['default'];
    if (def === undefined || def === null) return;
    if (typeof def !== 'string' || !optionIds.has(def)) {
      throw new UnprocessableEntityException(
        "default must be the id of one of this field's options",
      );
    }
  }

  static readonly ROLLUP_OPS = new Set(['count', 'sum', 'avg', 'min', 'max', 'first', 'last', 'collect']);

  /**
   * #286: field types a first/last rollup may ORDER BY. Ordering by a
   * multi-value or opaque field (relation, multi_select, files, rich text) has
   * no single defensible answer, so it is refused at config time instead of
   * quietly resolving to null forever.
   */
  static readonly ROLLUP_ORDER_BY_TYPES = new Set([
    'number',
    'date',
    'text',
    'title',
    'select',
    'workflow',
    'checkbox',
    'email',
    'url',
    'id',
    'created_at',
    'updated_at',
  ]);

  /**
   * MN-064: count needs no target; sum/avg/min/max aggregate a NUMBER field on
   * the related database. MN-295: an optional `filter` (the same AST used for
   * saved views / POST /records/query) is validated against the RELATED
   * database's live fields — reusing query-compiler's compileFilter() itself
   * as the validator (its `err()` throws are already the right shape for a
   * config 422), rather than re-implementing field/op/option-id checks here.
   */
  /**
   * ticket #1200 — the format rules a formula's config must satisfy, beyond the zod shape: `currency` is a money
   * amount, so it needs a NUMBER result and an explicit 3-letter ISO code. A number field defaults a blank code to USD at
   * display time; a formula must not, because that is a silently wrong currency on a quote.
   */
  private assertFormulaFormat(config: Record<string, unknown>): Record<string, unknown> {
    const parsed = formulaConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new UnprocessableEntityException(parsed.error.issues[0]?.message ?? 'invalid formula field config');
    }
    if (config['format'] !== 'currency') return config;
    if (config['result_type'] !== 'number') {
      throw new UnprocessableEntityException(
        `A currency formula must return a number — this one returns ${String(config['result_type'] ?? 'text')}`,
      );
    }
    const code = config['currency_code'];
    if (typeof code !== 'string' || !/^[A-Za-z]{3}$/.test(code)) {
      throw new UnprocessableEntityException('A currency formula needs a 3-letter currency_code (for example USD)');
    }
    return { ...config, currency_code: code.toUpperCase() };
  }

  /**
   * ticket #1200 — rollups (on any database) whose target is this formula. Found by the target's api_name and confirmed
   * through the rollup's relation, because the same api_name can exist on unrelated databases.
   */
  private async rollupsReadingField(
    databaseId: string,
    apiName: string,
  ): Promise<Array<{ id: string; databaseId: string; displayName: string; op: string | undefined }>> {
    const candidates = await this.db.query.fields.findMany({
      where: and(
        eq(fields.type, 'rollup'),
        isNull(fields.deletedAt),
        sql`${fields.config}->>'target_field_api_name' = ${apiName}`,
      ),
    });
    const found: Array<{ id: string; databaseId: string; displayName: string; op: string | undefined }> = [];
    for (const c of candidates) {
      try {
        const cfg = c.config as { relation_field_id?: string; op?: string };
        const target = await this.resolveRelationTargetDb(c.databaseId, cfg.relation_field_id);
        if (target === databaseId) found.push({ id: c.id, databaseId: c.databaseId, displayName: c.displayName, op: cfg.op });
      } catch {
        // dangling relation — it reads nothing, so it is not a dependent
      }
    }
    return found;
  }

  /**
   * ticket #1200 — re-saving a formula must not quietly break a rollup that sums it. If the new expression returns
   * something other than a number, or reaches a lookup (so it stops being materialized), the rollup would compute nothing
   * with a 200; refuse and name the rollup instead. A `count` rollup never reads the target's value, so it is exempt.
   */
  private async assertFormulaStillRollupable(
    databaseId: string,
    field: { id: string; apiName: string },
    next: Record<string, unknown>,
  ): Promise<void> {
    const aggregating = (await this.rollupsReadingField(databaseId, field.apiName)).filter(
      (r) => r.op !== 'count' && r.op !== 'first' && r.op !== 'last' && r.op !== 'collect',
    );
    if (aggregating.length === 0) return;
    const defs = await this.recordsService.fieldDefs(databaseId);
    const swapped = defs.map((d) => (d.id === field.id ? { ...d, config: next } : d));
    const self = swapped.find((d) => d.id === field.id)!;
    const numeric = isNumericRollupTarget({ type: 'formula', config: next });
    if (numeric && formulaDependsOnlyOnOwnRecord(self, new Map(swapped.map((d) => [d.api_name, d])))) return;
    const names = aggregating.map((r) => `"${r.displayName}"`).join(', ');
    throw new UnprocessableEntityException(
      numeric
        ? `Cannot save this formula: it now reads a lookup, so its value is no longer stored per record, and ${names} sums it. Change or delete ${names} first`
        : `Cannot save this formula: it no longer returns a number, and ${names} sums it. Change or delete ${names} first`,
    );
  }

  /**
   * ticket #1256 — what a rollup's own number format may be. Mutates `config`, like the rest of assertRollupConfig.
   *  - `format_inherited` is the read path's marker (see rollup-format.ts). A client that read the config and sends it
   *    back is not choosing a format, so the marker and the inherited keys it rides with are dropped, not stored.
   *  - `null` on a format key clears an explicit format, so a user can go back to inheriting.
   *  - A format on any op but sum/avg/min/max is REFUSED rather than ignored: a count is a plain integer, and silently
   *    storing a currency on it would look like a setting that did nothing.
   *  - currency needs a 3-letter code, as for a formula: no silent USD on a money total.
   */
  private assertRollupFormat(config: Record<string, unknown>, op: string): void {
    if (config['format_inherited'] === true) {
      for (const key of NUMBER_FORMAT_KEYS) delete config[key];
    }
    delete config['format_inherited'];
    for (const key of NUMBER_FORMAT_KEYS) if (config[key] === null) delete config[key];
    if (NUMBER_FORMAT_KEYS.every((key) => config[key] === undefined)) return;
    if (!rollupInheritsFormat(op)) {
      throw new UnprocessableEntityException(
        `rollup op "${op}" cannot take a number format — only sum, avg, min and max return a number that can be shown as currency or percent (a count is always a plain integer)`,
      );
    }
    const parsed = rollupConfigSchema.pick({ format: true, currency_code: true, precision: true }).safeParse(config);
    if (!parsed.success) {
      throw new UnprocessableEntityException(parsed.error.issues[0]?.message ?? 'invalid rollup number format');
    }
    if (config['format'] === 'currency') {
      const code = config['currency_code'];
      if (typeof code !== 'string' || !/^[A-Za-z]{3}$/.test(code)) {
        throw new UnprocessableEntityException('A currency rollup needs a 3-letter currency_code (for example EUR)');
      }
      config['currency_code'] = code.toUpperCase();
    }
  }

  private async assertRollupConfig(databaseId: string, config: Record<string, unknown>, membership?: Membership) {
    const op = config['op'] as string | undefined;
    if (!op || !FieldsService.ROLLUP_OPS.has(op)) {
      throw new UnprocessableEntityException(
        'rollup op must be one of count, sum, avg, min, max, first, last, collect',
      );
    }
    this.assertRollupFormat(config, op);
    const targetApiName = config['target_field_api_name'] as string | undefined | null;
    const targetDbId = await this.resolveRelationTargetDb(
      databaseId,
      config['relation_field_id'] as string | undefined,
    );
    await this.assertRelatedDbReadable(membership, targetDbId);

    // #286: first/last is a DIFFERENT contract from the aggregates — it needs an
    // ordering field, and its target field is the value to RETURN (any type, or
    // none at all for a link to the record), not a number to aggregate.
    if (isPickOneOp(op)) {
      const orderByApiName = config['order_by_field_api_name'] as string | undefined | null;
      if (!orderByApiName) {
        throw new UnprocessableEntityException(
          `rollup op "${op}" needs an order_by_field_api_name (the field to order the related records by)`,
        );
      }
      const orderByType = await this.rollupFieldType(targetDbId, orderByApiName);
      if (!orderByType) {
        throw new UnprocessableEntityException(
          'order_by_field_api_name does not exist on the related database',
        );
      }
      if (!FieldsService.ROLLUP_ORDER_BY_TYPES.has(orderByType)) {
        // formula/rollup/lookup are excluded on purpose, not by oversight: a
        // lookup is never stored, and a formula/rollup only lands in
        // `computed_values` under conditions this ordering can't check — so
        // allowing them would order by null for some rows and look like data
        // loss. Refusing with a reason beats a field that quietly never works.
        throw new UnprocessableEntityException(
          `rollup "${op}" cannot order by a ${orderByType} field — pick a field with a single stored, comparable value`,
        );
      }
      // Omitted target = "return a link to the record itself", which the founder
      // asked for explicitly; so unlike the aggregates it is NOT an error.
      const targetType = targetApiName
        ? await this.rollupFieldType(targetDbId, targetApiName)
        : null;
      if (targetApiName && !targetType) {
        throw new UnprocessableEntityException(
          'target_field_api_name does not exist on the related database',
        );
      }
      const filterNode = config['filter'] as FilterNode | undefined;
      if (filterNode) await this.assertRollupFilter(targetDbId, filterNode);
      /*
       * #300: record how the materialized sort key COMPARES, so query-compiler
       * can cast it. Derived here rather than at query time because the query
       * compiler has only this database's field defs — resolving the related
       * database's target field on every sort would be a round trip per query,
       * for a value that only changes when this config does.
       *
       * Written on validate (which runs for both create and update), so
       * changing the shown field re-derives it instead of leaving a stale cast.
       */
      config['value_type'] = pickOneValueType(targetType);
      return;
    }

    if (op !== 'count' || targetApiName) {
      if (!targetApiName) {
        throw new UnprocessableEntityException(`rollup op "${op}" needs a target_field_api_name`);
      }
      const targetField = await this.db.query.fields.findFirst({
        where: and(
          eq(fields.databaseId, targetDbId),
          eq(fields.apiName, targetApiName),
          isNull(fields.deletedAt),
        ),
      });
      if (!targetField) {
        throw new UnprocessableEntityException(
          'target_field_api_name does not exist on the related database',
        );
      }
      // #234 — collect gathers an ATTACHMENT field's files across every
      // matching related record; it has nothing to do with the number-only
      // aggregates below, so it gets its own type check rather than falling
      // into "not a number" with a confusing error.
      if (op === 'collect') {
        if (targetField.type !== 'attachment') {
          throw new UnprocessableEntityException(
            `rollup "collect" aggregates attachment fields, not ${targetField.type}`,
          );
        }
      } else if (op !== 'count' && !isNumericRollupTarget(targetField)) {
        throw new UnprocessableEntityException(
          targetField.type === 'formula'
            ? `rollup "${op}" aggregates number fields, or formulas that return a number — "${targetField.displayName}" returns ${String((targetField.config as { result_type?: string }).result_type ?? 'text')}`
            : `rollup "${op}" aggregates number fields, not ${targetField.type}`,
        );
      } else if (op !== 'count' && targetField.type === 'formula') {
        // ticket #1200: a formula's value reaches a rollup only through `computed_values`, which is written for a formula
        // only if it never reads a lookup (formulaDependsOnlyOnOwnRecord — the same rule that gates sorting by one).
        // Past that line the sum would skip every record with no stored value and say nothing, so name the reason here.
        const targetDefs = await this.recordsService.fieldDefs(targetDbId);
        const def = targetDefs.find((d) => d.id === targetField.id);
        if (def && !formulaDependsOnlyOnOwnRecord(def, new Map(targetDefs.map((d) => [d.api_name, d])))) {
          throw new UnprocessableEntityException(
            `rollup "${op}" cannot aggregate formula "${targetField.displayName}" — it reads a lookup, whose value is not stored per record, so the sum would silently skip it. Aggregate the underlying number field instead`,
          );
        }
      }
    }

    const filter = config['filter'] as FilterNode | undefined;
    if (filter) await this.assertRollupFilter(targetDbId, filter);
  }

  /**
   * #286: the type of a field on the RELATED database, or null if it has none.
   * Goes through recordsService.fieldDefs (not a raw `fields` query) so the
   * system fields from the #351 registry — `number`/`id`, `created_at`,
   * `updated_at` — resolve too. "Last Ticket by ID" is the headline example in
   * the ticket, and `number` has no stored `fields` row at all.
   */
  private async rollupFieldType(targetDbId: string, apiName: string): Promise<string | null> {
    const defs = await this.recordsService.fieldDefs(targetDbId);
    const found = defs.find((d) => d.api_name === apiName);
    if (found) return found.type;
    // fieldDefs() returns only stored rows; the registry's purely-synthetic
    // system fields (notably `number`) have none, and "Last Ticket by ID" is the
    // ticket's headline example. Additive, so a real field of the same name wins.
    return (
      systemFieldDefsFor(defs.map((d) => d.api_name)).find((d) => d.api_name === apiName)?.type ??
      null
    );
  }

  /** MN-295: compiles the rollup's filter against the related database's fields, purely
   * for validation — the resulting SQL is discarded here; the real evaluation happens in
   * RecordsService (attachRollups / computeRollupValuesForChunk) at read/recompute time. */
  private async assertRollupFilter(targetDbId: string, filter: FilterNode) {
    const targetDefs = await this.recordsService.fieldDefs(targetDbId);
    const ctx: CompilerContext = {
      defs: new Map(targetDefs.map((d) => [d.api_name, d])),
      currentUserId: '',
    };
    const pruned = activeFilter(filter);
    if (!pruned) return; // every condition disabled — same as no filter

    // A rollup's aggregate is materialized once and shared across every viewer
    // (RecordsService.recomputeRollupsForRelationField), not recomputed per
    // request — so a "me" value (which view/query filters resolve against
    // whichever user is asking) has no well-defined meaning here. Reject it
    // explicitly rather than silently resolving "me" against a placeholder.
    const meField = findMeReference(pruned, ctx);
    if (meField) {
      throw new UnprocessableEntityException(
        `rollup filter on "${meField}" cannot use "me" — rollups are materialized once and shared across every viewer, not scoped per-viewer`,
      );
    }

    const where = compileFilter(pruned, ctx);

    /*
     * Ticket #1314 — compiling is not running. The filter above is a string of SQL until a database plans it, and one that
     * compiled here once failed on every read ("column does not exist") while this method answered 201. So run it, against the
     * related database, selecting nothing (`LIMIT 0` still has Postgres resolve every column and cast): a filter the engine
     * cannot execute is refused HERE, with a 422 the caller can read, instead of being stored and failing later for everyone.
     * The error text is the driver's own message, never the query.
     */
    try {
      await this.db
        .select({ id: records.id })
        .from(records)
        .where(and(eq(records.databaseId, targetDbId), isNull(records.deletedAt), where))
        .limit(0);
    } catch (err) {
      throw new UnprocessableEntityException(
        `rollup filter cannot be evaluated against the related database (${safeErrorText(err)}). Change or remove the filter`,
      );
    }
  }

  /** Soft-delete lookups AND rollups that point at a deleted target field or severed relation field. */
  async removeDependentLookups(db: Db, opts: { relationFieldIds?: string[]; targetField?: Field }) {
    const lookups = await db.query.fields.findMany({
      where: and(inArray(fields.type, ['lookup', 'rollup']), isNull(fields.deletedAt)),
    });
    const doomed: string[] = [];
    for (const lookup of lookups) {
      const config = lookup.config as {
        relation_field_id?: string;
        target_field_api_name?: string;
      };
      if (opts.relationFieldIds?.includes(config.relation_field_id ?? '')) doomed.push(lookup.id);
      if (opts.targetField && config.target_field_api_name === opts.targetField.apiName) {
        // Same api_name may exist elsewhere; confirm the relation actually points at the target's db.
        const relationField = await db.query.fields.findFirst({
          where: eq(fields.id, config.relation_field_id ?? ''),
        });
        const relConfig = relationField?.config as
          { relation_id?: string; side?: 'a' | 'b' } | undefined;
        if (!relConfig?.relation_id) continue;
        const relation = await db.query.relations.findFirst({
          where: eq(relations.id, relConfig.relation_id),
        });
        if (!relation) continue;
        const targetDbId = relConfig.side === 'a' ? relation.databaseBId : relation.databaseAId;
        if (targetDbId === opts.targetField.databaseId) doomed.push(lookup.id);
      }
    }
    if (doomed.length) {
      await db.update(fields).set({ deletedAt: new Date() }).where(inArray(fields.id, doomed));
    }
    return doomed.length;
  }

  private async withOptions(db: Db, field: Field) {
    // Never let a stored secret webhook header value leave in a button's config (#249).
    const presented = { ...field, config: presentFieldConfig(field.config) };
    if (!OPTIONED_FIELD_TYPES.has(presented.type)) return presented;
    const options = await db.query.selectOptions.findMany({
      where: eq(selectOptions.fieldId, presented.id),
      orderBy: OPTION_ORDER,
    });
    return { ...presented, options };
  }

  async update(
    databaseId: string,
    fieldId: string,
    patch: { display_name?: string; description?: string | null; config?: Record<string, unknown>; position?: number },
    /** #1070 — same contract as create()'s `membership`. */
    membership?: Membership,
  ) {
    const field = await this.getField(databaseId, fieldId);
    const description = this.checkedDescription(patch.description);
    // A system field's schema (name, type, position) is fixed — but its per-view
    // LAYOUT config is not schema. The record page needs to toggle entity_zones /
    // entity_hidden on the audit fields to show them (MN-126), so allow a
    // config-only patch on system fields while still refusing name/position edits.
    // #704: a description is neither name, type nor position, so a system field can carry one (it explains what the column is).
    if (field.isSystem) {
      if (patch.display_name !== undefined || patch.position !== undefined) {
        throw new UnprocessableEntityException('System fields cannot be renamed or reordered');
      }
      if (!patch.config && description === undefined) return this.withOptions(this.db, field);
      // Resolve write-only header presence flags against the stored config so an
      // unrelated edit can't clobber a secret webhook header to a sentinel (#249).
      const restored = patch.config ? restoreFieldConfig(patch.config, field.config) : undefined;
      const [updated] = await this.db
        .update(fields)
        .set({ ...(restored ? { config: { ...(field.config as object), ...restored } } : {}), ...(description !== undefined ? { description } : {}) })
        .where(eq(fields.id, fieldId))
        .returning();
      return this.withOptions(this.db, updated!);
    }

    if (patch.display_name !== undefined) {
      await this.assertUniqueDisplayName(databaseId, patch.display_name, fieldId);
    }
    // MN-130: the title field's config is a computed-name descriptor, not a merge
    // target — `freetext` must fully clear a prior template, and `computed`
    // compiles `source` into a fresh {ast, result_type}. Replace it wholesale
    // (instead of the shallow merge the generic path does), and backfill every
    // record's title when the resulting mode is `computed` (or the template
    // changed) so existing rows aren't left on their old names.
    let backfillTitles = false;
    let recompiledFormula = false;
    let rollupConfigChanged = false;
    let nextConfig: object | undefined;
    // #1070 — a relation field's relation_id/side are written by RelationsService
    // when the relation is created; through this generic config merge they would
    // let a field point at any relation, another tenant's included. Echoing the
    // stored values back (a client saving the whole config) is still fine.
    if (field.type === 'relation' && patch.config !== undefined) {
      const stored = field.config as Record<string, unknown>;
      for (const key of ['relation_id', 'side']) {
        if (key in patch.config && patch.config[key] !== stored[key]) {
          throw new UnprocessableEntityException(`A relation field's ${key} cannot be changed`);
        }
      }
    }
    // #1070 — re-pointing a lookup/rollup at other data is a creation as far as
    // access goes, so it needs read access on the related database; editing
    // anything else about an existing one does not.
    const retargets = (stored: Record<string, unknown>, next: Record<string, unknown>) =>
      ['relation_field_id', 'target_field_api_name', 'order_by_field_api_name', 'op', 'filter'].some(
        (k) => k in next && JSON.stringify(next[k]) !== JSON.stringify(stored[k]),
      );
    if (field.type === 'title' && patch.config !== undefined) {
      nextConfig = await this.compileTitleConfig(databaseId, field, patch.config);
      backfillTitles = (nextConfig as { name_mode?: string }).name_mode === 'computed';
    } else if (field.type === 'formula' && patch.config !== undefined) {
      // A formula's config is a COMPILED artifact — `expression` plus the `ast`
      // and `result_type` derived from it at save time — so it is not a merge
      // target. The generic shallow merge below kept the OLD `ast` next to the
      // NEW `expression`: the field displayed one formula and computed another,
      // silently, with a 200. Recompile (which also re-validates: a bad
      // expression is now a 422 instead of stored garbage) and replace wholesale,
      // exactly as the title field already does.
      //
      // `expression` is defaulted from the stored config so a config-only patch
      // that touches just `format` (#190's percent toggle) doesn't blank the
      // formula.
      const stored = field.config as Record<string, unknown>;
      const merged = {
        ...stored,
        ...patch.config,
        expression: patch.config['expression'] ?? stored['expression'] ?? '',
      };
      // compileFormulaConfig returns ONLY { expression, ast, result_type }, so the
      // compiled trio is layered OVER `merged` rather than replacing it — otherwise
      // a percent toggle (#190's `format`) would be dropped on every save.
      const compiled = await this.compileFormulaConfig(databaseId, merged, field.apiName);
      nextConfig = this.assertFormulaFormat({ ...merged, ...compiled });
      await this.assertFormulaStillRollupable(databaseId, field, nextConfig as Record<string, unknown>);
      recompiledFormula = String(merged.expression) !== String(stored['expression'] ?? '');
    } else if (field.type === 'rollup' && patch.config !== undefined) {
      /*
       * #300: a rollup's config was never re-validated on update — only on
       * create. That was survivable while every rollup was numeric, but a
       * first/last rollup now carries a derived `value_type` telling the query
       * compiler how to CAST its stored sort key. Re-pointing the shown field
       * from a number to text through this path would have left the old cast in
       * place, so sorting would either error or silently order by garbage.
       *
       * assertRollupConfig re-derives value_type as part of validating, so this
       * both closes the staleness and gives rollup updates the same 422s create
       * already gives (a target field that doesn't exist stops being a
       * write-anything-you-like patch).
       */
      const restored = restoreFieldConfig(patch.config, field.config);
      const merged = { ...(field.config as Record<string, unknown>), ...restored };
      const stored = field.config as Record<string, unknown>;
      await this.assertRollupConfig(databaseId, merged, retargets(stored, patch.config) ? membership : undefined);
      nextConfig = merged;
      // The stored sort key was computed under the OLD config — recompute it,
      // for the same reason a recompiled formula is re-materialized below.
      rollupConfigChanged = JSON.stringify(merged) !== JSON.stringify(field.config);
    } else if (field.type === 'ai' && patch.config !== undefined) {
      // #571 — same "compiled artifact, not a merge target" shape as formula:
      // dependency_field_ids is derived from `prompt`, never client-supplied,
      // so a config-only patch (e.g. changing `output`) must still re-default
      // `prompt` from the stored value or it would blank on every save.
      const stored = field.config as Record<string, unknown>;
      const merged = {
        ...stored,
        ...patch.config,
        prompt: patch.config['prompt'] ?? stored['prompt'] ?? '',
      };
      nextConfig = await this.assertAiFieldConfig(databaseId, merged, field.id);
      // #571 AC — recompute is triggered by a write to a DEPENDENCY field, not
      // by editing the prompt itself. A prompt edit deliberately does NOT
      // eagerly re-run the model across every existing record (unlike
      // formula/rollup's cheap, free recompute, an LLM call per row is real
      // cost) — existing rows keep their last-computed value, now stale
      // against the new prompt, until their next dependency write. Flagged as
      // a known v1 gap on the ticket rather than silently building it.
    } else if (
      (field.type === 'select' || field.type === 'workflow') &&
      patch.config !== undefined
    ) {
      // #475 — unlike create(), the field's options already exist by the time
      // anyone PATCHes its config, so `default` is validated by id here, not
      // by label.
      const restored = restoreFieldConfig(patch.config, field.config);
      const merged = { ...(field.config as Record<string, unknown>), ...restored };
      const optionIds = new Set(
        (
          await this.db.query.selectOptions.findMany({
            where: eq(selectOptions.fieldId, fieldId),
            columns: { id: true },
          })
        ).map((o) => o.id),
      );
      this.assertSelectDefaultOption(merged, optionIds);
      nextConfig = merged;
    } else if (field.type === 'number' && patch.config !== undefined) {
      // #579 — closes the pre-existing generic-shallow-merge gap for this type
      // (see the create()-side comment above for the full finding).
      const restored = restoreFieldConfig(patch.config, field.config);
      const merged = { ...(field.config as Record<string, unknown>), ...restored };
      this.assertNumberConfig(merged);
      // #229 — scan-then-toggle happens BEFORE the config is persisted below, so
      // a rejected toggle (conflicts found) never leaves the flag half-set.
      await this.applyUniqueToggle(
        databaseId,
        fieldId,
        Boolean((field.config as Record<string, unknown>)['unique']),
        Boolean(merged['unique']),
        merged['unique_normalize'] !== false,
      );
      nextConfig = merged;
    } else if (field.type === 'text' && patch.config !== undefined) {
      // #229 — text had no dedicated update() branch before (fell through to
      // the generic shallow merge below); Unique needs one, same as number's.
      const restored = restoreFieldConfig(patch.config, field.config);
      const merged = { ...(field.config as Record<string, unknown>), ...restored };
      const parsed = textConfigSchema.safeParse(merged);
      if (!parsed.success) {
        throw new UnprocessableEntityException(
          parsed.error.issues[0]?.message ?? 'invalid text field config',
        );
      }
      await this.applyUniqueToggle(
        databaseId,
        fieldId,
        Boolean((field.config as Record<string, unknown>)['unique']),
        Boolean(merged['unique']),
        merged['unique_normalize'] !== false,
      );
      nextConfig = merged;
    } else if (
      field.type === 'lookup' &&
      patch.config !== undefined &&
      retargets(field.config as Record<string, unknown>, patch.config)
    ) {
      // #1070 — a lookup had no update branch, so the generic merge below let a
      // PATCH re-point it at any relation field and target, unchecked.
      const restored = restoreFieldConfig(patch.config, field.config);
      const merged = { ...(field.config as Record<string, unknown>), ...restored };
      await this.assertLookupConfig(databaseId, merged, membership);
      nextConfig = merged;
    } else {
      const restored = patch.config ? restoreFieldConfig(patch.config, field.config) : undefined;
      nextConfig = restored ? { ...(field.config as object), ...restored } : undefined;
    }
    const [updated] = await this.db
      .update(fields)
      .set({
        displayName: patch.display_name,
        config: nextConfig,
        position: patch.position,
        // #704: undefined leaves the column alone (drizzle skips it), null clears it
        description,
      })
      .where(eq(fields.id, fieldId))
      .returning();
    // Best-effort/isolated (mirrors backfillFormulaField): a large-DB rename must
    // never fail the config-save the caller is waiting on. Chunked internally.
    if (backfillTitles) {
      await this.recordsService.recomputeTitlesForAllRecords(databaseId).catch(() => undefined);
    }
    // The materialized sort key (computed_values) was written from the OLD
    // expression, so without this a re-saved formula would sort by the previous
    // formula until each record happened to be written again. Same best-effort
    // isolation as backfillFormulaField — a big database must not fail the save.
    if (recompiledFormula) {
      await this.recordsService
        .materializeFormulaFieldForAllRecords(databaseId, fieldId)
        .catch(() => undefined);
      // ticket #1200: a rollup that sums this formula, on ANOTHER database, holds a materialized total built from the old
      // expression — recompute it now that every record carries the new value, or it stays wrong until a link next moves.
      for (const rollup of await this.rollupsReadingField(databaseId, field.apiName)) {
        await this.recordsService
          .recomputeRollupFieldForAllRecords(rollup.databaseId, rollup.id)
          .catch(() => undefined);
      }
    }
    // #300: same reasoning for a rollup whose config actually changed.
    if (rollupConfigChanged) {
      await this.recordsService
        .recomputeRollupFieldForAllRecords(databaseId, fieldId)
        .catch(() => undefined);
    }
    return this.withOptions(this.db, updated!);
  }

  /**
   * MN-130: validate + compile a title field's computed-name config. `freetext`
   * stores the bare mode (clearing any prior template). `computed` compiles the
   * `source` template through the SAME formula path formula fields use
   * (compileFormulaConfig, passing the title's own api_name as `selfApiName` so a
   * `{Name}` self-reference is rejected as a cycle), then restricts which
   * cross-record references it may make — see assertTitleRefs (#132: lookup/rollup
   * allowed, direct relation traversal still rejected).
   */
  private async compileTitleConfig(
    databaseId: string,
    field: Field,
    config: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const parsed = titleConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new UnprocessableEntityException(
        `Title config error: ${parsed.error.issues[0]?.message}`,
      );
    }
    if (parsed.data.name_mode !== 'computed') return { name_mode: 'freetext' };
    const source = (parsed.data.source ?? '').trim();
    if (!source) {
      throw new UnprocessableEntityException('A computed name needs a template expression');
    }
    const compiled = await this.compileFormulaConfig(
      databaseId,
      { expression: source },
      field.apiName,
    );
    await this.assertTitleRefs(databaseId, compiled.ast);
    return {
      name_mode: 'computed',
      source: compiled.expression,
      ast: compiled.ast,
      result_type: compiled.result_type,
    };
  }

  /**
   * #132: which cross-record references a computed name may make.
   *
   * A `lookup`/`rollup` field already MATERIALIZES a related record's value ONTO
   * this record (attachLookups/attachRollups), so referencing it is still an
   * own-record read at title-compute time — allowed, and kept live by the
   * reactive recompute (RecordsService.recomputeTitlesForRecords, hung off the
   * MN-267 invalidation path). A direct `relation` traversal (`{Assignee}.{Name}`)
   * is different: it reaches THROUGH the relation into fields we don't hold, and
   * is deferred to #145 — so relation refs are still rejected here. (Relation
   * fields carry no formula type either, so a bare `{Assignee}` already fails to
   * compile; this guard is the explicit, friendly rejection for the case that
   * does resolve.)
   */
  private async assertTitleRefs(databaseId: string, ast: unknown): Promise<void> {
    const live = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
    });
    const byApi = new Map(live.map((f) => [f.apiName, f]));
    for (const ref of formulaRefs(ast as never)) {
      const target = byApi.get(ref);
      if (target && target.type === 'relation') {
        throw new UnprocessableEntityException(
          `A computed name can't traverse a relation directly — "${target.displayName}" is a relation field. Reference a lookup or rollup of it instead (direct relation traversal isn't supported yet)`,
        );
      }
    }
  }

  /** Soft delete (B6). Title/system fields are protected; relation fields belong to MN-018. */
  async remove(databaseId: string, fieldId: string) {
    const field = await this.getField(databaseId, fieldId);
    if (field.type === 'title')
      throw new UnprocessableEntityException('The title field cannot be deleted');
    if (field.isSystem) throw new UnprocessableEntityException('System fields cannot be deleted');
    if (field.type === 'relation') {
      throw new UnprocessableEntityException('Delete relation fields via the relations API');
    }
    const recordsWithValue = await this.usageCount(databaseId, fieldId);
    await this.db.update(fields).set({ deletedAt: new Date() }).where(eq(fields.id, fieldId));
    const lookupsRemoved = await this.removeDependentLookups(this.db, { targetField: field });
    // #229 — a deleted field's unique index would otherwise dangle forever.
    if ((field.config as Record<string, unknown>)['unique']) {
      await this.dropUniqueIndex(fieldId);
    }
    return { deleted: true, records_with_value: recordsWithValue, lookups_removed: lookupsRemoved };
  }

  /**
   * #231 — the ENABLED validation rules that depend on this field, and whether the change would leave each one unable to
   * enforce. A rule that would still work after the change is reported with `breaks: false` and never blocks it (a
   * select -> workflow conversion keeps a transition rule working); one that would stop enforcing is `breaks: true`.
   * Renaming a field or an option is not a change here: rules store the api_name and the option ID, which a rename
   * does not touch.
   */
  private async dependentRules(
    databaseId: string,
    field: Field,
    change: { toType: CreatableFieldType } | { removeOptionId: string },
  ): Promise<Array<{ id: string; name: string; breaks: boolean; reason: string | null }>> {
    const rules = await this.db.query.validationRules.findMany({
      where: and(eq(validationRules.databaseId, databaseId), eq(validationRules.enabled, true)),
    });
    if (rules.length === 0) return [];
    const defs = await this.recordsService.fieldDefs(databaseId);
    const out: Array<{ id: string; name: string; breaks: boolean; reason: string | null }> = [];
    for (const rule of rules) {
      const reads = filterReferencedFields(rule.condition as never).has(field.apiName) || rule.transitionFieldId === field.id;
      if ('removeOptionId' in change) {
        const names = rule.transitionTo === change.removeOptionId || JSON.stringify(rule.condition).includes(change.removeOptionId);
        if (names) out.push({ id: rule.id, name: rule.name, breaks: true, reason: 'it names the option being deleted' });
        continue;
      }
      if (!reads) continue;
      // A rule that ALREADY cannot be checked (for a reason of its own) is not broken by this change and must not block
      // it: otherwise retyping an unrelated field is refused over somebody else's problem.
      const currentOptionIds = rule.transitionFieldId
        ? new Set((await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, rule.transitionFieldId), columns: { id: true } })).map((o) => o.id))
        : undefined;
      const already = ValidationEnforcer.notCheckableReason(rule, defs, currentOptionIds);
      if (already) {
        out.push({ id: rule.id, name: rule.name, breaks: false, reason: `already not checkable: ${already}` });
        continue;
      }
      const leavesOptions = OPTIONED_FIELD_TYPES.has(field.type) && !OPTIONED_FIELD_TYPES.has(change.toType);
      const hypothetical = defs.map((d) => (d.id === field.id ? { ...d, type: change.toType, config: {}, option_ids: leavesOptions ? [] : d.option_ids } : d));
      const optionIds = rule.transitionFieldId
        ? new Set(
            leavesOptions
              ? []
              : (await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, rule.transitionFieldId), columns: { id: true } })).map((o) => o.id),
          )
        : undefined;
      const reason = ValidationEnforcer.notCheckableReason(rule, hypothetical as typeof defs, optionIds);
      out.push({ id: rule.id, name: rule.name, breaks: reason !== null, reason });
    }
    return out;
  }

  /** The refusal naming the rules that would stop enforcing, unless the caller explicitly confirmed. */
  private assertRulesConfirmed(dependents: Array<{ name: string; breaks: boolean; reason: string | null }>, confirmed: boolean, what: string) {
    const breaking = dependents.filter((d) => d.breaks);
    if (breaking.length === 0 || confirmed) return;
    throw new ConflictException(
      `${what} would leave ${breaking.length} validation rule(s) unable to enforce: ${breaking.map((d) => `"${d.name}" (${d.reason})`).join('; ')}. ` +
        'A person can pass confirm_dependent_rules: true to proceed (it is not available over MCP); those rules will then be marked NOT CHECKABLE and enforce nothing until fixed.',
    );
  }

  /**
   * Type change within the compatibility matrix. dry_run returns the lossy
   * count without applying. Conversion runs in one transaction (per-row —
   * fine at v1 scale, documented in record-storage.md).
   */
  async changeType(
    databaseId: string,
    fieldId: string,
    targetType: CreatableFieldType,
    dryRun: boolean,
    /** #231 — see `dependentRules`; the same refuse-unless-confirmed pattern removeOption already uses for in-use options. */
    confirmDependentRules = false,
  ) {
    const field = await this.getField(databaseId, fieldId);
    if (field.isSystem || field.type === 'title' || field.type === 'relation') {
      throw new UnprocessableEntityException(`Type of ${field.type} fields cannot be changed`);
    }
    if (field.type === targetType) throw new BadRequestException('Field already has this type');
    // #172: converting a field INTO workflow is subject to the one-per-database rule.
    if (targetType === 'workflow') await this.assertNoExistingWorkflowField(databaseId, fieldId);
    if (!CONVERTIBLE[field.type]?.includes(targetType)) {
      throw new UnprocessableEntityException(
        `Cannot convert ${field.type} → ${targetType}. Allowed: ${(CONVERTIBLE[field.type] ?? []).join(', ') || 'none'}. Delete and recreate the field instead.`,
      );
    }

    const optionLabels = new Map(
      (
        await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId) })
      ).map((o) => [o.id, o.label]),
    );

    const rows = await this.db.query.records.findMany({
      where: and(
        eq(records.databaseId, databaseId),
        isNull(records.deletedAt),
        sql`${records.values} ? ${fieldId}`,
      ),
      columns: { id: true, values: true },
      // #961 — records in the person's own order (position, then id), so "first seen" below is the order they read the table in.
      orderBy: [asc(records.position), asc(records.id)],
    });

    let lossy = 0;
    const updates: Array<{ id: string; value: unknown }> = [];
    // #957 — text → choice: each distinct non-empty TRIMMED value becomes one option (case-sensitive, never merged;
    // multi_select takes the whole value as ONE option, no comma splitting). Counted here so the dry run and the apply
    // see the same list; the option IDS only exist once the apply creates them.
    const toChoice = isTextToChoice(field.type, targetType);
    const distinct = new Map<string, number>();
    let emptyRecords = 0;
    // #983 — `rows` holds only the records that CARRY the field's key (the conversion has nothing to do for the rest), so a record where the
    // field was NEVER SET was not counted anywhere: on a database shaped like Linear Projects (210 records, 194 with no State) the preview
    // said 16 and nothing about the 194. Empty means every live record with no non-empty value: key absent, null, "" or whitespace.
    let absentRecords = 0;
    if (toChoice) {
      for (const row of rows) {
        const stored = (row.values as Record<string, unknown>)[fieldId];
        if (isEmptyFieldValue(stored)) emptyRecords++;
        else {
          const label = String(stored).trim();
          distinct.set(label, (distinct.get(label) ?? 0) + 1);
        }
      }
      absentRecords = (
        await this.db
          .select({ n: sql<number>`count(*)::int` })
          .from(records)
          .where(and(eq(records.databaseId, databaseId), isNull(records.deletedAt), sql`NOT (${records.values} ? ${fieldId})`))
      )[0]!.n;
      emptyRecords += absentRecords;
      if (distinct.size > TEXT_TO_CHOICE_MAX_OPTIONS) {
        throw new UnprocessableEntityException(
          `This field holds ${distinct.size} distinct values; converting to ${targetType} would create that many options (the limit is ${TEXT_TO_CHOICE_MAX_OPTIONS}). It looks like free text, not a list of choices.`,
        );
      }
    }
    for (const row of rows) {
      const current = (row.values as Record<string, unknown>)[fieldId];
      if (toChoice) {
        const label = String(current ?? '').trim();
        updates.push({ id: row.id, value: label === '' ? null : label });
        continue;
      }
      const { value, lost } = convertValue(current, field.type, targetType, optionLabels);
      if (lost) lossy++;
      updates.push({ id: row.id, value });
    }
    // #961 — FIRST-SEEN order: a Map keeps insertion order, and `rows` is in the person's own record order, so the options come out
    // in the order the values first appear when reading the table top to bottom. Positions below are dense (0..n-1).
    const newOptions = [...distinct.entries()].map(([label, count], i) => ({ label, count, color: OPTION_COLORS[i % OPTION_COLORS.length]! }));
    const choicePreview = toChoice
      ? {
          options: newOptions.map((o) => ({ label: o.label, color: o.color, records: o.count })),
          /** Every live record with no non-empty value (absent key, null, blank): the ones that stay empty. */
          empty_records: emptyRecords,
          /** Every live record in the database: the option counts plus `empty_records` always add up to this. */
          total_records: rows.length + absentRecords,
        }
      : {};

    const dependentRules = await this.dependentRules(databaseId, field, { toType: targetType });
    if (dryRun) {
      return { dry_run: true, records_affected: rows.length, lossy_conversions: lossy, dependent_rules: dependentRules, ...choicePreview };
    }
    this.assertRulesConfirmed(dependentRules, confirmDependentRules, `Changing "${field.apiName}" to ${targetType}`);

    await this.db.transaction(async (tx) => {
      // #957 — the options first, so each record's label can be swapped for its option id.
      const optionIds = new Map<string, string>();
      if (toChoice && newOptions.length > 0) {
        const created = await tx
          .insert(selectOptions)
          .values(newOptions.map((o, i) => ({ fieldId, label: o.label, color: o.color, position: i, category: this.optionCategory(targetType, undefined, o.label, false) })))
          .returning({ id: selectOptions.id, label: selectOptions.label });
        for (const o of created) optionIds.set(o.label, o.id);
      }
      const introduced: Array<{ recordId: string; value: string }> = [];
      for (const u of updates) {
        if (toChoice && u.value !== null) {
          const id = optionIds.get(u.value as string)!;
          u.value = targetType === 'multi_select' ? [id] : id;
          if (typeof u.value === 'string') introduced.push({ recordId: u.id, value: u.value });
        }
        await tx
          .update(records)
          .set({
            values:
              u.value === null
                ? sql`${records.values} - ${fieldId}::text`
                : sql`jsonb_set(${records.values}, ${`{${fieldId}}`}::text[], ${JSON.stringify(u.value)}::jsonb)`,
          })
          .where(eq(records.id, u.id));
      }
      await tx.update(fields).set({ type: targetType, config: {} }).where(eq(fields.id, fieldId));
      await this.syncCategoriesForType(tx, fieldId, targetType); // #1014
      // Ticket #1511 — converting free text INTO a state gives each record that had a value its first status, now. (Between two choice
      // types the option ids, and so every record's status, are unchanged: nothing is written. A field that BECOMES a state keeps no
      // earlier history: its records start "unknown", never back-dated.)
      if (introduced.length > 0 && (await liveStateFieldIds(tx, [fieldId])).has(fieldId)) {
        const owner = await tx.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { workspaceId: true } });
        if (owner) {
          await insertStatusChanges(tx, { workspaceId: owner.workspaceId, databaseId, source: 'human' }, introduced.map((x) => ({ recordId: x.recordId, fieldId, from: null, to: x.value })));
        }
      }
      // #172: options survive any conversion between optioned types (select ↔
      // multi_select ↔ workflow); they're only dropped when leaving that family.
      if (OPTIONED_FIELD_TYPES.has(field.type) && !OPTIONED_FIELD_TYPES.has(targetType)) {
        await tx.delete(selectOptions).where(eq(selectOptions.fieldId, fieldId));
      }
    });
    // #229 — config is wiped above, so a unique index from the old type would
    // otherwise dangle, orphaned from the flag that used to describe it.
    if ((field.config as Record<string, unknown>)['unique']) {
      await this.dropUniqueIndex(fieldId);
    }

    return { dry_run: false, records_affected: rows.length, lossy_conversions: lossy, dependent_rules: dependentRules };
  }

  // --- Select options ---

  private async assertSelectField(databaseId: string, fieldId: string) {
    const field = await this.getField(databaseId, fieldId);
    // #172: workflow uses the same option CRUD endpoints as select/multi_select.
    if (!OPTIONED_FIELD_TYPES.has(field.type)) {
      throw new UnprocessableEntityException('Not a select field');
    }
    return field;
  }

  /**
   * #1014 — the category a new choice option is stored with. A WORKFLOW option always has one: the caller's, else inferred
   * (`inferStateCategory`). A SELECT option has one only when the caller gives it (the Linear import does); a multi-select option is not a
   * state and refuses one, because a record holds several of them at once.
   */
  private optionCategory(type: string, given: StateCategory | null | undefined, label: string, isLast: boolean): StateCategory | null {
    if (type === 'workflow') return given ?? inferStateCategory(label, { isLast });
    if (given && type !== 'select') {
      throw new UnprocessableEntityException(`A ${type} option has no state category: only a workflow or select option does.`);
    }
    return type === 'select' ? (given ?? null) : null;
  }

  async addOption(
    databaseId: string,
    fieldId: string,
    input: { label: string; color: string; icon?: string | null; category?: StateCategory },
  ) {
    const field = await this.assertSelectField(databaseId, fieldId);
    const existing = await this.db.query.selectOptions.findMany({
      where: eq(selectOptions.fieldId, fieldId),
      columns: { position: true },
    });
    const [option] = await this.db
      .insert(selectOptions)
      .values({
        fieldId,
        label: input.label,
        color: input.color,
        icon: input.icon ?? null, // #202
        position: Math.max(-1, ...existing.map((o) => o.position)) + 1, // #961 — after the last, dense
        category: this.optionCategory(field.type, input.category, input.label, false), // #1014 — appended, so not "the terminal state" by position
      })
      .returning();
    return option!;
  }

  async updateOption(
    databaseId: string,
    fieldId: string,
    optionId: string,
    // #202: `icon: null` clears it; `undefined` leaves it unchanged (Drizzle skips undefined).
    patch: { label?: string; color?: string; icon?: string | null; position?: number; category?: StateCategory | null },
  ) {
    const field = await this.assertSelectField(databaseId, fieldId);
    const { position, ...rest } = patch;
    if (patch.category !== undefined) {
      // #1014 — only a workflow or select option has a category; a workflow option always keeps one (null would be "unknown" on a flow)
      if (field.type === 'multi_select') throw new UnprocessableEntityException('A multi-select option has no state category: only a workflow or select option does.');
      if (patch.category === null && field.type === 'workflow') throw new UnprocessableEntityException('A workflow option always has a state category; pick one.');
    }
    let categoryChanged = false;
    const updated = await this.db.transaction(async (tx) => {
      // #961 — serialise per field: the update and the renumber below must not interleave with another option write.
      await tx.execute(sql`SELECT 1 FROM ${fields} WHERE ${fields.id} = ${fieldId} FOR UPDATE`);
      const found = await tx.query.selectOptions.findFirst({ where: and(eq(selectOptions.id, optionId), eq(selectOptions.fieldId, fieldId)) });
      if (!found) throw new NotFoundException('Option not found');
      categoryChanged = patch.category !== undefined && (patch.category ?? null) !== found.category;
      if (Object.keys(rest).length > 0) await tx.update(selectOptions).set(rest).where(eq(selectOptions.id, optionId));
      // `position` is the INDEX to move the option to (0 = first): the others shift, and positions stay dense 0..n-1. Callers that
      // set a whole order one option at a time, 0..n-1 in order (the web editor, the Linear importer), therefore land on that
      // order. Past the end means last; below 0 means first.
      if (position !== undefined) await this.moveOption(tx, fieldId, optionId, position);
      return (await tx.query.selectOptions.findFirst({ where: eq(selectOptions.id, optionId) }))!;
    });
    // #1154 — a rollup that counts by CATEGORY changes meaning when an option moves between categories, with no record write to
    // trigger its recompute. Best-effort, like the other rollup backfills: never fails the option update.
    if (categoryChanged) await this.recomputeCategoryRollups(field.apiName).catch(() => undefined);
    return updated;
  }

  /**
   * #1154 — recompute every rollup whose filter has a `category_is` / `category_is_not` condition on a field called `apiName`.
   * Matched by name across databases (a rollup's filter names a field of its TARGET database, and finding which database that is
   * would cost a relation walk): a rollup on an unrelated same-named field is recomputed for nothing, which is harmless.
   */
  private async recomputeCategoryRollups(apiName: string) {
    const rollups = await this.db.query.fields.findMany({ where: and(eq(fields.type, 'rollup'), isNull(fields.deletedAt)) });
    for (const rollup of rollups) {
      const filter = (rollup.config as Record<string, unknown>)['filter'];
      if (filter && JSON.stringify(filter).includes('"category_is') && JSON.stringify(filter).includes(`"field":${JSON.stringify(apiName)}`)) {
        await this.recordsService.recomputeRollupFieldForAllRecords(rollup.databaseId, rollup.id).catch(() => undefined);
      }
    }
  }

  /** #961 — move one option to `index` (clamped) and rewrite the field's positions as 0..n-1. Writes only rows that change. */
  private async moveOption(tx: Pick<Db, 'query' | 'update'>, fieldId: string, optionId: string, index: number) {
    const rows = await tx.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId), orderBy: OPTION_ORDER });
    const others = rows.filter((o) => o.id !== optionId);
    const moved = rows.find((o) => o.id === optionId)!;
    others.splice(Math.max(0, Math.min(Math.trunc(index), others.length)), 0, moved);
    for (const [i, o] of others.entries()) {
      if (o.position !== i) await tx.update(selectOptions).set({ position: i }).where(eq(selectOptions.id, o.id));
    }
  }

  /**
   * #1014 — after a field changes type, make its options' categories match the new type: converting TO a workflow gives every option
   * without one the inferred category (the last option of the ordered flow is its terminal state, as everywhere else); converting to a
   * multi-select clears them (a record holds several, so none of them is "the state"); to a select they are left as they are.
   */
  private async syncCategoriesForType(tx: Pick<Db, 'query' | 'update'>, fieldId: string, type: string) {
    if (type === 'multi_select') {
      await tx.update(selectOptions).set({ category: null }).where(eq(selectOptions.fieldId, fieldId));
      return;
    }
    if (type !== 'workflow') return;
    const rows = await tx.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId), orderBy: OPTION_ORDER });
    for (const [i, o] of rows.entries()) {
      if (o.category) continue;
      await tx.update(selectOptions).set({ category: inferStateCategory(o.label, { isLast: rows.length > 1 && i === rows.length - 1 }) }).where(eq(selectOptions.id, o.id));
    }
  }

  /** #961 — rewrite a field's option positions as 0..n-1 in the current display order (position, then id). Idempotent. */
  private async renumberOptions(tx: Pick<Db, 'query' | 'update'>, fieldId: string) {
    const rows = await tx.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId), orderBy: OPTION_ORDER });
    for (const [i, o] of rows.entries()) {
      if (o.position !== i) await tx.update(selectOptions).set({ position: i }).where(eq(selectOptions.id, o.id));
    }
  }

  /**
   * #961 — put a field's options in the order given, in ONE transaction, and return them. `order` must name every option of the
   * field exactly once (ids): a partial or stale list is refused rather than half-applied, because an option left out would keep
   * a stale position and collide. Writes dense positions 0..n-1, the same position the sort and the board's "Field order" read.
   */
  async reorderOptions(databaseId: string, fieldId: string, order: string[]) {
    await this.assertSelectField(databaseId, fieldId);
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT 1 FROM ${fields} WHERE ${fields.id} = ${fieldId} FOR UPDATE`);
      const current = await tx.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId), orderBy: OPTION_ORDER });
      const have = new Set(current.map((o) => o.id));
      const given = new Set(order);
      const unknown = order.filter((id) => !have.has(id));
      const missing = current.filter((o) => !given.has(o.id)).map((o) => o.label);
      if (given.size !== order.length) throw new UnprocessableEntityException('order names an option more than once');
      if (unknown.length > 0) throw new UnprocessableEntityException(`order names ${unknown.length} option(s) that are not on this field`);
      if (missing.length > 0) {
        throw new UnprocessableEntityException(`order must list every option; missing: ${missing.map((l) => `"${l}"`).join(', ')}`);
      }
      for (const [i, id] of order.entries()) {
        await tx.update(selectOptions).set({ position: i }).where(eq(selectOptions.id, id));
      }
      return tx.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, fieldId), orderBy: OPTION_ORDER });
    });
  }

  /** Option delete: 409 with usage count unless confirmed (B5). */
  async removeOption(
    databaseId: string,
    fieldId: string,
    optionId: string,
    input: { confirm: boolean; reassign_to?: string; confirm_dependent_rules?: boolean },
  ) {
    const field = await this.assertSelectField(databaseId, fieldId);
    const option = await this.db.query.selectOptions.findFirst({
      where: and(eq(selectOptions.id, optionId), eq(selectOptions.fieldId, fieldId)),
    });
    if (!option) throw new NotFoundException('Option not found');
    // #231 — checked BEFORE the in-use check: an option no record uses can still be the one a rule moves to.
    this.assertRulesConfirmed(
      await this.dependentRules(databaseId, field, { removeOptionId: optionId }),
      input.confirm_dependent_rules === true,
      `Deleting the option "${option.label}"`,
    );

    const usage = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(records)
      .where(
        and(
          eq(records.databaseId, databaseId),
          isNull(records.deletedAt),
          field.type !== 'multi_select'
            ? sql`${records.values}->>${fieldId} = ${optionId}`
            : sql`${records.values}->${fieldId} ? ${optionId}`,
        ),
      );
    const count = usage[0]?.count ?? 0;

    if (count > 0 && !input.confirm) {
      throw new ConflictException(
        `Option is used by ${count} record(s). Pass confirm: true to clear.`,
      );
    }

    await this.db.transaction(async (tx) => {
      if (count > 0) {
        if (field.type !== 'multi_select') {
          // Ticket #1511 — removing an option moves every record that held it (to the reassigned option, or to no status). On a state
          // field that is a status change of each of those records, written BEFORE their value is rewritten, in this transaction.
          if ((await liveStateFieldIds(tx, [fieldId])).has(fieldId)) {
            const owner = await tx.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { workspaceId: true } });
            if (owner) await insertBulkStatusMove(tx, { workspaceId: owner.workspaceId, databaseId, fieldId, source: 'human' }, optionId, input.reassign_to ?? null);
          }
          await tx
            .update(records)
            .set({
              values: input.reassign_to
                ? sql`jsonb_set(${records.values}, ${`{${fieldId}}`}::text[], ${JSON.stringify(input.reassign_to)}::jsonb)`
                : sql`${records.values} - ${fieldId}::text`,
            })
            .where(
              and(
                eq(records.databaseId, databaseId),
                sql`${records.values}->>${fieldId} = ${optionId}`,
              ),
            );
        } else {
          await tx
            .update(records)
            .set({
              values: input.reassign_to
                ? sql`jsonb_set(${records.values}, ${`{${fieldId}}`}::text[], (${records.values}->${fieldId}) - ${optionId} || ${JSON.stringify([input.reassign_to])}::jsonb)`
                : sql`jsonb_set(${records.values}, ${`{${fieldId}}`}::text[], (${records.values}->${fieldId}) - ${optionId})`,
            })
            .where(
              and(
                eq(records.databaseId, databaseId),
                sql`${records.values}->${fieldId} ? ${optionId}`,
              ),
            );
        }
      }
      await tx.delete(selectOptions).where(eq(selectOptions.id, optionId));
      await this.renumberOptions(tx, fieldId); // #961 — no gap left behind

      // #475 — a field's `default` cannot be left naming an option that no
      // longer exists: fieldDefaultValue trusts config.default is real, and a
      // dangling one would prefill new records with an id that resolves to
      // nothing. Reassigned records get the same replacement default gets;
      // otherwise the default is simply cleared, never left dangling.
      const config = field.config as Record<string, unknown>;
      if (config['default'] === optionId) {
        await tx
          .update(fields)
          .set({
            config: input.reassign_to
              ? { ...config, default: input.reassign_to }
              : { ...config, default: undefined },
          })
          .where(eq(fields.id, fieldId));
      }
    });

    return { deleted: true, records_cleared: input.reassign_to ? 0 : count };
  }
}

function convertValue(
  value: unknown,
  from: string,
  to: CreatableFieldType,
  optionLabels: Map<string, string>,
): { value: unknown; lost: boolean } {
  if (value === null || value === undefined) return { value: null, lost: false };

  if (to === 'rich_text' && from === 'text') {
    const text = String(value);
    return {
      value: [{ type: 'paragraph', content: [{ type: 'text', text, styles: {} }] }],
      lost: false,
    };
  }
  if (to === 'text') {
    if (from === 'rich_text') {
      const text = richTextToPlain(value);
      return { value: text || null, lost: text.length === 0 };
    }
    // #172: workflow → text degrades through the option label, same as select.
    if (from === 'select' || from === 'workflow') {
      return {
        value: optionLabels.get(String(value)) ?? null,
        lost: !optionLabels.has(String(value)),
      };
    }
    if (from === 'multi_select') {
      const labels = (value as string[]).map((id) => optionLabels.get(id)).filter(Boolean);
      return { value: labels.join(', '), lost: labels.length !== (value as string[]).length };
    }
    return { value: String(value), lost: false };
  }
  if (to === 'number') {
    const n = Number.parseFloat(String(value).replace(/,/g, '.'));
    return Number.isFinite(n) ? { value: n, lost: false } : { value: null, lost: true };
  }
  if (to === 'date') {
    const ms = Date.parse(String(value));
    return Number.isNaN(ms)
      ? { value: null, lost: true }
      : { value: new Date(ms).toISOString().slice(0, 10), lost: false };
  }
  // #172: select ↔ workflow keep the SAME option id (options are preserved), so
  // the value passes straight through with no loss.
  if ((to === 'select' && from === 'workflow') || (to === 'workflow' && from === 'select')) {
    return { value, lost: false };
  }
  if (to === 'multi_select' && (from === 'select' || from === 'workflow'))
    return { value: [value], lost: false };
  if ((to === 'select' || to === 'workflow') && from === 'multi_select') {
    const arr = value as string[];
    return { value: arr[0] ?? null, lost: arr.length > 1 };
  }
  if ((to === 'url' && from === 'email') || (to === 'email' && from === 'url')) {
    return { value: String(value), lost: false };
  }
  return { value: null, lost: true };
}
