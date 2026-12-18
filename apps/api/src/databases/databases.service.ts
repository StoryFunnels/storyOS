import type { SystemDatabaseKey } from '../common/system-databases';
import { ConflictException, ForbiddenException, Inject, Injectable, NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { recordStructuralEvent } from '../activity/structural-events';
import { randomUUID } from 'node:crypto';
import { BOUNDARY_REFUSAL } from '../access/resource-scope';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { normalizeIconInput } from '@storyos/schemas/icons';
import { defaultEntityColor, identifierPrefixSchema } from '@storyos/schemas';
import { resolveDatabaseColor } from '../common/database-color';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, fields, recordLinks, records, relations, selectOptions, spaces, views } from '../db/schema';
import { notDeleted } from '../db/soft-delete';
import type { Membership } from '../workspaces/workspace-access.guard';
import { AccessService } from '../access/access.service';
import type { EffectiveRole } from '../access/access.service';
import { cleanViewConfig } from '../views/views.service';
import { presentFieldConfig } from '../common/webhook-headers';
import { formulaRefs, normalizeDescription, type FormulaNode, type ViewConfig } from '@storyos/schemas';
import { ActionGatesService, DELETE_RECORDS_ACTION_CLASS } from '../action-gates/action-gates.service';
import type { ChangeSource } from '../db/schema';
import type { PendingApprovalResult } from '../records/records.service';
import { SalesSignalService } from '../billing/sales-signal.service';
import { FIELD_ORDER } from '../fields/field-order';
import { OPTION_ORDER } from '../fields/option-order';
import { inheritRollupFormats } from '../fields/rollup-format';

/** The transaction type `db.transaction(async (tx) => ...)` hands its callback. */
type Tx = Parameters<Parameters<Db['transaction']>[0]>[0];

/**
 * #453 — one documented rule, used by both `DatabasesService.remove()` and
 * `SpacesService.remove()` (a space's databases go through this same path,
 * never a second copy of it): soft-deleting a database marks the database row
 * AND cascades the same mark onto its own live fields/records/views. Nothing
 * is hard-deleted, and nothing is left live-but-orphaned under a row that
 * reads now treat as gone. Only rows with `deletedAt IS NULL` are touched, so
 * this never disturbs something already in that table's own trash (extending
 * its retention window would be a bug, not a no-op).
 */
export async function softDeleteDatabaseCascade(tx: Tx, databaseId: string, now: Date): Promise<void> {
  await tx.update(databases).set({ deletedAt: now }).where(and(eq(databases.id, databaseId), isNull(databases.deletedAt)));
  await tx.update(fields).set({ deletedAt: now }).where(and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)));
  await tx.update(records).set({ deletedAt: now }).where(and(eq(records.databaseId, databaseId), isNull(records.deletedAt)));
  await tx.update(views).set({ deletedAt: now }).where(and(eq(views.databaseId, databaseId), isNull(views.deletedAt)));
}

/**
 * #37 — the exact inverse of `softDeleteDatabaseCascade`, and exported the
 * same plain-function way (not a DatabasesService method) so `SpacesService`
 * can reuse it directly without a module import cycle — `DatabasesModule`
 * already imports `WorkspacesModule` (for `SpacesService`/`AccessService`),
 * so the reverse import would need a `forwardRef` for no real benefit here.
 *
 * `deletedAt` must be the database's OWN `deletedAt` (the caller looks that
 * up first) — only fields/records/views sharing that EXACT timestamp were
 * deleted in the same cascade and are restored; anything independently
 * trashed earlier keeps its own timestamp and is left alone, symmetric with
 * the `isNull` guard `softDeleteDatabaseCascade` applies going the other way.
 */
export async function restoreDatabaseCascade(tx: Tx, databaseId: string, deletedAt: Date): Promise<void> {
  await tx.update(databases).set({ deletedAt: null }).where(eq(databases.id, databaseId));
  await tx
    .update(fields)
    .set({ deletedAt: null })
    .where(and(eq(fields.databaseId, databaseId), eq(fields.deletedAt, deletedAt)));
  await tx
    .update(records)
    .set({ deletedAt: null })
    .where(and(eq(records.databaseId, databaseId), eq(records.deletedAt, deletedAt)));
  await tx
    .update(views)
    .set({ deletedAt: null })
    .where(and(eq(views.databaseId, databaseId), eq(views.deletedAt, deletedAt)));
}

export function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 50) || 'database'
  );
}

/** The per-space unique index on `(space_id, api_slug)` (schema.ts). */
const SLUG_UNIQUE_CONSTRAINT = 'databases_space_slug_uq';

/**
 * True iff `err` is a Postgres unique-violation (SQLSTATE 23505) raised by the
 * named constraint. `uniqueSlugFor` reads-then-inserts, so two concurrent
 * creates of the same name in one space can both pick the same free slug and
 * race to insert; the loser trips this index. We match on `code` AND
 * `constraint` so an unrelated 23505 (e.g. a different unique index) is never
 * swallowed — it re-throws untouched. pg's node driver puts both fields on the
 * DatabaseError, and drizzle wraps that in a "Failed query" error whose
 * `.cause` is the original — so we walk the cause chain.
 */
function isSlugUniqueViolation(err: unknown): boolean {
  for (let cur: unknown = err; cur != null; cur = (cur as { cause?: unknown }).cause) {
    if (typeof cur !== 'object') break;
    const e = cur as { code?: unknown; constraint?: unknown };
    if (e.code === '23505' && e.constraint === SLUG_UNIQUE_CONSTRAINT) return true;
  }
  return false;
}

/** Bounded retries for the read-then-insert slug race before we give up. */
const MAX_SLUG_ATTEMPTS = 10;

@Injectable()
export class DatabasesService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly access: AccessService,
    private readonly actionGates: ActionGatesService,
    private readonly salesSignal: SalesSignalService,
  ) {}

  /**
   * Access-checked database load (ADR-0007): 404 without any grant, 403 below
   * `min`. The cheap primitive every content/schema controller calls.
   *
   * #474 — a guest with ONLY a record-scoped grant (#472) inside this
   * database used to 404 here every time, because `effectiveForDatabase`
   * only ever looks at space/database grants. That made a record grant
   * reachable solely by knowing the record's direct URL — never through
   * `GET /records`, `POST /records/query`, or anything else this gate
   * fronts. Falling through to `visibleRecordIds`'s `bestRole` fixes the
   * ENTRY problem; `my_access` here is deliberately NOT "you may see every
   * record" in that fallback case — callers that return record DATA must
   * separately consult `visibleRecordIds` to narrow the actual rows, same
   * as `RecordsService.list`/`query` now do.
   */
  async assertAccess(
    membership: Membership,
    databaseId: string,
    min: EffectiveRole,
  ): Promise<{ database: typeof databases.$inferSelect; my_access: EffectiveRole }> {
    const database = await this.db.query.databases.findFirst({
      where: and(
        eq(databases.id, databaseId),
        eq(databases.workspaceId, membership.workspaceId),
        notDeleted(databases.deletedAt),
      ),
    });
    if (!database) {
      if (membership.bound) throw new ForbiddenException(BOUNDARY_REFUSAL);
      throw new NotFoundException('Database not found');
    }
    let effective = await this.access.effectiveForDatabase(membership, database);
    // #543 — a bound token that cannot reach this database is refused in words, the same as
    // when the database does not exist (above), rather than told "not found".
    if (effective === null && membership.bound) throw new ForbiddenException(BOUNDARY_REFUSAL);
    if (effective === null) {
      const recordScoped = await this.access.visibleRecordIds(membership, database);
      if (recordScoped && recordScoped.ids.size > 0) effective = recordScoped.bestRole;
    }
    if (effective !== null) await this.access.assertNotReadOnly(membership, database.id, min); // ticket #1421: say why, in words
    this.access.assertRank(effective, min, 'Database');
    return { database, my_access: effective! };
  }

  /**
   * MN-124: moving a database between spaces is a workspace-structure change.
   * This was a hand-rolled `if (role === 'guest')` in the controller — the only
   * role-string check outside the guards. It lives here so there is one place
   * that decides, and so the destination space is checked too: a guest with a
   * creator grant on a database must not re-parent it into a space they cannot see.
   */
  async assertCanMove(membership: Membership, destinationSpaceId?: string): Promise<void> {
    if (membership.role === 'guest') {
      throw new ForbiddenException('Moving databases requires membership');
    }
    if (destinationSpaceId) {
      // Ticket #1173: not a personal space (documents and views only). 404 first for someone else's, so the 422 never confirms one.
      await this.access.assertDatabaseHome(membership, destinationSpaceId, 'creator');
    }
  }

  /** Make `root` unique within a SPACE (MN-153), suffixing `_N` on collision. */
  private async uniqueSlugFor(spaceId: string, root: string): Promise<string> {
    const taken = new Set(
      (
        await this.db.query.databases.findMany({
          // #453: `databases_space_slug_uq` is a whole-table unique index, not a
          // partial one over live rows — a soft-deleted database's slug is NOT
          // actually free at the database level, so this must keep seeing it as
          // taken too, or the insert below fails the constraint after this
          // check said it was safe.
          where: eq(databases.spaceId, spaceId),
          columns: { apiSlug: true },
        })
      ).map((d) => d.apiSlug),
    );
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? root : `${root}_${i + 1}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Slug unique within its SPACE, derived from the database name. */
  private uniqueSlug(spaceId: string, name: string): Promise<string> {
    return this.uniqueSlugFor(spaceId, slugify(name));
  }

  /** spaceId → slug for the workspace, to build qualified `space/database` refs. */
  private async spaceSlugs(workspaceId: string): Promise<Map<string, string>> {
    const rows = await this.db.query.spaces.findMany({
      where: eq(spaces.workspaceId, workspaceId),
      columns: { id: true, slug: true },
    });
    return new Map(rows.map((s) => [s.id, s.slug]));
  }

  async list(membership: Membership) {
    const readable = await this.access.visibleDatabaseIds(membership);
    const rows = await this.db.query.databases.findMany({
      where: and(eq(databases.workspaceId, membership.workspaceId), notDeleted(databases.deletedAt)),
      orderBy: [asc(databases.position)],
    });
    const visible = readable ? rows.filter((d) => readable.has(d.id)) : rows;
    const spaceSlugMap = await this.spaceSlugs(membership.workspaceId);
    // #562 — a write-access-only picker (e.g. #433's Copy-to dialog) needs
    // per-row access without a click-to-find-out N+1: one batched grants
    // fetch for the whole list, same EffectiveRole computation get() already
    // does for a single database.
    const myAccessByDatabaseId = await this.access.effectiveForDatabases(membership, visible);
    return visible.map((d) => {
      const spaceSlug = spaceSlugMap.get(d.spaceId) ?? null;
      return {
        ...d,
        color: resolveDatabaseColor(d.id, d.color),
        spaceSlug,
        qualifiedSlug: spaceSlug ? `${spaceSlug}/${d.apiSlug}` : d.apiSlug,
        my_access: myAccessByDatabaseId.get(d.id) ?? null,
      };
    });
  }

  /** Full introspection payload: database + live fields + views + my_access (E4, ADR-0007). */
  async get(membership: Membership, databaseId: string, opts: { inheritRollupFormats?: boolean } = {}) {
    const { database, my_access } = await this.assertAccess(membership, databaseId, 'viewer');

    const [fieldRows, viewRows] = await Promise.all([
      this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
        // Ticket #1453: total orders (position is not unique), so the `fields` and `views` arrays do not depend on the plan.
        orderBy: FIELD_ORDER,
      }),
      this.db.query.views.findMany({
        /*
         * #291/#332 — another member's PERSONAL view must not ride along here.
         *
         * This path had no owner predicate, so the introspection payload
         * returned every view on the database regardless of who owned it, and
         * `notOthersPersonalView` — the predicate written for exactly this —
         * had only one caller (`listForSpace`). #332 then started returning each
         * view's `filter`/`sorts` here, which widened what a leak would expose
         * from a name to the whole saved query.
         *
         * Latent rather than live today: the test in `space-views.test.ts`
         * records that no endpoint sets `views.ownerUserId` yet (#292 is still
         * open), so there are no personal views to leak. That is precisely why
         * this is the cheap moment to close it — the alternative is #292
         * shipping a leak on day one through a path nobody thought to re-check.
         */
        where: and(
          eq(views.databaseId, databaseId),
          this.access.notOthersPersonalView(membership),
          notDeleted(views.deletedAt),
        ),
        orderBy: [asc(views.position), asc(views.id)],
      }),
    ]);

    // Select options ride along so clients (table cells, MCP servers) can
    // render/validate without N+1 field fetches (E4 introspection).
    const selectFieldIds = fieldRows
      .filter((f) => f.type === 'select' || f.type === 'multi_select' || f.type === 'workflow')
      .map((f) => f.id);
    const options = selectFieldIds.length
      ? await this.db.query.selectOptions.findMany({
          where: inArray(selectOptions.fieldId, selectFieldIds),
          orderBy: OPTION_ORDER,
        })
      : [];
    const optionsByField = new Map<string, typeof options>();
    for (const option of options) {
      const list = optionsByField.get(option.fieldId) ?? [];
      list.push(option);
      optionsByField.set(option.fieldId, list);
    }
    const fieldsWithOptions = fieldRows.map((f) =>
      optionsByField.has(f.id) ? { ...f, options: optionsByField.get(f.id) } : f,
    );
    // ticket #1256 — before the far-side reduction below, which wipes a rollup's config to its relation id when the
    // caller cannot read the far database, so an inherited format can never leak what that reduction hides.
    if (opts.inheritRollupFormats !== false) await inheritRollupFormats(this.db, fieldsWithOptions);

    // Relation fields carry enough metadata for generic clients to traverse
    // the graph (E4): target database, cardinality, inverse field.
    const relationIds = fieldRows
      .filter((f) => f.type === 'relation')
      .map((f) => (f.config as { relation_id?: string }).relation_id)
      .filter((id): id is string => Boolean(id));
    if (relationIds.length > 0) {
      const relationRows = await this.db.query.relations.findMany({
        where: inArray(relations.id, relationIds),
      });
      const targetIds = [
        ...new Set(relationRows.flatMap((r) => [r.databaseAId, r.databaseBId])),
      ];
      const targetDbs = await this.db.query.databases.findMany({
        where: inArray(databases.id, targetIds),
        columns: { id: true, name: true, color: true },
      });
      const dbName = new Map(targetDbs.map((d) => [d.id, d.name]));
      // MN-299: resolved (never-null) so the frontend can render the relation
      // chip's cylinder marker with no extra per-chip fetch.
      const dbColor = new Map(targetDbs.map((d) => [d.id, resolveDatabaseColor(d.id, d.color)]));
      const byId = new Map(relationRows.map((r) => [r.id, r]));
      // #881 — a relation field on a database the caller CAN read still named its far side, even
      // when that is a database they cannot reach ("Clients"). The field renders; it just says
      // nothing about the other end. null = unrestricted (admin/member), so they are unchanged.
      const reachable = await this.access.reachableDatabaseIds(membership);

      for (const field of fieldsWithOptions) {
        if (field.type !== 'relation') continue;
        const config = field.config as { relation_id: string; side: 'a' | 'b' };
        const relation = byId.get(config.relation_id);
        if (!relation) continue;
        const targetDatabaseId =
          config.side === 'a' ? relation.databaseBId : relation.databaseAId;
        const farSideVisible = reachable === null || reachable.has(targetDatabaseId);
        (field as Record<string, unknown>).relation = {
          id: relation.id,
          cardinality: relation.cardinality,
          side: config.side,
          target_database_id: farSideVisible ? targetDatabaseId : null,
          target_database_name: farSideVisible ? (dbName.get(targetDatabaseId) ?? null) : null,
          target_database_color: farSideVisible ? (dbColor.get(targetDatabaseId) ?? null) : null,
          inverse_field_id: farSideVisible
            ? config.side === 'a'
              ? relation.fieldBId
              : relation.fieldAId
            : null,
        };
      }

      // #881 — the config of a rollup, lookup or formula DERIVED THROUGH a relation whose far side
      // the caller cannot read in full still named the far side's fields (`target_field_api_name:
      // "revenue"`, a rollup's filter and order-by, a formula's expression). A caller must learn
      // nothing about the far side of a relation they cannot access: not its id, not its name, not
      // its field names, not its shape. So that config is reduced to the own-side relation id.
      // null = unrestricted (admin/member) and a guest with a grant on the target: config unchanged.
      const readsFully = await this.access.visibleDatabaseIds(membership);
      if (readsFully !== null) {
        const fullByRelationField = new Map<string, boolean>();
        for (const field of fieldsWithOptions) {
          if (field.type !== 'relation') continue;
          const config = field.config as { relation_id: string; side: 'a' | 'b' };
          const relation = byId.get(config.relation_id);
          const target = relation ? (config.side === 'a' ? relation.databaseBId : relation.databaseAId) : null;
          fullByRelationField.set(field.id, target !== null && readsFully.has(target));
        }
        const byApiName = new Map(fieldsWithOptions.map((f) => [f.apiName, f]));
        const memo = new Map<string, boolean>();
        const tainted = (f: (typeof fieldsWithOptions)[number]): boolean => {
          const known = memo.get(f.id);
          if (known !== undefined) return known;
          memo.set(f.id, false); // cycle guard
          let result = false;
          const config = (f.config ?? {}) as Record<string, unknown>;
          if (f.type === 'rollup' || f.type === 'lookup') {
            const via = String(config['relation_field_id'] ?? '');
            result = fullByRelationField.get(via) === false;
          } else if (f.type === 'formula') {
            for (const apiName of config['ast'] ? formulaRefs(config['ast'] as FormulaNode) : []) {
              const t = byApiName.get(apiName);
              if (!t) continue;
              if (t.type === 'relation' ? fullByRelationField.get(t.id) === false : tainted(t)) {
                result = true;
                break;
              }
            }
          }
          memo.set(f.id, result);
          return result;
        };
        for (const field of fieldsWithOptions) {
          if (!tainted(field)) continue;
          const config = (field.config ?? {}) as Record<string, unknown>;
          (field as Record<string, unknown>).config =
            field.type === 'formula'
              ? {
                  // the result's own type and display survive; the expression and its compiled
                  // form (which name the far side's fields) do not
                  ...(config['result_type'] ? { result_type: config['result_type'] } : {}),
                  ...(config['format'] ? { format: config['format'] } : {}),
                }
              : { relation_field_id: config['relation_field_id'] };
        }
      }
    }

    const optionIdsByField = new Map(
      [...optionsByField].map(([fieldId, list]) => [fieldId, new Set(list.map((o) => o.id))] as const),
    );
    const liveIds = new Set(fieldRows.map((f) => f.id));
    const liveNames = new Set(fieldRows.map((f) => f.apiName));
    const cleanedViews = viewRows.map((v) => ({
      ...v,
      config: cleanViewConfig((v.config ?? {}) as ViewConfig, liveIds, liveNames, optionIdsByField),
    }));

    const space = await this.db.query.spaces.findFirst({
      where: eq(spaces.id, database.spaceId),
      columns: { slug: true },
    });
    const spaceSlug = space?.slug ?? null;
    return {
      ...database,
      color: resolveDatabaseColor(database.id, database.color),
      spaceSlug,
      qualifiedSlug: spaceSlug ? `${spaceSlug}/${database.apiSlug}` : database.apiSlug,
      my_access,
      // A button field's config carries send_webhook headers; never surface a secret
      // header value in the introspection payload (any viewer can read this) (#249).
      fields: fieldsWithOptions.map((f) => ({ ...f, config: presentFieldConfig(f.config) })),
      views: cleanedViews,
    };
  }

  /** Creates the database + title/system fields + default table view, atomically (B2). */
  async create(
    membership: Membership,
    input: {
      space_id: string;
      name: string;
      icon?: string;
      color?: string;
      /** #400 — what belongs in this table, in one line. */
      description?: string;
      /**
       * #317/#318/#319 — set ONLY by a service provisioning its own database
       * (the Members projection, the Agentic OS pack). Never settable over
       * HTTP: `createDatabaseSchema` does not carry it, so a user cannot forge
       * a system database, and creating one called "Members" is now simply a
       * database called Members.
       */
      is_system?: boolean;
      /** #1063 — which system database this is; only with `is_system`. Never settable over HTTP either. */
      system_key?: SystemDatabaseKey;
    },
  ) {
    // #945: creating INTO a space needs edit access to that space. Inside `create` (not the controller) so the template,
    // Shopify, pack, Linear and architect callers are covered too; their internal role-less membership is never narrowed.
    // #291/#290 §2 + ticket #1173: v1 Personal holds documents and views only (a private DATABASE is a private SCHEMA). The one guard
    // `assertDatabaseHome` is also what `update` (a move) and every pack/template/duplicate/Architect caller reach through this method.
    // Revisit only through #296, never by relaxing this quietly.
    const space = await this.access.assertDatabaseHome(membership, input.space_id, 'editor');

    const siblings = await this.db.query.databases.findMany({
      where: eq(databases.spaceId, input.space_id),
      columns: { position: true },
    });
    const position = Math.max(-1, ...siblings.map((d) => d.position)) + 1;

    // MN-165: the slug is chosen by a read-then-insert (`uniqueSlugFor`), so two
    // concurrent creates of the same name in one space can both read the base
    // slug as free and both try to insert it — the loser trips
    // `databases_space_slug_uq` and would 500. Retry the whole insert in a
    // bounded loop: on that specific unique violation, recompute the next free
    // suffix (now that the winner's row is committed) and try again. Any other
    // error propagates untouched.
    // #1016 — the id is chosen HERE so the default colour can be derived from it: stable, never grey unless a person picks grey.
    const id = randomUUID();
    for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
      const apiSlug = await this.uniqueSlug(input.space_id, input.name);
      try {
        const created = await this.db.transaction(async (tx) => {
          const [database] = await tx
            .insert(databases)
            .values({
              id,
              workspaceId: membership.workspaceId,
              spaceId: input.space_id,
              name: input.name,
              // #283: normalize through the emoji migration table for every
              // caller (HTTP API, templates, integrations), not just requests
              // that go through createDatabaseSchema.
              icon: normalizeIconInput(input.icon, input.name),
              // MN-299 / #1016: every database has a colour from the start, so relation chips always have something to render. It
              // is the SAME id-derived default the app draws with (@storyos/schemas), not a random pick that could land on grey;
              // the icon-picker swatch (update()) and an explicit `color` still win, grey included.
              color: input.color ?? defaultEntityColor(id),
              // #400: normalized in the service for the same reason `icon` is —
              // packs, templates and the Architect build databases by calling
              // here, never through createDatabaseSchema.
              description: normalizeDescription(input.description) ?? null,
              apiSlug,
              position,
              isSystem: input.is_system ?? false,
              systemKey: input.system_key ?? null,
            })
            .returning();

          await tx.insert(fields).values([
            {
              databaseId: database!.id,
              displayName: 'ID',
              apiName: 'id',
              type: 'id',
              isSystem: true,
              position: -1, // renders before the title (MN-087)
            },
            {
              databaseId: database!.id,
              displayName: 'Name',
              apiName: 'name',
              type: 'title',
              position: 0,
            },
            {
              databaseId: database!.id,
              displayName: 'Created at',
              apiName: 'created_at',
              type: 'created_at',
              isSystem: true,
              position: 1000,
            },
            {
              databaseId: database!.id,
              displayName: 'Updated at',
              apiName: 'updated_at',
              type: 'updated_at',
              isSystem: true,
              position: 1001,
            },
            {
              databaseId: database!.id,
              displayName: 'Created by',
              apiName: 'created_by',
              type: 'created_by',
              isSystem: true,
              position: 1002,
            },
          ]);

          await tx.insert(views).values({
            databaseId: database!.id,
            name: 'All records',
            type: 'table',
            config: {},
            position: 0,
            isDefault: true,
          });

          return {
            ...database!,
            spaceSlug: space.slug,
            qualifiedSlug: `${space.slug}/${database!.apiSlug}`,
          };
        });

        // #650 AC2 — checked after the create commits (the transaction above
        // is the only source of truth for "does this database exist yet"),
        // and only for a real, user-visible database — a system database
        // (Members projection, Agentic OS pack) says nothing about the
        // workspace's own usage shape. Never throws; must not affect the
        // response this endpoint returns.
        if (!input.is_system) void this.salesSignal.checkDatabaseCrossing(membership.workspaceId);

        return created;
      } catch (err) {
        if (isSlugUniqueViolation(err)) continue;
        throw err;
      }
    }

    throw new ConflictException(
      `Could not allocate a unique slug for "${input.name}" after ${MAX_SLUG_ATTEMPTS} attempts`,
    );
  }

  async update(
    membership: Membership,
    databaseId: string,
    patch: {
      name?: string;
      icon?: string | null;
      color?: string | null;
      space_id?: string;
      folder_id?: string | null;
      position?: number;
      /** #400 — the DATABASE's own purpose line; null clears it. */
      description?: string | null;
      /** #310 — the RECORD description block's visibility + position. A different
       *  thing entirely from `description` above; see the schema comment. */
      description_hidden?: boolean;
      description_order?: number | null;
      /** #943 / ADR-0018 — admin-only (the controller refuses anyone else). */
      restricted?: boolean;
      /** Ticket #1363 — admin-only and never an agent (the controller refuses both); null removes it. */
      identifier_prefix?: string | null;
    },
  ) {
    const current = await this.db.query.databases.findFirst({
      where: and(eq(databases.id, databaseId), eq(databases.workspaceId, membership.workspaceId)),
    });
    if (!current) throw new NotFoundException('Database not found');
    await this.get(membership, databaseId);
    // The Members database (ADR-0017) backs every assignee and people picker: a member who could not resolve it would break them.
    if (patch.restricted !== undefined && current.isSystem) {
      throw new UnprocessableEntityException('A system database (such as Members) cannot be restricted');
    }
    const wasRestricted = current.restricted;
    const identifierPrefix = patch.identifier_prefix === undefined ? undefined : await this.validatedIdentifierPrefix(membership.workspaceId, current, patch.identifier_prefix);

    // Moving to another space: keep the slug if free there, else suffix — the
    // per-space uniqueness (MN-153) would otherwise 500 on a collision.
    let apiSlug: string | undefined;
    if (patch.space_id && patch.space_id !== current.spaceId) {
      const space = await this.db.query.spaces.findFirst({
        where: and(eq(spaces.id, patch.space_id), eq(spaces.workspaceId, membership.workspaceId)),
      });
      if (!space) throw new NotFoundException('Target space not found');
      // Ticket #1173: the controller already ran `assertDatabaseHome`; this is the same guard for any other caller of `update`.
      this.access.assertSpaceCanHoldDatabases(space);
      apiSlug = await this.uniqueSlugFor(patch.space_id, current.apiSlug);
    }

    // #283: normalize through the emoji migration table (current.name already
    // loaded above) rather than trusting the caller sent a `set:` ref.
    const icon =
      patch.icon !== undefined && patch.icon !== null
        ? (normalizeIconInput(patch.icon, patch.name ?? current.name) ?? patch.icon)
        : patch.icon;

    const [updated] = await this.db
      .update(databases)
      .set({
        name: patch.name,
        icon,
        color: patch.color === null ? null : patch.color,
        ...(patch.description !== undefined
          ? { description: normalizeDescription(patch.description) }
          : {}),
        spaceId: patch.space_id,
        apiSlug,
        folderId: patch.folder_id,
        position: patch.position,
        descriptionHidden: patch.description_hidden,
        descriptionOrder: patch.description_order,
        restricted: patch.restricted,
        identifierPrefix,
      })
      .where(eq(databases.id, databaseId))
      .returning()
      // the check above can lose a race to a concurrent PATCH: the unique index is the real guard, so name it the same way
      .catch((err: unknown) => {
        const code = (err as { code?: string; cause?: { code?: string } })?.code ?? (err as { cause?: { code?: string } })?.cause?.code;
        if (identifierPrefix && code === '23505') {
          throw new ConflictException(`The identifier prefix ${identifierPrefix} is already used by another database in this workspace`);
        }
        throw err;
      });
    if (patch.restricted !== undefined) {
      this.access.forgetClosed();
      // #1059 / ADR-0018 — who closed or reopened a database's door. Only a CHANGE is an event.
      if (wasRestricted !== patch.restricted) {
        await recordStructuralEvent(this.db, { workspaceId: membership.workspaceId, kind: 'database', action: patch.restricted ? 'restricted' : 'unrestricted', id: databaseId, name: updated!.name });
      }
    }
    return updated!;
  }

  /**
   * Ticket #1363 — the prefix as it may be stored, or the refusal. null clears it. 422 for a bad shape or a system database (the Members
   * database and the agent runtime's databases are not where a person's records live), 409 naming the database that holds it already.
   * Uniqueness is case-insensitive and a soft-deleted database still holds its prefix (restoring it must not collide).
   */
  private async validatedIdentifierPrefix(workspaceId: string, current: { id: string; isSystem: boolean }, prefix: string | null): Promise<string | null> {
    if (prefix === null) return null;
    if (current.isSystem) {
      throw new UnprocessableEntityException('A system database (such as Members) cannot carry an identifier prefix');
    }
    const parsed = identifierPrefixSchema.safeParse(prefix);
    if (!parsed.success) throw new UnprocessableEntityException(parsed.error.issues[0]?.message ?? 'Invalid identifier prefix');
    const holder = await this.db.query.databases.findFirst({
      where: and(eq(databases.workspaceId, workspaceId), sql`lower(${databases.identifierPrefix}) = lower(${prefix})`),
      columns: { id: true, name: true },
    });
    if (holder && holder.id !== current.id) {
      throw new ConflictException(`The identifier prefix ${prefix} is already used by the database "${holder.name}"`);
    }
    return prefix;
  }

  /**
   * #453 — soft delete: marks `deletedAt` on this database and cascades the
   * same mark onto its own live fields/records/views (`softDeleteDatabaseCascade`,
   * the ONE rule for what happens to a soft-deleted database's children — see
   * that function's comment). No FK cascade fires any more since the row
   * itself is never removed, so the cascade above is what used to be implicit.
   *
   * Severing relations is a DIFFERENT concept and unchanged: the paired
   * fields/links on the OTHER database, and the relation row itself, are still
   * genuinely deleted — soft-delete is about this database's own rows, not
   * about relation metadata that has nowhere restorable to live.
   */
  async remove(
    membership: Membership,
    databaseId: string,
    confirm: string,
    severRelations = false,
    actorId: string,
    source: ChangeSource,
  ): Promise<{ deleted: true; severed_relations: number } | PendingApprovalResult> {
    const database = await this.get(membership, databaseId);
    if (confirm !== database.name) {
      throw new ConflictException(`Confirmation mismatch: type the database name "${database.name}"`);
    }

    const touching = await this.db.query.relations.findMany({
      where: or(eq(relations.databaseAId, databaseId), eq(relations.databaseBId, databaseId)),
    });
    if (touching.length > 0 && !severRelations) {
      throw new ConflictException(
        `This database participates in ${touching.length} relation(s). Pass sever_relations: true to delete them along with it.`,
      );
    }

    // #542 — deleting the DATABASE cascades a delete onto every one of its
    // live records (softDeleteDatabaseCascade below), which used to bypass
    // any declared `delete_records` gate entirely: that check previously
    // lived only inside RecordsService.softDelete/batchDelete, and this path
    // never called either. Held for the WHOLE database (never partial),
    // exactly like a record batch-delete — see ActionGatesService's own doc
    // on `scope: 'database_cascade'` for what happens on approval.
    const liveRecordIds = (
      await this.db.query.records.findMany({
        where: and(eq(records.databaseId, databaseId), isNull(records.deletedAt)),
        columns: { id: true },
      })
    ).map((r) => r.id);
    if (liveRecordIds.length > 0) {
      const held = await this.actionGates.check({
        workspaceId: membership.workspaceId,
        databaseId,
        actionClass: DELETE_RECORDS_ACTION_CLASS,
        source,
        requesterActorId: actorId,
        recordIds: liveRecordIds,
        previewText: `Delete database "${database.name}" and its ${liveRecordIds.length} record(s)`,
        scope: 'database_cascade',
      });
      if (held.held) {
        return {
          pending_approval: true,
          approval_id: held.approvalId,
          message: 'This database delete is held for approval by a workspace-declared gate — it has not happened yet.',
        };
      }
    }

    return this.applyRemove(databaseId, touching);
  }

  /**
   * #542 — the actual database-delete transaction, extracted so both the
   * ungated path above and ApprovalsService's approved-gate executor can
   * reach it. Public (not private) so the executor — which only has the
   * approved `database_id`, no request context — can call it directly by
   * re-fetching `touching` fresh rather than trusting a stale snapshot from
   * whenever the original request was made. Safe to unconditionally sever
   * any relations found: `remove()` above already refused the request
   * unless `severRelations` was true or none existed, before the gate was
   * ever checked, so reaching here at all means that's settled.
   */
  async applyRemove(
    databaseId: string,
    touching?: Array<{ id: string; fieldAId: string; fieldBId: string }>,
  ): Promise<{ deleted: true; severed_relations: number }> {
    touching ??= await this.db.query.relations.findMany({
      where: or(eq(relations.databaseAId, databaseId), eq(relations.databaseBId, databaseId)),
    });
    const doomed = await this.db.query.databases.findFirst({ where: eq(databases.id, databaseId), columns: { workspaceId: true, name: true } });
    await this.db.transaction(async (tx) => {
      if (touching.length > 0) {
        // Remove the paired fields living on OTHER databases (this db's own
        // fields are marked deleted below, not removed).
        const fieldIds = touching.flatMap((r) => [r.fieldAId, r.fieldBId]);
        await tx.delete(recordLinks).where(
          inArray(
            recordLinks.relationId,
            touching.map((r) => r.id),
          ),
        );
        await tx.delete(fields).where(inArray(fields.id, fieldIds));
        await tx.delete(relations).where(
          inArray(
            relations.id,
            touching.map((r) => r.id),
          ),
        );
      }
      await softDeleteDatabaseCascade(tx, databaseId, new Date());
      // #1059 — who deleted the database. Written HERE, not in remove(), so the delete that was held for approval and applied later
      // (ApprovalsService reaches this method too) is logged as well. The actor is the request's: the approver, for a held delete.
      if (doomed) {
        await recordStructuralEvent(tx, { workspaceId: doomed.workspaceId, kind: 'database', action: 'deleted', id: databaseId, name: doomed.name, extra: { severed_relations: touching.length } });
      }
    });
    return { deleted: true, severed_relations: touching.length };
  }

  /** #37 — deleted databases in this workspace, for the trash view. */
  async listTrash(workspaceId: string) {
    const rows = await this.db.query.databases.findMany({
      where: and(eq(databases.workspaceId, workspaceId), isNotNull(databases.deletedAt)),
      orderBy: [desc(databases.deletedAt)],
    });
    return rows.map((d) => ({ id: d.id, name: d.name, space_id: d.spaceId, deleted_at: d.deletedAt }));
  }

  /**
   * #37 — undo `remove()` above, via `restoreDatabaseCascade` (see that
   * function's own doc for what "same cascade" means and why relations are
   * never touched here).
   */
  async restore(workspaceId: string, databaseId: string) {
    const database = await this.db.query.databases.findFirst({
      where: and(eq(databases.id, databaseId), eq(databases.workspaceId, workspaceId), isNotNull(databases.deletedAt)),
    });
    if (!database) throw new NotFoundException('Database not found in trash');
    await this.db.transaction(async (tx) => {
      await restoreDatabaseCascade(tx, databaseId, database.deletedAt!);
      await recordStructuralEvent(tx, { workspaceId, kind: 'database', action: 'restored', id: databaseId, name: database.name }); // #1059
    });
    return { restored: true, id: databaseId };
  }
}
