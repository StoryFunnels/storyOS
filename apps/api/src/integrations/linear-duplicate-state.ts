import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { and, eq, isNull } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { fields as fieldsTable, selectOptions, workspaces } from '../db/schema';
import { findFieldByRef } from '../fields/field-ref';
import { DomainEventsService } from '../events/domain-events.service';
import type { DomainEvent } from '../events/domain-events.service';
import { RecordsService } from '../records/records.service';
import { LINEAR_RELATION_CONFIG_KEY } from './linear-relations';
import { ownerOfDatabase } from './linear-ownership';
import type { OwnershipSettings } from './linear-ownership';

/**
 * Ticket #1387 - once StoryOS owns a Linear team (ticket #1370), setting an issue's "Duplicate of" relation moves that issue to the
 * team's Duplicate state, as Linear does. The move is a consequence of the LINK being written, so it lives on the relation write path
 * (it listens to the after-commit `record_linked` / `record_created` events every link writer emits: the Links API, a relation set
 * inline on a record update, auto-link), not in an automation a team could forget to switch on.
 *
 * The rules, each with its own test in test/linear-duplicate-state.test.ts:
 *   - LINK moves; UNLINK never moves it back (a person decides what the issue is again).
 *   - Only a team whose ownership entry says exactly `owner: 'storyos'` moves. A team still on `linear` (the mirror) does not: every
 *     sync rewrites State there, so a hook would flip it on each sync and fight the import. A database that is not a Linear mirror at
 *     all is not touched. A DAMAGED entry is NOT 'storyos' here: `teamOwnership` reads it as storyos to protect StoryOS edits from an
 *     overwrite, which is the opposite of what is wanted by a rule that WRITES to a record.
 *   - A write made by an import run is not an edit (it is Linear's own relation arriving), so it never moves anything.
 *   - Either end of the pair counts: "Duplicate of" set on the duplicate, or "Duplicates" set on the original (the duplicate is then the
 *     record on the OTHER side).
 */

/** The Linear relation roles stamped on the self-relation fields by the importer (linear-relations.ts `stamp`). */
export type DuplicateRole = 'duplicate_of' | 'duplicates';

/** The label of the state a duplicate moves to. Matched case-insensitively, as `ensureDuplicateStateCategory` does. */
export const DUPLICATE_STATE_LABEL = 'duplicate';

/** The roles of the duplicate pair among the given fields' configs; any other field (or role) is not a duplicate link. */
export function duplicateRoleOf(config: unknown): DuplicateRole | null {
  const role = (config as Record<string, unknown> | null | undefined)?.[LINEAR_RELATION_CONFIG_KEY];
  return role === 'duplicate_of' || role === 'duplicates' ? role : null;
}

/**
 * Which records BECAME duplicates by this link: the record itself when the field written is "Duplicate of", the records on the other
 * end when it is "Duplicates". Pure: the event and the role are all it needs.
 */
export function newDuplicates(
  role: DuplicateRole,
  recordId: string,
  databaseId: string,
  link: { otherDatabaseId: string; otherRecordIds: string[] },
): Array<{ databaseId: string; recordId: string }> {
  if (role === 'duplicate_of') return [{ databaseId, recordId }];
  return link.otherRecordIds.map((id) => ({ databaseId: link.otherDatabaseId, recordId: id }));
}

/** Whether the event is a link being WRITTEN (never removed): the only thing that may move a record. */
export function isLinkWrite(event: Pick<DomainEvent, 'type' | 'linkDirection' | 'linkedRelations' | 'importRun'>): boolean {
  if (!event.linkedRelations?.length) return false;
  if (event.importRun) return false;
  if (event.type === 'record_created') return true;
  return event.type === 'record_linked' && event.linkDirection === 'link';
}

/** True only for an entry that says exactly `storyos`. Absent, damaged or `linear` all answer false. */
export function explicitlyStoryosOwned(settings: OwnershipSettings | null | undefined, teamKey: string): boolean {
  const wanted = teamKey.toLowerCase();
  const entry = Object.entries(settings?.team_ownership ?? {}).find(([key]) => key.toLowerCase() === wanted)?.[1];
  return Boolean(entry) && typeof entry === 'object' && (entry as { owner?: unknown }).owner === 'storyos';
}

@Injectable()
export class LinearDuplicateStateSubscriber implements OnModuleInit {
  private readonly logger = new Logger('LinearDuplicateState');

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly recordsService: RecordsService,
    private readonly domainEvents: DomainEventsService,
  ) {}

  onModuleInit(): void {
    this.domainEvents.subscribe((event) => {
      if (!isLinkWrite(event) || !event.actorId) return;
      void this.handle(event).catch((err: unknown) =>
        // The id of the record and the error's own text only: never a value of the record.
        this.logger.warn(`duplicate-state move failed for record ${event.recordId}: ${err instanceof Error ? err.message : String(err)}`),
      );
    });
  }

  /** Exposed (and awaited) by the tests; the bus calls it fire-and-forget so a failure never reaches the write that linked. */
  async handle(event: DomainEvent): Promise<string[]> {
    const links = event.linkedRelations ?? [];
    // `fieldId` on a link event is what the WRITER was given: the Links API passes the URL's reference through, which may be an api_name
    // ("duplicate_of") as readily as an id, so it is resolved the way that route resolves it, never compared or fed to a uuid column raw.
    const roleByField = new Map<string, DuplicateRole | null>();
    for (const ref of new Set(links.map((l) => l.fieldId))) {
      const field = await findFieldByRef(this.db, event.databaseId, ref);
      roleByField.set(ref, field && !field.deletedAt ? duplicateRoleOf(field.config) : null);
    }
    const targets = links.flatMap((link) => {
      const role = roleByField.get(link.fieldId);
      return role ? newDuplicates(role, event.recordId, event.databaseId, link) : [];
    });
    if (targets.length === 0) return [];

    const moved: string[] = [];
    const ownedByDatabase = new Map<string, boolean>();
    for (const target of targets) {
      let owned = ownedByDatabase.get(target.databaseId);
      if (owned === undefined) {
        owned = await this.storyosOwns(event.workspaceId, target.databaseId);
        ownedByDatabase.set(target.databaseId, owned);
      }
      if (!owned) continue;
      if (await this.moveToDuplicate(event.workspaceId, target.databaseId, target.recordId, event.actorId!)) moved.push(target.recordId);
    }
    return moved;
  }

  private async storyosOwns(workspaceId: string, databaseId: string): Promise<boolean> {
    const mirror = await ownerOfDatabase(this.db, workspaceId, databaseId);
    if (!mirror || mirror.owner !== 'storyos') return false;
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId), columns: { settings: true } });
    const linear = ((ws?.settings ?? {}) as { linear?: OwnershipSettings }).linear;
    return explicitlyStoryosOwned(linear, mirror.team_key);
  }

  private async moveToDuplicate(workspaceId: string, databaseId: string, recordId: string, actorId: string): Promise<boolean> {
    const stateField = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'state'), eq(fieldsTable.type, 'select'), isNull(fieldsTable.deletedAt)),
      columns: { id: true, apiName: true },
    });
    if (!stateField) return false;
    const options = await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, stateField.id) });
    const duplicate = options.find((o) => o.label.trim().toLowerCase() === DUPLICATE_STATE_LABEL);
    if (!duplicate) {
      this.logger.log(`database ${databaseId} has no Duplicate state option; record ${recordId} was linked as a duplicate and left where it is`);
      return false;
    }
    const current = await this.recordsService.get(databaseId, recordId);
    if (current.values[stateField.apiName] === duplicate.id) return false;
    // The person who linked is the actor; the badge says it was a rule's consequence, not something they typed (ADR-0010).
    await this.recordsService.update(workspaceId, databaseId, recordId, { [stateField.apiName]: duplicate.id }, actorId, 0, 'automation');
    return true;
  }
}
