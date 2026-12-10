import {
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { AgentDeleteHoldService } from '../action-gates/agent-delete-hold.service';
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import type { AutoLinkRules, RelationCardinality } from '@storyos/schemas';
import { DB } from '../db/db.module';
import { findFieldByRef } from '../fields/field-ref';
import type { Db } from '../db/client';
import { activityEvents, databases, fields, recordLinks, records, relations } from '../db/schema';
import type { ChangeSource } from '../db/schema';
import { notDeleted } from '../db/soft-delete';
import { slugify } from '../databases/databases.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { isComparableType } from './auto-link';
import { DomainEventsService } from '../events/domain-events.service';
import { AccessService } from '../access/access.service';
import { assertAgentLinkTargetsManaged, assertMayManageAgentRecords } from '../records/agent-manager';

/** Persisted auto-link config (on relations.autoLink) — field ids, resolved at save. */
export interface StoredAutoLink {
  conditions: Array<{ field_a_id: string; field_b_id: string }>;
  case_sensitive?: boolean;
}

type Relation = typeof relations.$inferSelect;
type FieldRow = typeof fields.$inferSelect;

@Injectable()
export class RelationsService implements OnModuleInit {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly domainEvents: DomainEventsService,
    /** #448 — per-viewer database visibility, so a relation to a database the
     * caller cannot read is dropped rather than hinted at. */
    private readonly access: AccessService,
    /** #1178 — the agent's own `delete` approval_policy, applied to a run credential's link removal. */
    private readonly agentDeletes: AgentDeleteHoldService,
  ) {}

  onModuleInit(): void {
    // #1178 — an approved link removal runs as the acting member (editor access re-checked first), through the same removeLinks().
    this.agentDeletes.registerApplier('link', async ({ workspaceId, membership, actorId, databaseId, recordId, params }) => {
      const fieldId = params['field_id'] as string | undefined;
      const targetIds = (params['target_ids'] as string[] | undefined) ?? [];
      if (!databaseId || !recordId || !fieldId || targetIds.length === 0) throw new UnprocessableEntityException('This held delete names no link; nothing was removed');
      await this.removeLinks(workspaceId, databaseId, recordId, fieldId, targetIds, actorId, 'agent', membership);
    });
  }

  private async uniqueApiName(databaseId: string, displayName: string): Promise<string> {
    const root = slugify(displayName);
    const taken = new Set(
      (
        await this.db.query.fields.findMany({
          where: eq(fields.databaseId, databaseId),
          columns: { apiName: true },
        })
      ).map((f) => f.apiName),
    );
    for (let i = 0; ; i++) {
      const candidate = i === 0 ? root : `${root}_${i + 1}`;
      if (!taken.has(candidate)) return candidate;
    }
  }

  /** Creates the relation + the paired relation-fields on both databases (B4). */
  async create(
    membership: Membership,
    input: {
      database_a_id: string;
      database_b_id: string;
      cardinality: RelationCardinality;
      field_a_name?: string;
      field_b_name?: string;
    },
    /** Ticket #1421 — set only by a read-only system database's own writer; anyone else adding a relation to one is refused. */
    systemWriter: string | null = null,
  ) {
    await this.access.assertSystemWriter([input.database_a_id, input.database_b_id], systemWriter);
    const dbs = await this.db.query.databases.findMany({
      where: and(
        eq(databases.workspaceId, membership.workspaceId),
        inArray(databases.id, [input.database_a_id, input.database_b_id]),
        // #453: a soft-deleted database is not a valid relation target.
        notDeleted(databases.deletedAt),
      ),
    });
    const dbA = dbs.find((d) => d.id === input.database_a_id);
    const dbB = dbs.find((d) => d.id === input.database_b_id);
    if (!dbA || !dbB) throw new NotFoundException('Database not found');

    const selfRelation = dbA.id === dbB.id;

    // MN-211: a self-relation puts BOTH fields on one card — identical side names
    // would render two indistinguishable fields. Name them differently, e.g.
    // "Blocks" / "Blocked by". (The uniqueness guard below would catch it too, but
    // with a generic message; this one says what to actually do.)
    if (
      selfRelation &&
      input.field_a_name &&
      input.field_b_name &&
      input.field_a_name.trim().toLowerCase() === input.field_b_name.trim().toLowerCase()
    ) {
      throw new UnprocessableEntityException(
        'The two sides of a self-relation need different names — e.g. "Blocks" and "Blocked by"',
      );
    }

    /**
     * MN-212: display names must be unique per database. A USER-TYPED name that
     * collides is refused outright (never silently suffixed); an auto-generated
     * default (from the database names) suffixes itself to " 2", " 3", … instead.
     * `alsoTaken` carries side A's freshly-chosen name for the self-relation case,
     * where both new fields land on the same database.
     */
    const resolveDisplayName = async (
      databaseId: string,
      base: string,
      userTyped: boolean,
      alsoTaken: string[] = [],
    ): Promise<string> => {
      const existing = await this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, databaseId), isNull(fields.deletedAt)),
        columns: { displayName: true },
      });
      const taken = new Set([
        ...existing.map((f) => f.displayName.trim().toLowerCase()),
        ...alsoTaken.map((n) => n.trim().toLowerCase()),
      ]);
      const wanted = base.trim();
      if (!taken.has(wanted.toLowerCase())) return wanted;
      if (userTyped) {
        throw new UnprocessableEntityException(
          `A field named "${wanted}" already exists in this database`,
        );
      }
      for (let i = 2; ; i++) {
        const candidate = `${wanted} ${i}`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
      }
    };

    // MN-211: self-relations are almost always hierarchy or dependency, so the
    // unnamed defaults say so — "Parent"/"Sub-items" for one_to_many (side A is
    // the many side: each record has at most one parent), "Related"/"Related to"
    // for many_to_many — instead of the old "<db>"/"<db> (inverse)" twins.
    const defaultA = selfRelation
      ? (input.cardinality === 'one_to_many' ? 'Parent' : 'Related')
      : dbB.name;
    const defaultB = selfRelation
      ? (input.cardinality === 'one_to_many' ? 'Sub-items' : 'Related to')
      : dbA.name;
    const fieldAName = await resolveDisplayName(
      dbA.id,
      input.field_a_name ?? defaultA,
      input.field_a_name !== undefined,
    );
    const fieldBName = await resolveDisplayName(
      dbB.id,
      input.field_b_name ?? defaultB,
      input.field_b_name !== undefined,
      selfRelation ? [fieldAName] : [],
    );

    const relationId = randomUUID();
    const fieldAId = randomUUID();
    const fieldBId = randomUUID();

    const apiNameA = await this.uniqueApiName(dbA.id, fieldAName);
    // For self-relations both fields live on the same database — reserve A's name first.
    const apiNameB = selfRelation
      ? await (async () => {
          const base = await this.uniqueApiName(dbB.id, fieldBName);
          return base === apiNameA ? `${base}_2` : base;
        })()
      : await this.uniqueApiName(dbB.id, fieldBName);

    const positionA = await this.nextPosition(dbA.id);
    const positionB = selfRelation ? positionA + 1 : await this.nextPosition(dbB.id);

    return this.db.transaction(async (tx) => {
      await tx.insert(fields).values([
        {
          id: fieldAId,
          databaseId: dbA.id,
          displayName: fieldAName,
          apiName: apiNameA,
          type: 'relation',
          config: { relation_id: relationId, side: 'a' },
          position: positionA,
        },
        {
          id: fieldBId,
          databaseId: dbB.id,
          displayName: fieldBName,
          apiName: apiNameB,
          type: 'relation',
          config: { relation_id: relationId, side: 'b' },
          position: positionB,
        },
      ]);
      const [relation] = await tx
        .insert(relations)
        .values({
          id: relationId,
          workspaceId: membership.workspaceId,
          databaseAId: dbA.id,
          databaseBId: dbB.id,
          fieldAId,
          fieldBId,
          cardinality: input.cardinality,
        })
        .returning();
      return {
        ...relation!,
        field_a: { id: fieldAId, database_id: dbA.id, display_name: fieldAName, api_name: apiNameA },
        field_b: { id: fieldBId, database_id: dbB.id, display_name: fieldBName, api_name: apiNameB },
      };
    });
  }

  private async nextPosition(databaseId: string): Promise<number> {
    const siblings = await this.db.query.fields.findMany({
      where: and(eq(fields.databaseId, databaseId), eq(fields.isSystem, false)),
      columns: { position: true },
    });
    return Math.max(0, ...siblings.map((f) => f.position)) + 1;
  }

  async getRelation(workspaceId: string, relationId: string): Promise<Relation> {
    const relation = await this.db.query.relations.findFirst({
      where: and(eq(relations.id, relationId), eq(relations.workspaceId, workspaceId)),
    });
    if (!relation) throw new NotFoundException('Relation not found');
    return relation;
  }

  /** Deletes the relation, BOTH fields, and every link (explicit confirm at DTO level). */
  async remove(workspaceId: string, relationId: string) {
    const relation = await this.getRelation(workspaceId, relationId);
    await this.db.transaction(async (tx) => {
      // Lookups (MN-040) and rollups (MN-064) through this relation lose their source — soft-delete them first.
      const lookups = await tx.query.fields.findMany({
        where: and(inArray(fields.type, ['lookup', 'rollup']), isNull(fields.deletedAt)),
      });
      const doomed = lookups
        .filter((l) => {
          const config = l.config as { relation_field_id?: string };
          return (
            config.relation_field_id === relation.fieldAId || config.relation_field_id === relation.fieldBId
          );
        })
        .map((l) => l.id);
      if (doomed.length) {
        await tx.update(fields).set({ deletedAt: new Date() }).where(inArray(fields.id, doomed));
      }
      await tx.delete(fields).where(inArray(fields.id, [relation.fieldAId, relation.fieldBId]));
      await tx.delete(relations).where(eq(relations.id, relationId)); // links cascade
    });
    return { deleted: true };
  }

  /** Raw relation row by id (importer + lookups). */
  async getById(relationId: string) {
    const relation = await this.db.query.relations.findFirst({ where: eq(relations.id, relationId) });
    if (!relation) throw new NotFoundException('Relation not found');
    return relation;
  }

  /** All relations touching a database (for introspection + delete guard). */
  async forDatabase(databaseId: string): Promise<Relation[]> {
    return this.db.query.relations.findMany({
      where: or(eq(relations.databaseAId, databaseId), eq(relations.databaseBId, databaseId)),
    });
  }

  // --- Auto-link (MN-085) ---

  /** Comparable-field picker rows for the auto-link rule editor. */
  private pickComparable(list: FieldRow[]) {
    return list
      .filter((f) => isComparableType(f.type))
      .map((f) => ({ id: f.id, api_name: f.apiName, display_name: f.displayName, type: f.type }));
  }

  /**
   * #448 — the whole relation graph, ONE ENTRY PER RELATION.
   *
   * There was create, get-one, patch and delete, and no list — so the ids could
   * be fetched only by something that already had them. The only route to the
   * graph was `list_databases` then `describe_database` × N, filtering fields to
   * `type === 'relation'` and de-duplicating the two sides by hand. N+1 calls to
   * answer one question, with the de-duplication pushed onto every caller.
   *
   * One row per relation is the load-bearing detail. Returning both sides
   * separately would just move that de-duplication back out, which is what made
   * the workaround error-prone in the first place.
   *
   * ACCESS — the part most likely to leak. A relation is visible only when the
   * viewer can read BOTH databases, and an unreadable one drops the edge
   * ENTIRELY. No placeholder node: that leaks the same fact (a database exists,
   * over there, connected to this) more quietly, which is worse than an obvious
   * leak because nobody notices it. Only guests can have partial access, so this
   * rule is invisible to admin and member callers.
   */
  async listRelations(
    membership: Membership,
    filter: { spaceId?: string; databaseId?: string } = {},
  ) {
    const rows = await this.db.query.relations.findMany({
      where: eq(relations.workspaceId, membership.workspaceId),
    });
    if (rows.length === 0) return { data: [] };

    const dbIds = [...new Set(rows.flatMap((r) => [r.databaseAId, r.databaseBId]))];
    const dbRows = await this.db.query.databases.findMany({
      // #453: `databases` now carries `deletedAt`, so a soft-deleted database's
      // relations are filtered here explicitly — the row is no longer removed
      // by an FK cascade, so a missing row would mean something else entirely
      // (the database's own workspace deletion, which really does cascade).
      where: and(inArray(databases.id, dbIds), notDeleted(databases.deletedAt)),
      columns: { id: true, name: true, spaceId: true },
    });
    const byId = new Map(dbRows.map((d) => [d.id, d]));

    // Resolved once per database rather than per edge — a workspace with 40
    // relations over 20 databases would otherwise ask the same question twice
    // per edge.
    const readable = new Map<string, boolean>();
    for (const d of dbRows) {
      readable.set(d.id, (await this.access.effectiveForDatabase(membership, d)) !== null);
    }

    const fieldRows = await this.db.query.fields.findMany({
      where: inArray(fields.id, rows.flatMap((r) => [r.fieldAId, r.fieldBId])),
      columns: { id: true, apiName: true, displayName: true },
    });
    const fieldById = new Map(fieldRows.map((f) => [f.id, f]));

    const side = (databaseId: string, fieldId: string) => {
      const db = byId.get(databaseId);
      const f = fieldById.get(fieldId);
      return {
        database_id: databaseId,
        database_name: db?.name ?? null,
        space_id: db?.spaceId ?? null,
        field_id: fieldId,
        field_name: f?.displayName ?? null,
        field_api_name: f?.apiName ?? null,
      };
    };

    const data = rows
      .filter((r) => byId.has(r.databaseAId) && byId.has(r.databaseBId))
      // Both sides readable, or the edge does not exist for this viewer.
      .filter((r) => readable.get(r.databaseAId) && readable.get(r.databaseBId))
      .filter((r) => {
        if (filter.databaseId) return r.databaseAId === filter.databaseId || r.databaseBId === filter.databaseId;
        if (filter.spaceId) {
          return byId.get(r.databaseAId)?.spaceId === filter.spaceId || byId.get(r.databaseBId)?.spaceId === filter.spaceId;
        }
        return true;
      })
      .map((r) => ({
        id: r.id,
        cardinality: r.cardinality,
        // A self-relation is ONE relation with two fields on the same database,
        // so it appears once here with both field names — not twice, and not
        // truncated to one side (#448 AC-5).
        self_relation: r.databaseAId === r.databaseBId,
        auto_link: Boolean(r.autoLink),
        a: side(r.databaseAId, r.fieldAId),
        b: side(r.databaseBId, r.fieldBId),
      }));

    return { data };
  }

  /** Relation + both sides' fields + auto-link config, for the config UI. */
  async getRelationDetail(workspaceId: string, relationId: string) {
    const relation = await this.getRelation(workspaceId, relationId);
    const [fieldsA, fieldsB] = await Promise.all([
      this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, relation.databaseAId), isNull(fields.deletedAt)),
      }),
      relation.databaseBId === relation.databaseAId
        ? Promise.resolve([] as FieldRow[])
        : this.db.query.fields.findMany({
            where: and(eq(fields.databaseId, relation.databaseBId), isNull(fields.deletedAt)),
          }),
    ]);
    const listA = fieldsA;
    const listB = relation.databaseBId === relation.databaseAId ? fieldsA : fieldsB;
    const fieldA = listA.find((f) => f.id === relation.fieldAId);
    const fieldB = listB.find((f) => f.id === relation.fieldBId);
    return {
      id: relation.id,
      cardinality: relation.cardinality,
      database_a_id: relation.databaseAId,
      database_b_id: relation.databaseBId,
      field_a: fieldA
        ? { id: fieldA.id, api_name: fieldA.apiName, display_name: fieldA.displayName }
        : null,
      field_b: fieldB
        ? { id: fieldB.id, api_name: fieldB.apiName, display_name: fieldB.displayName }
        : null,
      auto_link: (relation.autoLink as StoredAutoLink | null) ?? null,
      comparable_fields_a: this.pickComparable(listA),
      comparable_fields_b: this.pickComparable(listB),
    };
  }

  /** Set (or clear, with null) a relation's auto-link rules. Resolves + validates fields. */
  async setAutoLink(workspaceId: string, relationId: string, rules: AutoLinkRules | null) {
    const relation = await this.getRelation(workspaceId, relationId);
    if (rules === null) {
      await this.db.update(relations).set({ autoLink: null }).where(eq(relations.id, relationId));
      return this.getRelationDetail(workspaceId, relationId);
    }
    const [fieldsA, fieldsB] = await Promise.all([
      this.db.query.fields.findMany({
        where: and(eq(fields.databaseId, relation.databaseAId), isNull(fields.deletedAt)),
      }),
      relation.databaseBId === relation.databaseAId
        ? Promise.resolve([] as FieldRow[])
        : this.db.query.fields.findMany({
            where: and(eq(fields.databaseId, relation.databaseBId), isNull(fields.deletedAt)),
          }),
    ]);
    const listA = fieldsA;
    const listB = relation.databaseBId === relation.databaseAId ? fieldsA : fieldsB;

    const resolve = (list: FieldRow[], ref: string, sideLabel: string): string => {
      const f = list.find((x) => x.id === ref || x.apiName === ref);
      if (!f) throw new UnprocessableEntityException(`No field "${ref}" on the ${sideLabel} database`);
      if (!isComparableType(f.type)) {
        throw new UnprocessableEntityException(
          `Field "${f.displayName}" (${f.type}) can't be matched — auto-link supports title, text, url, email, number and date fields`,
        );
      }
      return f.id;
    };

    const stored: StoredAutoLink = {
      conditions: rules.conditions.map((c) => ({
        field_a_id: resolve(listA, c.field_a, 'first'),
        field_b_id: resolve(listB, c.field_b, 'second'),
      })),
      case_sensitive: rules.case_sensitive,
    };
    await this.db.update(relations).set({ autoLink: stored }).where(eq(relations.id, relationId));
    return this.getRelationDetail(workspaceId, relationId);
  }

  // --- Links ---

  /**
   * #458 — `fieldRef` is the field's id OR its api_name, resolved by the one
   * shared helper. It used to be an id only, and anything else reached the
   * `uuid` column and came back as a 500 instead of this 404.
   */
  private async resolveLinkContext(databaseId: string, recordId: string, fieldRef: string) {
    const field = await findFieldByRef(this.db, databaseId, fieldRef);
    if (!field || field.type !== 'relation') throw new NotFoundException('Relation field not found');
    const config = field.config as { relation_id: string; side: 'a' | 'b' };
    // #1070 — scoped to this database's side, so a relation_id naming another
    // database's (or tenant's) relation is not found.
    const relation = await this.db.query.relations.findFirst({
      where: and(
        eq(relations.id, config.relation_id),
        eq(config.side === 'b' ? relations.databaseBId : relations.databaseAId, databaseId),
      ),
    });
    if (!relation) throw new NotFoundException('Relation not found');

    const record = await this.db.query.records.findFirst({
      where: and(eq(records.id, recordId), eq(records.databaseId, databaseId), isNull(records.deletedAt)),
    });
    if (!record) throw new NotFoundException('Record not found');

    const side = config.side;
    const targetDatabaseId = side === 'a' ? relation.databaseBId : relation.databaseAId;
    return { field, relation, record, side, targetDatabaseId };
  }

  /**
   * #469 — `membership` optional and omitted by every internal caller (none
   * exist today; the record-detail links panel is the only reader). Passed
   * from the controller, a target database the caller cannot read returns an
   * empty list rather than the denied database's record titles — the same
   * bound `attachLinks` (records.service.ts) applies to the relation chip this
   * endpoint feeds.
   */
  async listLinks(databaseId: string, recordId: string, fieldId: string, membership?: Membership) {
    const { relation, side, targetDatabaseId } = await this.resolveLinkContext(databaseId, recordId, fieldId);
    // #474 phase 3 — non-null only for a guest with no broader (space/db)
    // grant on the target database; same primitive attachLinks (records.
    // service.ts) uses, so this endpoint and the chip it feeds agree.
    let recordScope: { ids: Set<string> } | null = null;
    if (membership) {
      const targetDb = await this.db.query.databases.findFirst({
        where: eq(databases.id, targetDatabaseId),
        columns: { id: true, spaceId: true },
      });
      if (targetDb && (await this.access.effectiveForDatabase(membership, targetDb)) === null) {
        // #474 phase 3 — fall through to record-scoped grants (#472) before
        // concluding "no access", the same fallback DatabasesService.
        // assertAccess already uses — effectiveForDatabase alone doesn't
        // know about them.
        recordScope = await this.access.visibleRecordIds(membership, targetDb);
        if (!recordScope || recordScope.ids.size === 0) return { data: [] };
      }
    }
    const myCol = side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
    const otherCol = side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;

    const rows = await this.db
      .select({ id: records.id, title: records.title, number: records.number })
      .from(recordLinks)
      .innerJoin(records, eq(records.id, otherCol))
      .where(
        and(
          eq(recordLinks.relationId, relation.id),
          eq(myCol, recordId),
          isNull(records.deletedAt),
          recordScope ? inArray(records.id, [...recordScope.ids]) : undefined,
        ),
      )
      .orderBy(asc(records.title))
      .limit(200);
    return { data: rows };
  }

  private async writeLinkEvents(
    tx: Db,
    workspaceId: string,
    actorId: string,
    type: 'relation.linked' | 'relation.unlinked',
    relation: Relation,
    record: { id: string; title: string },
    targets: Array<{ id: string; title: string }>,
    source: ChangeSource = 'human',
  ) {
    const events = targets.flatMap((target) => [
      {
        workspaceId,
        recordId: record.id,
        actorId,
        type,
        payload: { relation_id: relation.id, other: target },
        source,
      },
      {
        workspaceId,
        recordId: target.id,
        actorId,
        type,
        payload: { relation_id: relation.id, other: { id: record.id, title: record.title } },
        source,
      },
    ]);
    if (events.length) await tx.insert(activityEvents).values(events);
  }

  /**
   * #238 — addLinks/replaceLinks/removeLinks checked `editor` on the record's
   * OWN database (LinksController.assertDb) but never on the relation's OTHER
   * side. A guest with editor on database A could link database A's record to
   * arbitrary ids in database B they hold no grant on at all, and the response
   * (via listLinks) then echoed back database B's record titles — the same
   * leak class #469 closed for the read side, reopened here on the write side.
   */
  private async assertTargetAccess(membership: Membership, targetDatabaseId: string) {
    const targetDb = await this.db.query.databases.findFirst({
      where: eq(databases.id, targetDatabaseId),
      columns: { id: true, spaceId: true },
    });
    if (!targetDb || (await this.access.effectiveForDatabase(membership, targetDb)) === null) {
      throw new NotFoundException('Database not found');
    }
  }

  private async loadTargets(targetDatabaseId: string, ids: string[]) {
    const targets = await this.db.query.records.findMany({
      where: and(
        inArray(records.id, ids),
        eq(records.databaseId, targetDatabaseId),
        isNull(records.deletedAt),
      ),
      columns: { id: true, title: true },
    });
    if (targets.length !== new Set(ids).size) {
      throw new UnprocessableEntityException('One or more target records were not found');
    }
    return targets;
  }

  /**
   * ticket #1401 — the Links API writes record_links directly, past RecordsService, so the "admin or the agent's manager" rule is asked
   * here too: the record whose field changes (an agent, or a trigger bound to one), and, for a link between a trigger and an agent, the
   * record on the far side (see agent-manager.ts). Every other database answers at once with no further lookup.
   */
  private async assertAgentLinkManaged(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    targetDatabaseId: string,
    targetIds: string[],
    actorId: string | null,
  ): Promise<void> {
    await assertMayManageAgentRecords(this.db, workspaceId, databaseId, [recordId], actorId, 'change');
    await assertAgentLinkTargetsManaged(this.db, workspaceId, databaseId, targetDatabaseId, targetIds, actorId);
  }

  async addLinks(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    fieldId: string,
    targetIds: string[],
    actorId: string,
    source: ChangeSource = 'human',
    membership?: Membership,
  ) {
    const ctx = await this.resolveLinkContext(databaseId, recordId, fieldId);
    if (membership) await this.assertTargetAccess(membership, ctx.targetDatabaseId);
    await this.access.assertSystemWriter([databaseId, ctx.targetDatabaseId], actorId); // ticket #1421: an import, a copy or a mirror too
    await this.assertAgentLinkManaged(workspaceId, databaseId, ctx.record.id, ctx.targetDatabaseId, targetIds, actorId); // ticket #1401
    const targets = await this.loadTargets(ctx.targetDatabaseId, targetIds);

    if (ctx.relation.cardinality === 'one_to_many' && ctx.side === 'a') {
      const existing = await this.db.query.recordLinks.findMany({
        where: and(eq(recordLinks.relationId, ctx.relation.id), eq(recordLinks.fromRecordId, recordId)),
      });
      if (existing.length + targets.length > 1) {
        throw new ConflictException(
          'This record can link to only one target (one-to-many). Use replace instead.',
        );
      }
    }

    await this.db.transaction(async (tx) => {
      await tx
        .insert(recordLinks)
        .values(
          targets.map((t) => ({
            relationId: ctx.relation.id,
            fromRecordId: ctx.side === 'a' ? recordId : t.id,
            toRecordId: ctx.side === 'a' ? t.id : recordId,
          })),
        )
        .onConflictDoNothing();
      await this.writeLinkEvents(
        tx as unknown as Db,
        workspaceId,
        actorId,
        'relation.linked',
        ctx.relation,
        { id: ctx.record.id, title: ctx.record.title },
        targets,
        source,
      );
    });
    // MN-267: the dedicated Links API (this method) writes record_links directly,
    // bypassing RecordsService entirely — so unlike a relation set inline via
    // update()'s `values`, nothing emitted a domain event for it before this.
    // 'record_linked' already existed in DomainEvent (designed for exactly this,
    // just never fired) — RollupInvalidationSubscriber (and, now for the first
    // time, any 'record_linked' automation trigger) picks it up the same way a
    // record_updated with linkedRelations does.
    if (targets.length) {
      this.domainEvents.emit({
        type: 'record_linked',
        workspaceId,
        databaseId,
        recordId: ctx.record.id,
        relationFieldId: fieldId,
        linkDirection: 'link', // #270
        actorId,
        depth: 0,
        linkedRelations: [
          {
            relationId: ctx.relation.id,
            fieldId,
            otherDatabaseId: ctx.targetDatabaseId,
            otherRecordIds: targets.map((t) => t.id),
          },
        ],
      });
    }
    return this.listLinks(databaseId, recordId, fieldId);
  }

  async replaceLinks(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    fieldId: string,
    targetIds: string[],
    actorId: string,
    source: ChangeSource = 'human',
    membership?: Membership,
  ) {
    const ctx = await this.resolveLinkContext(databaseId, recordId, fieldId);
    if (targetIds.length && membership) await this.assertTargetAccess(membership, ctx.targetDatabaseId);
    await this.access.assertSystemWriter([databaseId, ctx.targetDatabaseId], actorId); // ticket #1421: an import, a copy or a mirror too
    await this.assertAgentLinkManaged(workspaceId, databaseId, ctx.record.id, ctx.targetDatabaseId, targetIds, actorId); // ticket #1401
    if (ctx.relation.cardinality === 'one_to_many' && ctx.side === 'a' && targetIds.length > 1) {
      throw new ConflictException('This record can link to only one target (one-to-many)');
    }
    const targets = targetIds.length ? await this.loadTargets(ctx.targetDatabaseId, targetIds) : [];
    const myCol = ctx.side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;

    // MN-267: before∪after other-side ids (mirrors RecordsService.writeLinks'
    // own reasoning) — captured here so an unlinked id is never missed by a
    // downstream rollup recompute (record_links itself no longer has it once
    // this transaction commits).
    let removedIds: string[] = [];

    await this.db.transaction(async (tx) => {
      // #686 — replaceLinks is delete-then-insert, and the insert had no
      // onConflictDoNothing (unlike addLinks' insert above, which is safely
      // conflict-tolerant because ADD never claims to clear anything first).
      // Two concurrent PUTs for the SAME (relation, record) can both delete
      // nothing-yet-committed, then both insert an overlapping target,
      // hitting record_links_uq as an unhandled 500. onConflictDoNothing
      // alone would silence the error but let the two requests' target sets
      // MERGE (whichever half of each didn't conflict survives) rather than
      // the whole-set replace PUT promises. A transaction-scoped advisory
      // lock keyed to this exact (relation, record) pair forces genuine
      // serialization: the second PUT waits for the first's delete+insert to
      // fully commit, then runs its own delete+insert against a clean,
      // already-committed base — converging on exactly ONE full requested
      // set, never a 500, never a mixture. Auto-released at commit/rollback,
      // no manual unlock needed (same hashtext() keying convention as
      // AutomationsService.tickInner's and GithubService's per-key locks,
      // but xact-scoped+blocking here since a foreground PUT must wait its
      // turn rather than skip like those background ticks do).
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`link-replace:${ctx.relation.id}:${recordId}`}))`,
      );
      const removed = await tx
        .delete(recordLinks)
        .where(and(eq(recordLinks.relationId, ctx.relation.id), eq(myCol, recordId)))
        .returning();
      if (removed.length) {
        removedIds = removed.map((l) => (ctx.side === 'a' ? l.toRecordId : l.fromRecordId));
        const removedTargets = await tx.query.records.findMany({
          where: inArray(records.id, removedIds),
          columns: { id: true, title: true },
        });
        await this.writeLinkEvents(
          tx as unknown as Db,
          workspaceId,
          actorId,
          'relation.unlinked',
          ctx.relation,
          { id: ctx.record.id, title: ctx.record.title },
          removedTargets,
          source,
        );
      }
      if (targets.length) {
        // Defense in depth alongside the advisory lock above: addLinks
        // doesn't take this lock (its own insert is already
        // onConflictDoNothing-safe), so it could in principle still race a
        // row into existence between this delete and this insert. Matching
        // that same tolerance here means the rare cross-function overlap
        // degrades to "keep the existing row" rather than a 500.
        await tx
          .insert(recordLinks)
          .values(
            targets.map((t) => ({
              relationId: ctx.relation.id,
              fromRecordId: ctx.side === 'a' ? recordId : t.id,
              toRecordId: ctx.side === 'a' ? t.id : recordId,
            })),
          )
          .onConflictDoNothing();
        await this.writeLinkEvents(
          tx as unknown as Db,
          workspaceId,
          actorId,
          'relation.linked',
          ctx.relation,
          { id: ctx.record.id, title: ctx.record.title },
          targets,
          source,
        );
      }
    });

    // #1139 — a replace is a SET operation, but the event consumers (the agent wake source, direction-scoped automations) need a
    // DIRECTION. So diff the set that was there (removedIds: every row the delete took, read under the advisory lock) against the
    // set now: ids newly present are a 'link', ids no longer present are an 'unlink', and an id that was and still is emitted nothing
    // (re-saving the same set is not a link; it must not wake an agent or fire a link rule). Before this the one event carried no
    // direction at all, which the wake source ignores, so an agent set from the relation editor was never woken.
    const keptIds = new Set(targets.map((t) => t.id));
    const previousIds = new Set(removedIds);
    const unlinkedIds = removedIds.filter((id) => !keptIds.has(id));
    const newlyLinkedIds = targets.map((t) => t.id).filter((id) => !previousIds.has(id));
    const emitSet = (direction: 'link' | 'unlink', otherRecordIds: string[]) =>
      this.domainEvents.emit({
        type: 'record_linked',
        workspaceId,
        databaseId,
        recordId: ctx.record.id,
        relationFieldId: fieldId,
        linkDirection: direction,
        actorId,
        depth: 0,
        linkedRelations: [{ relationId: ctx.relation.id, fieldId, otherDatabaseId: ctx.targetDatabaseId, otherRecordIds }],
      });
    if (unlinkedIds.length) emitSet('unlink', unlinkedIds);
    if (newlyLinkedIds.length) emitSet('link', newlyLinkedIds);
    return this.listLinks(databaseId, recordId, fieldId);
  }

  async removeLinks(
    workspaceId: string,
    databaseId: string,
    recordId: string,
    fieldId: string,
    targetIds: string[],
    actorId: string,
    source: ChangeSource = 'human',
    membership?: Membership,
  ) {
    const ctx = await this.resolveLinkContext(databaseId, recordId, fieldId);
    if (membership) await this.assertTargetAccess(membership, ctx.targetDatabaseId);
    await this.access.assertSystemWriter([databaseId, ctx.targetDatabaseId], actorId); // ticket #1421: an import, a copy or a mirror too
    await this.assertAgentLinkManaged(workspaceId, databaseId, ctx.record.id, ctx.targetDatabaseId, targetIds, actorId); // ticket #1401
    // #1178 — after the field, record and target access are resolved, before any link is removed: the agent's own `delete` policy holds
    // a run credential's removal (202). Link rows are removed for good (no trash), so it is held like a delete.
    await this.agentDeletes.holdIfAgentPolicy({
      workspaceId,
      kind: 'link',
      actorId,
      databaseId,
      recordId,
      label: `${targetIds.length} link${targetIds.length === 1 ? '' : 's'} from "${ctx.record.titleLocal ?? ctx.record.title ?? 'a record'}" in the field "${ctx.field.displayName}"`,
      params: { field_id: ctx.field.id, target_ids: targetIds },
    });
    const myCol = ctx.side === 'a' ? recordLinks.fromRecordId : recordLinks.toRecordId;
    const otherCol = ctx.side === 'a' ? recordLinks.toRecordId : recordLinks.fromRecordId;

    let removedIds: string[] = [];

    await this.db.transaction(async (tx) => {
      const removed = await tx
        .delete(recordLinks)
        .where(
          and(
            eq(recordLinks.relationId, ctx.relation.id),
            eq(myCol, recordId),
            inArray(otherCol, targetIds),
          ),
        )
        .returning();
      if (removed.length) {
        removedIds = removed.map((l) => (ctx.side === 'a' ? l.toRecordId : l.fromRecordId));
        const removedTargets = await tx.query.records.findMany({
          where: inArray(records.id, removedIds),
          columns: { id: true, title: true },
        });
        await this.writeLinkEvents(
          tx as unknown as Db,
          workspaceId,
          actorId,
          'relation.unlinked',
          ctx.relation,
          { id: ctx.record.id, title: ctx.record.title },
          removedTargets,
          source,
        );
      }
    });

    if (removedIds.length) {
      this.domainEvents.emit({
        type: 'record_linked',
        workspaceId,
        databaseId,
        recordId: ctx.record.id,
        relationFieldId: fieldId,
        linkDirection: 'unlink', // #270
        actorId,
        depth: 0,
        linkedRelations: [
          { relationId: ctx.relation.id, fieldId, otherDatabaseId: ctx.targetDatabaseId, otherRecordIds: removedIds },
        ],
      });
    }
    return this.listLinks(databaseId, recordId, fieldId);
  }
}

export type { FieldRow };
