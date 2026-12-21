import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, gte, inArray, isNull, or, sql } from 'drizzle-orm';
import { runAsImportRun } from '../common/import-run-context';
import { scrubStripeKeys } from '../common/stripe-key-scrub';
import { z } from 'zod';
import { AgentDeleteHoldService } from '../action-gates/agent-delete-hold.service';
import { currentActor } from '../common/credential-context';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases, records, sourceRuns, sources } from '../db/schema';
import { env } from '../config/env';
import { RecordsService } from '../records/records.service';
import { ConnectionsService } from '../connections/connections.service';
import { NotificationsService } from '../notifications/notifications.service';
import { defaultConnectionFetcher } from '../connections/providers/types';
import type { ConnectionFetcher } from '../connections/providers/types';
import { DEFAULT_SOURCE_RECURRENCE, sourceConflictPolicySchema } from '@storyos/schemas';
import type { SourceConflictPolicy, SourceFieldMapping, SourceRecurrence } from '@storyos/schemas';
import { SOURCE_PROVIDER_REGISTRY, SourceSyncError, isProviderEnabled } from './providers';
import { listChannels } from './providers/youtube';
import type { SourceProviderDescriptor, SourceSyncContext } from './providers';
import { isRecurrenceDue, scheduleFromRecurrence } from './recurrence';
import { mappedFieldIds, normalizeFieldMapping } from './field-mapping';

type SourceRow = typeof sources.$inferSelect;

/** #239 — YouTube's daily API cap is per-key, not tied to any one call, so
 * every provider here shares the same budget name regardless of which
 * provider actually runs. Widen this map if a later provider (Apify, a
 * different platform) needs its own named budget. */
const QUOTA_BUDGET_BY_CONNECTION_PROVIDER: Record<string, () => number> = {
  google: () => env().YOUTUBE_DAILY_QUOTA_UNITS,
};

/**
 * #279 — the write-back gate. Lives in `config` rather than a real column
 * (the ticket's own lane note: `config` is jsonb, so this needs no drizzle
 * migration, and only one may be in flight across all open PRs at once).
 * A framework-owned key, not a provider one, so it must be split out before
 * `descriptor.configSchema.safeParse()` — a provider's own schema (e.g.
 * shopify's `z.object({})`) knows nothing about it and would otherwise strip
 * it from the validated result on every create.
 */
const WRITE_BACK_CONFIG_KEY = 'write_back';
/** #280 — same reasoning, same reserved-key treatment, as WRITE_BACK_CONFIG_KEY. */
const CONFLICT_POLICY_CONFIG_KEY = 'conflict_policy';
/** #282 — same reasoning again: a framework-owned gate on write-back itself,
 * not a provider config field, so it needs the same reserved-key split. */
const REQUIRE_APPROVAL_CONFIG_KEY = 'require_approval_for_push';
const DEFAULT_CONFLICT_POLICY: SourceConflictPolicy = 'external_wins';
/**
 * Ticket #1470 — adopt an EXISTING record instead of creating a new one. Framework-owned (reserved) for the same reason write_back is:
 * a provider's own `z.object({})` would strip it. `key` is the provider key whose value is looked up (e.g. Stripe's `email`),
 * `field_id` the field of the TARGET database that holds the same fact on the people already there (a Clients database's email).
 * See `upsertBatch` for the rules; they are written down once, there.
 */
const MATCH_EXISTING_CONFIG_KEY = 'match_existing';
const matchExistingSchema = z.object({ key: z.string().min(1).max(100), field_id: z.uuid() });
type MatchExisting = z.infer<typeof matchExistingSchema>;

function parseMatchExisting(raw: unknown): MatchExisting | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = matchExistingSchema.safeParse(raw);
  if (!parsed.success) throw new BadRequestException(`Invalid ${MATCH_EXISTING_CONFIG_KEY}: ${parsed.error.message}`);
  return parsed.data;
}

/**
 * Ticket #1470 — what a provider family does AFTER a successful run, registered by prefix (`stripe.`), the way `agentDeletes.registerApplier`
 * is: the engine knows nothing about Stripe, the family's own service plugs in. Its result is stored on the run's `stats`; a throw is
 * recorded there too and never fails the run (the data already landed).
 */
export type SourcePostRunHook = (source: typeof sources.$inferSelect) => Promise<Record<string, unknown> | void>;

function splitReservedConfig(
  config: Record<string, unknown>,
  fallback: { writeBack?: boolean; conflictPolicy?: SourceConflictPolicy; requireApprovalForPush?: boolean } = {},
): { providerConfig: Record<string, unknown>; writeBack: boolean; conflictPolicy: SourceConflictPolicy; requireApprovalForPush: boolean; matchExisting: unknown } {
  const {
    [WRITE_BACK_CONFIG_KEY]: rawWriteBack,
    [CONFLICT_POLICY_CONFIG_KEY]: rawPolicy,
    [REQUIRE_APPROVAL_CONFIG_KEY]: rawRequireApproval,
    [MATCH_EXISTING_CONFIG_KEY]: rawMatchExisting,
    ...providerConfig
  } = config;
  const parsedPolicy = sourceConflictPolicySchema.safeParse(rawPolicy);
  return {
    providerConfig,
    writeBack: rawWriteBack === undefined ? (fallback.writeBack ?? false) : rawWriteBack === true,
    conflictPolicy: parsedPolicy.success ? parsedPolicy.data : (fallback.conflictPolicy ?? DEFAULT_CONFLICT_POLICY),
    requireApprovalForPush: rawRequireApproval === undefined ? (fallback.requireApprovalForPush ?? false) : rawRequireApproval === true,
    matchExisting: rawMatchExisting,
  };
}

/**
 * #239 — the Sources framework: a source is a scheduled sync that upserts
 * external items into a normal database by an external key. NOT a workflow —
 * once data lands as records, views/automations/MCP just work.
 *
 * Scheduler mirrors AutomationsService's 60s tick + per-row advisory lock
 * (automations.service.ts's tick()); the upsert engine is the correctness-
 * critical piece: it must never write to a field that isn't in the source's
 * fieldMapping, so a human or agent's own edit to an unmapped field survives
 * every future resync untouched.
 */
@Injectable()
export class SourcesService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SourcesService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Swappable in tests, same seam as ConnectionsService.fetcher. */
  fetcher: ConnectionFetcher = defaultConnectionFetcher;
  private readonly postRunHooks: Array<{ prefix: string; run: SourcePostRunHook }> = [];

  /** Ticket #1470 — see SourcePostRunHook. */
  registerPostRunHook(prefix: string, run: SourcePostRunHook): void {
    this.postRunHooks.push({ prefix, run });
  }

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly recordsService: RecordsService,
    private readonly connectionsService: ConnectionsService,
    private readonly notifications: NotificationsService,
    /** #1178 — the agent's own `delete` approval_policy, applied to a run credential's source delete. */
    private readonly agentDeletes: AgentDeleteHoldService,
  ) {}

  onModuleInit() {
    // #1178 — an approved source delete runs as the acting member (creator access on the database re-checked first), through remove().
    this.agentDeletes.registerApplier('source', async ({ databaseId, actorId, params }) => {
      const sourceId = params['source_id'] as string | undefined;
      if (!databaseId || !sourceId) throw new UnprocessableEntityException('This held delete names no source; nothing was deleted');
      await this.remove(databaseId, sourceId, actorId);
    });
    if (env().NODE_ENV !== 'test') {
      this.timer = setInterval(() => void this.tick(), 60_000);
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ── provider catalog ─────────────────────────────────────────────────────

  listProviders() {
    return {
      // #111 — an env-disabled provider (e.g. LinkedIn before app review clears)
      // is hidden from the catalog, so the "Sync from…" dialog never offers a
      // source that would always fail at sync.
      data: [...SOURCE_PROVIDER_REGISTRY.values()].filter(isProviderEnabled).map((p) => ({
        id: p.id,
        label: p.label,
        connection_provider: p.connectionProvider,
        description: p.description ?? null,
        // #221: so a caller creating a database for this source can brand it.
        icon: p.icon ?? null,
        supports_discover: Boolean(p.discover),
        // #279 — write-back capability, same Boolean(p.x) shape as supports_discover.
        supports_push: Boolean(p.push),
        // #280 — so the "Sync from…" conflict-policy selector can grey out
        // newest_wins with a reason, rather than a silent omission that
        // reads as a missing feature.
        supports_newest_wins: Boolean(p.supportsNewestWins?.()),
        config_schema: zodShapeToFormSpec(p.configSchema),
      })),
    };
  }

  /** MN-262 — a one-off `discover()` call before any source exists, so the
   * "Sync from…" dialog can offer point-and-click field mapping instead of
   * asking the user to read the provider's docs. Config is parsed loosely
   * (safeParse, ignoring failures) since discovery commonly runs on a
   * still-being-filled-in config — a provider's discover() must cope with
   * defaults the same way a fresh, un-configured source would. */
  async discover(workspaceId: string, input: { connection_id: string; provider_source: string; config: Record<string, unknown> }) {
    const descriptor = this.requireProvider(input.provider_source);
    if (!descriptor.discover) {
      throw new BadRequestException(`"${descriptor.id}" does not support field discovery`);
    }
    await this.requireConnectionForProvider(workspaceId, input.connection_id, descriptor);
    const { auth } = await this.connectionsService.getDecryptedAuth(workspaceId, input.connection_id);
    const parsed = descriptor.configSchema.safeParse(input.config ?? {});
    const config = parsed.success ? parsed.data : (input.config ?? {});
    return descriptor.discover(auth, config, this.fetcher);
  }

  /** #341 — the channels the connected Google account owns, for the dialog's
   * required channel picker. Read-through to the YouTube Data API using the
   * connection's stored `youtube.readonly` token; creates/alters nothing. */
  async listYoutubeChannels(workspaceId: string, connectionId: string) {
    const { provider, auth } = await this.connectionsService.getDecryptedAuth(workspaceId, connectionId).catch(() => {
      throw new NotFoundException('Connection not found');
    });
    if (provider !== 'google') {
      throw new BadRequestException(`Listing YouTube channels needs a "google" connection, not "${provider}"`);
    }
    return { data: await listChannels(this.fetcher, auth) };
  }

  // ── CRUD ─────────────────────────────────────────────────────────────────

  async list(databaseId: string) {
    const rows = await this.db.query.sources.findMany({
      where: eq(sources.targetDatabaseId, databaseId),
      orderBy: [desc(sources.createdAt)],
    });
    return { data: rows.map((r) => this.present(r)) };
  }

  private present(row: SourceRow) {
    return {
      id: row.id,
      name: row.name,
      connection_id: row.connectionId,
      provider_source: row.providerSource,
      config: row.config as Record<string, unknown>,
      target_database_id: row.targetDatabaseId,
      field_mapping: row.fieldMapping as SourceFieldMapping,
      external_key_field_id: row.externalKeyFieldId,
      schedule: row.schedule,
      recurrence: (row.recurrence as SourceRecurrence | null) ?? null,
      status: row.status,
      last_sync_at: row.lastSyncAt ? row.lastSyncAt.toISOString() : null,
      created_at: row.createdAt.toISOString(),
    };
  }

  private requireProvider(id: string): SourceProviderDescriptor {
    const descriptor = SOURCE_PROVIDER_REGISTRY.get(id);
    if (!descriptor) throw new NotFoundException(`Unknown source provider "${id}"`);
    return descriptor;
  }

  /** #111 — reject creating a source for a provider the operator has disabled,
   * defending the API even if a stale client still shows it in the picker. */
  private requireEnabledProvider(id: string): SourceProviderDescriptor {
    const descriptor = this.requireProvider(id);
    if (!isProviderEnabled(descriptor)) {
      throw new UnprocessableEntityException(
        `Source provider "${descriptor.id}" is disabled on this server`,
      );
    }
    return descriptor;
  }

  /**
   * Tickets #1357 / #1374 — throws a 403 when `databaseId` is a SYSTEM database (Members, or the Agents pack). The controller calls it only
   * for an agent credential. Identity is the `is_system` flag, never the name. The sentence names the rule and nothing about the database.
   */
  async refuseAgentOnSystemDatabase(databaseId: string): Promise<void> {
    const [row] = await this.db.select({ isSystem: databases.isSystem }).from(databases).where(eq(databases.id, databaseId)).limit(1);
    if (row?.isSystem) {
      throw new ForbiddenException('An agent cannot set up or run a source into a system database (such as Members or the Agents pack): a person does that.');
    }
  }

  async create(
    workspaceId: string,
    databaseId: string,
    input: {
      name: string;
      connection_id: string;
      provider_source: string;
      config: Record<string, unknown>;
      field_mapping: SourceFieldMapping;
      external_key_field_id: string;
      schedule?: string;
      recurrence?: SourceRecurrence;
    },
    actorId: string,
  ) {
    const descriptor = this.requireEnabledProvider(input.provider_source);
    const connection = await this.requireConnectionForProvider(workspaceId, input.connection_id, descriptor);
    const { providerConfig, writeBack, conflictPolicy, requireApprovalForPush, matchExisting: rawMatch } = splitReservedConfig(input.config ?? {});
    const matchExisting = parseMatchExisting(rawMatch);
    const parsedConfig = descriptor.configSchema.safeParse(providerConfig);
    if (!parsedConfig.success) {
      throw new BadRequestException(`Invalid config for "${descriptor.id}": ${parsedConfig.error.message}`);
    }
    if (!mappedFieldIds(input.field_mapping).includes(input.external_key_field_id)) {
      throw new BadRequestException('external_key_field_id must be one of field_mapping\'s target fields');
    }
    this.assertConflictPolicySupported(descriptor, conflictPolicy);

    // #340 — daily is the default for a NEW source. A recurrence, when given,
    // drives scheduling; `schedule` is stored as its coarse shadow so the
    // not-null column + legacy index stay valid. A caller passing only the
    // legacy `schedule` (pre-#340 clients, existing tests) keeps that path.
    const recurrence: SourceRecurrence | undefined =
      input.recurrence ?? (input.schedule ? undefined : DEFAULT_SOURCE_RECURRENCE);
    const schedule = recurrence ? scheduleFromRecurrence(recurrence) : input.schedule!;

    const [row] = await this.db
      .insert(sources)
      .values({
        workspaceId,
        connectionId: connection.id,
        name: input.name,
        providerSource: descriptor.id,
        config: {
          ...parsedConfig.data,
          [WRITE_BACK_CONFIG_KEY]: writeBack,
          [CONFLICT_POLICY_CONFIG_KEY]: conflictPolicy,
          [REQUIRE_APPROVAL_CONFIG_KEY]: requireApprovalForPush,
          ...(matchExisting ? { [MATCH_EXISTING_CONFIG_KEY]: matchExisting } : {}),
        },
        targetDatabaseId: databaseId,
        fieldMapping: input.field_mapping,
        externalKeyFieldId: input.external_key_field_id,
        schedule,
        recurrence: recurrence ?? null,
        status: 'active',
        cursor: {},
        createdBy: actorId,
      })
      .returning();
    return this.present(row!);
  }

  /** #280 — newest_wins needs a comparable external timestamp; a provider
   * that never declared one must refuse it rather than silently comparing
   * incomparable clocks. */
  private assertConflictPolicySupported(descriptor: SourceProviderDescriptor, policy: SourceConflictPolicy): void {
    if (policy === 'newest_wins' && !descriptor.supportsNewestWins?.()) {
      throw new UnprocessableEntityException(
        `"${descriptor.id}" has no comparable external timestamp — newest_wins is not available for this provider`,
      );
    }
  }

  private async requireConnectionForProvider(
    workspaceId: string,
    connectionId: string,
    descriptor: SourceProviderDescriptor,
  ) {
    const { provider } = await this.connectionsService.getDecryptedAuth(workspaceId, connectionId).catch(() => {
      throw new NotFoundException('Connection not found');
    });
    if (provider !== descriptor.connectionProvider) {
      throw new BadRequestException(
        `"${descriptor.id}" needs a "${descriptor.connectionProvider}" connection, not "${provider}"`,
      );
    }
    return { id: connectionId };
  }

  private async requireRow(databaseId: string, id: string): Promise<SourceRow> {
    const row = await this.db.query.sources.findFirst({
      where: and(eq(sources.id, id), eq(sources.targetDatabaseId, databaseId)),
    });
    if (!row) throw new NotFoundException('Source not found');
    return row;
  }

  async update(
    databaseId: string,
    id: string,
    input: Partial<{
      name: string;
      connection_id: string;
      config: Record<string, unknown>;
      field_mapping: SourceFieldMapping;
      external_key_field_id: string;
      schedule: string;
      recurrence: SourceRecurrence;
      status: string;
    }>,
  ) {
    const row = await this.requireRow(databaseId, id);
    const descriptor = this.requireProvider(row.providerSource);
    // #279/#280 — a caller editing ordinary provider config (the only shape
    // today's UI sends) carries the existing write_back/conflict_policy
    // settings forward untouched, rather than silently resetting them the
    // moment anything else about the config changes — the same "wholesale
    // replace wipes a framework-owned key" trap #264 hit on views.config,
    // applied here before it could repeat. Each key is carried forward
    // independently: the caller may explicitly change one without mentioning
    // the other.
    const existing = row.config as Record<string, unknown>;
    const existingWriteBack = existing?.[WRITE_BACK_CONFIG_KEY] === true;
    const existingPolicyParsed = sourceConflictPolicySchema.safeParse(existing?.[CONFLICT_POLICY_CONFIG_KEY]);
    const existingPolicy = existingPolicyParsed.success ? existingPolicyParsed.data : DEFAULT_CONFLICT_POLICY;
    const existingRequireApproval = existing?.[REQUIRE_APPROVAL_CONFIG_KEY] === true;
    const nextConfig = input.config
      ? {
          ...input.config,
          [WRITE_BACK_CONFIG_KEY]: Object.prototype.hasOwnProperty.call(input.config, WRITE_BACK_CONFIG_KEY)
            ? input.config[WRITE_BACK_CONFIG_KEY] === true
            : existingWriteBack,
          [CONFLICT_POLICY_CONFIG_KEY]: Object.prototype.hasOwnProperty.call(input.config, CONFLICT_POLICY_CONFIG_KEY)
            ? (sourceConflictPolicySchema.safeParse(input.config[CONFLICT_POLICY_CONFIG_KEY]).success
                ? input.config[CONFLICT_POLICY_CONFIG_KEY]
                : existingPolicy)
            : existingPolicy,
          // #282 — same carry-forward treatment as write_back above: an edit
          // to some OTHER config key must not silently un-gate approval.
          [REQUIRE_APPROVAL_CONFIG_KEY]: Object.prototype.hasOwnProperty.call(input.config, REQUIRE_APPROVAL_CONFIG_KEY)
            ? input.config[REQUIRE_APPROVAL_CONFIG_KEY] === true
            : existingRequireApproval,
          // Ticket #1470 — carried forward too: editing another key must not silently turn "adopt the Client" into "create a duplicate".
          ...(Object.prototype.hasOwnProperty.call(input.config, MATCH_EXISTING_CONFIG_KEY)
            ? input.config[MATCH_EXISTING_CONFIG_KEY] === null
              ? {}
              : { [MATCH_EXISTING_CONFIG_KEY]: parseMatchExisting(input.config[MATCH_EXISTING_CONFIG_KEY]) }
            : existing?.[MATCH_EXISTING_CONFIG_KEY] !== undefined
              ? { [MATCH_EXISTING_CONFIG_KEY]: existing[MATCH_EXISTING_CONFIG_KEY] }
              : {}),
        }
      : existing;
    if (input.config) {
      const { providerConfig, conflictPolicy } = splitReservedConfig(nextConfig);
      const parsed = descriptor.configSchema.safeParse(providerConfig);
      if (!parsed.success) throw new BadRequestException(`Invalid config for "${descriptor.id}": ${parsed.error.message}`);
      this.assertConflictPolicySupported(descriptor, conflictPolicy);
    }
    const nextMapping = input.field_mapping ?? (row.fieldMapping as SourceFieldMapping);
    const nextKeyFieldId = input.external_key_field_id ?? row.externalKeyFieldId;
    if (!mappedFieldIds(nextMapping).includes(nextKeyFieldId)) {
      throw new BadRequestException('external_key_field_id must be one of field_mapping\'s target fields');
    }
    if (input.connection_id) {
      await this.requireConnectionForProvider(row.workspaceId, input.connection_id, descriptor);
    }

    // #340 — a new recurrence also refreshes the coarse `schedule` shadow;
    // switching back to a legacy `schedule` clears the recurrence so scheduling
    // reverts to the interval path.
    const nextRecurrence: SourceRecurrence | null = input.recurrence
      ? input.recurrence
      : input.schedule
        ? null
        : (row.recurrence as SourceRecurrence | null);
    const nextSchedule = input.recurrence
      ? scheduleFromRecurrence(input.recurrence)
      : (input.schedule ?? row.schedule);

    const [updated] = await this.db
      .update(sources)
      .set({
        name: input.name ?? row.name,
        connectionId: input.connection_id ?? row.connectionId,
        config: nextConfig,
        fieldMapping: nextMapping,
        externalKeyFieldId: nextKeyFieldId,
        schedule: nextSchedule,
        recurrence: nextRecurrence,
        status: input.status ?? row.status,
      })
      .where(eq(sources.id, id))
      .returning();
    return this.present(updated!);
  }

  /** Deleting a source stops syncing but leaves every record it created intact. */
  async remove(databaseId: string, id: string, actorId?: string) {
    // #1178 — after the row is found (a missing one stays a 404), before it is deleted: the agent's own `delete` policy holds a run
    // credential's delete (202). The delete is a HARD delete of the source's configuration and run history link.
    const row = await this.requireRow(databaseId, id);
    await this.agentDeletes.holdIfAgentPolicy({
      workspaceId: row.workspaceId,
      kind: 'source',
      actorId: actorId ?? currentActor()?.userId ?? row.createdBy ?? '',
      databaseId,
      label: `the source "${row.name}"`,
      params: { source_id: id },
    });
    const deleted = await this.db
      .delete(sources)
      .where(and(eq(sources.id, id), eq(sources.targetDatabaseId, databaseId)))
      .returning({ id: sources.id });
    if (deleted.length === 0) throw new NotFoundException('Source not found');
    return { deleted: true };
  }

  async runs(databaseId: string, id: string, limit = 50) {
    await this.requireRow(databaseId, id);
    const rows = await this.db.query.sourceRuns.findMany({
      where: eq(sourceRuns.sourceId, id),
      orderBy: [desc(sourceRuns.startedAt)],
      limit: Math.min(Math.max(limit, 1), 200),
    });
    return { data: rows.map((r) => this.presentRun(r)) };
  }

  private presentRun(row: typeof sourceRuns.$inferSelect) {
    return {
      id: row.id,
      source_id: row.sourceId,
      status: row.status,
      fetched: row.fetched,
      created: row.created,
      updated: row.updated,
      error: row.error,
      started_at: row.startedAt.toISOString(),
      finished_at: row.finishedAt ? row.finishedAt.toISOString() : null,
      stats: (row.stats as Record<string, unknown> | null) ?? null,
    };
  }

  /** Manual "Sync now" — runs immediately, ignoring the schedule gate. */
  async syncNow(databaseId: string, id: string) {
    const row = await this.requireRow(databaseId, id);
    const run = await this.runOne(row);
    return this.presentRun(run);
  }

  // ── scheduler ────────────────────────────────────────────────────────────

  /** One scheduler pass — public so tests can invoke it directly. */
  async tick(): Promise<void> {
    const now = new Date();
    const candidates = await this.db.query.sources.findMany({
      where: and(
        eq(sources.status, 'active'),
        or(
          isNull(sources.lastSyncAt),
          // #340 — for a recurrence source this is a cheap SUPERSET filter (a
          // source can never be due before its minimum inter-slot gap has
          // elapsed); `isRecurrenceDue` below makes the exact wall-clock
          // decision in JS. Legacy sources (recurrence NULL) keep the precise
          // interval CASE they always had.
          sql`CASE
            WHEN ${sources.recurrence} IS NOT NULL THEN
              ${sources.lastSyncAt} + (CASE ${sources.recurrence}->>'kind'
                WHEN 'hourly' THEN interval '59 minutes'
                WHEN 'weekly' THEN interval '6 days'
                ELSE interval '23 hours' END) <= now()
            ELSE
              ${sources.lastSyncAt} + (CASE ${sources.schedule}
                WHEN '15m' THEN interval '15 minutes'
                WHEN 'hour' THEN interval '1 hour'
                ELSE interval '1 day' END) <= now()
          END`,
        ),
      ),
      limit: 20,
    });
    // Precise wall-clock gate for recurrence sources; legacy sources are
    // already precisely filtered by the interval CASE above.
    const due = candidates.filter((source) => {
      const recurrence = source.recurrence as SourceRecurrence | null;
      return !recurrence || isRecurrenceDue(recurrence, source.lastSyncAt, now);
    });
    for (const source of due) {
      const lockResult = (await this.db.execute(
        sql`SELECT pg_try_advisory_lock(hashtext(${source.id})) AS locked`,
      )) as unknown as { rows?: Array<{ locked: boolean }> };
      if (!lockResult.rows?.[0]?.locked) continue;
      try {
        await this.runOne(source);
      } catch (error) {
        this.logger.warn(`source ${source.id} tick failed: ${String(error)}`);
      } finally {
        await this.db.execute(sql`SELECT pg_advisory_unlock(hashtext(${source.id}))`);
      }
    }
  }

  /**
   * Flips a source to 'error' and notifies its creator when its connection is
   * gone — reached both when the FK's ON DELETE SET NULL already nulled
   * `connectionId` (the common case — Postgres does this synchronously on
   * ConnectionsService.remove()) and, belt-and-suspenders, if a decrypt/
   * lookup against a still-set id ever fails for some other reason. Same
   * notification shape as ConnectionsService.flagExpired's own recipient.
   */
  private async flagConnectionGone(source: SourceRow, startedAt: Date) {
    await this.db.update(sources).set({ status: 'error' }).where(eq(sources.id, source.id));
    if (source.createdBy) {
      await this.notifications
        .notify({
          workspaceId: source.workspaceId,
          actorId: source.createdBy,
          type: 'connection_error',
          recipients: [source.createdBy],
          snippet: `Source "${source.name}" needs a connection reconnected`,
          allowSelf: true,
        })
        .catch(() => undefined);
    }
    return this.finishRun(source, startedAt, 'error', 'Connection was deleted', { fetched: 0, created: 0, updated: 0 });
  }

  /** Runs one sync cycle for a source, end to end, and returns the run row. */
  /** #1377 — a source sync is an import run: the events it causes post nothing to a Slack channel subscription. */
  private runOne(source: SourceRow): Promise<typeof sourceRuns.$inferSelect> {
    return runAsImportRun(() => this.runOneInRun(source));
  }

  private async runOneInRun(source: SourceRow): Promise<typeof sourceRuns.$inferSelect> {
    const startedAt = new Date();

    if (!source.connectionId) {
      return this.flagConnectionGone(source, startedAt);
    }

    let auth: unknown;
    let connectionProvider: string;
    try {
      const decrypted = await this.connectionsService.getDecryptedAuth(source.workspaceId, source.connectionId);
      auth = decrypted.auth;
      connectionProvider = decrypted.provider;
    } catch {
      return this.flagConnectionGone(source, startedAt);
    }

    const descriptor = SOURCE_PROVIDER_REGISTRY.get(source.providerSource);
    if (!descriptor) {
      return this.finishRun(source, startedAt, 'error', `Unknown provider "${source.providerSource}"`, {
        fetched: 0,
        created: 0,
        updated: 0,
      });
    }

    const capSkip = await this.checkMonthlyCap(source, startedAt);
    if (capSkip) return capSkip;

    const budgetFor = QUOTA_BUDGET_BY_CONNECTION_PROVIDER[connectionProvider];
    if (budgetFor) {
      const estimate = descriptor.estimateQuotaUnits?.(source.config as Record<string, unknown>) ?? 1;
      const allowed = await this.connectionsService.checkAndConsumeQuota(source.connectionId, estimate, budgetFor());
      if (!allowed) {
        return this.finishRun(source, startedAt, 'skipped_quota', null, { fetched: 0, created: 0, updated: 0 });
      }
    }

    const defs = await this.recordsService.fieldDefs(source.targetDatabaseId);
    const apiNameByFieldId = new Map(defs.map((d) => [d.id, d.api_name]));
    const fieldMapping = source.fieldMapping as SourceFieldMapping;
    const stats: { fetched: number; created: number; updated: number; unchanged?: number } = { fetched: 0, created: 0, updated: 0 };
    const actorId = source.createdBy ?? 'source-sync';
    const matchExisting = parseMatchExistingLoose((source.config as Record<string, unknown>)[MATCH_EXISTING_CONFIG_KEY]);
    const matchStats = { matched: 0, ambiguous: 0, unmatched: 0 };

    const ctx: SourceSyncContext = {
      auth,
      config: source.config as Record<string, unknown>,
      cursor: source.cursor as Record<string, unknown>,
      since: source.lastSyncAt ?? undefined,
      fetcher: this.fetcher,
      emit: async (items) => {
        stats.fetched += items.length;
        await this.upsertBatch(
          source.workspaceId,
          source.targetDatabaseId,
          fieldMapping,
          source.externalKeyFieldId,
          apiNameByFieldId,
          actorId,
          items,
          stats,
          matchExisting,
          matchStats,
        );
      },
      lookupSourceKeys: (otherSourceId) => this.lookupSourceKeys(source.workspaceId, otherSourceId),
    };

    try {
      const result = await descriptor.sync(ctx);
      // Ticket #1470 — `more`: the provider stopped at its per-run page budget with work left. Keep the cursor, and clear `lastSyncAt`
      // so the NEXT 60 s scheduler pass picks the source up again instead of waiting for its next daily/hourly slot (a large first
      // backfill finishes in one sitting). The run is still 'ok': everything it fetched is stored.
      // A successful run also clears an error status the engine set earlier (a rejected key that has since been fixed).
      await this.db
        .update(sources)
        .set({ lastSyncAt: result.more ? null : new Date(), cursor: result.cursor, ...(source.status === 'error' ? { status: 'active' } : {}) })
        .where(eq(sources.id, source.id));
      let providerStats: Record<string, unknown> | undefined = result.stats;
      if (matchExisting) providerStats = { ...providerStats, match_existing: matchStats };
      if (stats.unchanged) providerStats = { ...providerStats, unchanged: stats.unchanged };
      const hook = this.postRunHooks.find((h) => source.providerSource.startsWith(h.prefix));
      if (hook) {
        try {
          const extra = await hook.run(source);
          if (extra) providerStats = { ...providerStats, ...extra };
        } catch (hookError) {
          const hookMessage = scrubStripeKeys((hookError as Error).message ?? 'post-run step failed').slice(0, 300);
          this.logger.warn(`source ${source.id} post-run step failed: ${hookMessage}`);
          providerStats = { ...providerStats, post_run_error: hookMessage };
        }
      }
      // Ticket #1475: an old connection without an account identity records it now that its key has just proven it works.
      await this.connectionsService.adoptIdentity?.(source.workspaceId, source.connectionId).catch(() => false);
      return this.finishRun(source, startedAt, 'ok', null, stats, providerStats);
    } catch (error) {
      // Scrubbed here as well as where a provider builds its message: a run's error text is shown to every member who can see the source.
      const message = scrubStripeKeys((error as Error).message ?? 'sync failed').slice(0, 500);
      if (error instanceof SourceSyncError && error.cursor) {
        await this.db.update(sources).set({ cursor: error.cursor }).where(eq(sources.id, source.id));
      }
      // Ticket #1470 — an error that only a person can fix (Stripe: 401 / 403) puts the source in its error status, like a deleted
      // connection does, and tells its creator. A transient one (429, 5xx, network) leaves it active to retry on schedule.
      if ((error as { needsReconnect?: boolean }).needsReconnect === true) await this.flagNeedsAttention(source, message);
      return this.finishRun(source, startedAt, 'error', message, stats);
    }
  }

  private async flagNeedsAttention(source: SourceRow, message: string) {
    await this.db.update(sources).set({ status: 'error' }).where(eq(sources.id, source.id));
    if (source.createdBy) {
      await this.notifications
        .notify({
          workspaceId: source.workspaceId,
          actorId: source.createdBy,
          type: 'connection_error',
          recipients: [source.createdBy],
          snippet: `Source "${source.name}" stopped: ${message.slice(0, 120)}`,
          allowSelf: true,
        })
        .catch(() => undefined);
    }
  }

  /**
   * MN-262 — a source-level monthly run cap (e.g. Apify's `monthly_run_cap`
   * config; opt-in per source, absent for every provider that doesn't set
   * one). Counts this calendar month's actually-attempted runs ('ok'/'error'
   * — a quota/cap skip never itself counts against the cap) against the
   * source; once at or over, returns a 'skipped_cap' run instead of letting
   * `runOne` call `descriptor.sync()`. Notifies the source's creator once per
   * month (tracked in `cursor.cap_notified_month`, not a new column) rather
   * than once per scheduler tick.
   */
  private async checkMonthlyCap(
    source: SourceRow,
    startedAt: Date,
  ): Promise<typeof sourceRuns.$inferSelect | null> {
    const cap = (source.config as Record<string, unknown>)['monthly_run_cap'];
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return null;

    const monthStart = new Date(Date.UTC(startedAt.getUTCFullYear(), startedAt.getUTCMonth(), 1));
    const monthKey = monthStart.toISOString().slice(0, 7);
    const [row] = await this.db
      .select({ count: sql<number>`count(*)::int` })
      .from(sourceRuns)
      .where(
        and(
          eq(sourceRuns.sourceId, source.id),
          gte(sourceRuns.startedAt, monthStart),
          inArray(sourceRuns.status, ['ok', 'error']),
        ),
      );
    if ((row?.count ?? 0) < cap) return null;

    const cursor = (source.cursor as Record<string, unknown>) ?? {};
    if (cursor['cap_notified_month'] !== monthKey) {
      await this.db
        .update(sources)
        .set({ cursor: { ...cursor, cap_notified_month: monthKey } })
        .where(eq(sources.id, source.id));
      if (source.createdBy) {
        await this.notifications
          .notify({
            workspaceId: source.workspaceId,
            actorId: source.createdBy,
            type: 'source_run_cap_reached',
            recipients: [source.createdBy],
            snippet: `Source "${source.name}" hit its monthly run cap (${cap}) — syncing is paused until next month`,
            allowSelf: true,
          })
          .catch(() => undefined);
      }
    }
    return this.finishRun(source, startedAt, 'skipped_cap', null, { fetched: 0, created: 0, updated: 0 });
  }

  private async finishRun(
    source: SourceRow,
    startedAt: Date,
    status: string,
    error: string | null,
    stats: { fetched: number; created: number; updated: number },
    providerStats?: Record<string, unknown>,
  ) {
    const [row] = await this.db
      .insert(sourceRuns)
      .values({
        sourceId: source.id,
        workspaceId: source.workspaceId,
        startedAt,
        finishedAt: new Date(),
        status,
        fetched: stats.fetched,
        created: stats.created,
        updated: stats.updated,
        error,
        stats: providerStats ?? null,
      })
      .returning();
    return row!;
  }

  /** External-key values already stored by another source's target database
   * (#239 — youtube.metrics pairing with a youtube.videos source). */
  private async lookupSourceKeys(workspaceId: string, otherSourceId: string): Promise<string[]> {
    const other = await this.db.query.sources.findFirst({
      where: and(eq(sources.id, otherSourceId), eq(sources.workspaceId, workspaceId)),
    });
    if (!other) return [];
    const rows = await this.db
      .select({ extVal: sql<string | null>`(${records.values}->>${other.externalKeyFieldId})` })
      .from(records)
      .where(
        and(
          eq(records.databaseId, other.targetDatabaseId),
          isNull(records.deletedAt),
          sql`(${records.values} ? ${other.externalKeyFieldId})`,
        ),
      );
    return rows.map((r) => r.extVal).filter((v): v is string => Boolean(v));
  }

  /**
   * #24 — the webhook ingress reuse point. A verified inbound webhook
   * (integrations/shopify-webhook.controller.ts) upserts through the SAME
   * idempotent, GID-keyed engine the scheduler drives (`upsertBatch`), so a
   * real-time push and a scheduled tick for the same object converge to one
   * record instead of forking a second write path.
   *
   * Routes to the source(s) for `providerSource` attached to `connectionId` in
   * this workspace (a connection's own catalogue — not another store's), and
   * no-ops when none is attached (e.g. a product push carrying variants when no
   * `shopify.variants` source exists). `items` are already in the provider
   * mapper's emit shape. The subscriber that materializes relations fires off
   * the `record_created`/`record_updated` these writes emit, exactly as it does
   * for a scheduled sync. Returns aggregate {matched, created, updated}.
   */
  async ingestExternalItems(
    workspaceId: string,
    connectionId: string,
    providerSource: string,
    items: Array<Record<string, unknown>>,
  ): Promise<{ matched: boolean; created: number; updated: number }> {
    if (items.length === 0) return { matched: false, created: 0, updated: 0 };
    const rows = await this.db.query.sources.findMany({
      where: and(
        eq(sources.workspaceId, workspaceId),
        eq(sources.connectionId, connectionId),
        eq(sources.providerSource, providerSource),
      ),
    });
    if (rows.length === 0) return { matched: false, created: 0, updated: 0 };

    const stats = { created: 0, updated: 0 };
    for (const source of rows) {
      const defs = await this.recordsService.fieldDefs(source.targetDatabaseId);
      const apiNameByFieldId = new Map(defs.map((d) => [d.id, d.api_name]));
      await this.upsertBatch(
        source.workspaceId,
        source.targetDatabaseId,
        source.fieldMapping as SourceFieldMapping,
        source.externalKeyFieldId,
        apiNameByFieldId,
        source.createdBy ?? 'shopify-webhook',
        items,
        stats,
      );
    }
    return { matched: true, ...stats };
  }

  /**
   * The upsert engine (#239's correctness invariant): looks up existing
   * records by the external key, then CREATEs new ones or UPDATEs only the
   * mapped field_ids — never anything else. RecordsService.update() already
   * merges onto the existing `values` object (records.service.ts), so simply
   * never including an unmapped api_name in `input` is sufficient: a field a
   * human or agent wrote that has no counterpart in fieldMapping is never
   * touched, on this sync or any later one.
   *
   * #280 — direction is an ADDITIONAL restriction on top of that guarantee,
   * never a widening: a field mapped `out` is skipped here exactly like an
   * unmapped one, so a pull can never write it. A field mapped `in` or `both`
   * (or a legacy bare-uuid entry, which normalizeFieldMapping treats as `in`)
   * behaves exactly as every field did before this ticket.
   */
  private async upsertBatch(
    workspaceId: string,
    targetDatabaseId: string,
    fieldMapping: SourceFieldMapping,
    externalKeyFieldId: string,
    apiNameByFieldId: Map<string, string>,
    actorId: string,
    items: Array<Record<string, unknown>>,
    stats: { created: number; updated: number; unchanged?: number },
    matchExisting?: MatchExisting,
    matchStats?: { matched: number; ambiguous: number; unmatched: number },
  ): Promise<void> {
    if (items.length === 0) return;
    const normalized = normalizeFieldMapping(fieldMapping);
    const pullable = Object.fromEntries(
      Object.entries(normalized).filter(([, entry]) => entry.direction === 'in' || entry.direction === 'both'),
    );
    const externalKeyExternalName = Object.entries(normalized).find(([, entry]) => entry.fieldId === externalKeyFieldId)?.[0];
    if (!externalKeyExternalName) return;

    const externalValues = items
      .map((item) => item[externalKeyExternalName])
      .filter((v): v is string | number => v !== undefined && v !== null)
      .map((v) => String(v));
    if (externalValues.length === 0) return;

    // `IN (...)`, not `= ANY($1::text[])` — an array bound through drizzle's
    // `sql` tag expands to one placeholder PER ELEMENT (not a single array
    // parameter), the same reason query-compiler.ts's compileIdSet builds its
    // id lists this way (sql.join + IN) rather than casting a bound array.
    const externalValuesList = sql.join(
      externalValues.map((v) => sql`${v}`),
      sql`, `,
    );
    const existingRows = await this.db
      .select({ id: records.id, updatedAt: records.updatedAt, extVal: sql<string | null>`(${records.values}->>${externalKeyFieldId})` })
      .from(records)
      .where(
        and(
          eq(records.databaseId, targetDatabaseId),
          isNull(records.deletedAt),
          sql`(${records.values}->>${externalKeyFieldId}) IN (${externalValuesList})`,
        ),
      );
    const updatedAtById = new Map(existingRows.map((r) => [r.id, r.updatedAt.getTime()]));
    const existingByExtVal = new Map(existingRows.filter((r) => r.extVal !== null).map((r) => [r.extVal as string, r.id]));

    // Ticket #1470 — match_existing. For an item the external key does not know yet, look for an EXISTING record whose `field_id` equals
    // the item's `key` value (compared trimmed and case-insensitively) AND which has no external key yet. Rules, all of them:
    //  - exactly one such record  -> ADOPT it: its external key is set and the mapped fields are updated (nothing unmapped is touched);
    //  - more than one            -> AMBIGUOUS: skipped and counted, never guessed;
    //  - none                     -> UNMATCHED: skipped and counted, NOT created (the point is to land on the people already there);
    //  - a record that already carries an external key is never taken over, so two source objects sharing one email cannot both claim
    //    it: the first one synced adopts it, the second is counted unmatched.
    const adoptable = new Map<string, string[]>();
    if (matchExisting) {
      const wanted = [
        ...new Set(
          items
            .filter((item) => {
              const k = item[externalKeyExternalName];
              return k !== undefined && k !== null && !existingByExtVal.has(String(k));
            })
            .map((item) => item[matchExisting.key])
            .filter((v): v is string => typeof v === 'string' && v.trim() !== '')
            .map((v) => v.trim().toLowerCase()),
        ),
      ];
      if (wanted.length > 0) {
        const wantedList = sql.join(
          wanted.map((v) => sql`${v}`),
          sql`, `,
        );
        const rows = await this.db
          .select({ id: records.id, email: sql<string>`lower(btrim(${records.values}->>${matchExisting.field_id}))` })
          .from(records)
          .where(
            and(
              eq(records.databaseId, targetDatabaseId),
              isNull(records.deletedAt),
              sql`lower(btrim(${records.values}->>${matchExisting.field_id})) IN (${wantedList})`,
              sql`COALESCE(${records.values}->>${externalKeyFieldId}, '') = ''`,
            ),
          );
        for (const r of rows) adoptable.set(r.email, [...(adoptable.get(r.email) ?? []), r.id]);
      }
    }

    for (const item of items) {
      const rawExtVal = item[externalKeyExternalName];
      if (rawExtVal === undefined || rawExtVal === null) continue;
      const extVal = String(rawExtVal);

      const input: Record<string, unknown> = {};
      for (const [externalKey, entry] of Object.entries(pullable)) {
        if (item[externalKey] === undefined) continue;
        const apiName = apiNameByFieldId.get(entry.fieldId);
        if (!apiName) continue; // field mapping pointed at a field that no longer exists
        input[apiName] = item[externalKey];
      }
      if (Object.keys(input).length === 0) continue;

      let existingId = existingByExtVal.get(extVal);
      // Ticket #1470 — a tombstone ("deleted in the source") for something never stored must not conjure a stub record.
      if (!existingId && item['__update_only'] === true) continue;
      if (!existingId && matchExisting) {
        const probe = item[matchExisting.key];
        const candidates = typeof probe === 'string' ? (adoptable.get(probe.trim().toLowerCase()) ?? []) : [];
        if (candidates.length === 1) {
          existingId = candidates[0];
          adoptable.set((probe as string).trim().toLowerCase(), []); // taken: a second source object with this email finds nothing
          if (matchStats) matchStats.matched += 1;
        } else if (candidates.length > 1) {
          if (matchStats) matchStats.ambiguous += 1;
          continue;
        } else {
          if (matchStats) matchStats.unmatched += 1;
          continue;
        }
      }
      // #481 — an external-source sync run, never a person typing.
      if (existingId) {
        const after = await this.recordsService.update(workspaceId, targetDatabaseId, existingId, input, actorId, 1, 'automation');
        // Ticket #1470 follow-up — `records.update` writes nothing and keeps `updated_at` when no value differs (it compares each
        // field with what is stored). Read that: a row the source re-sent unchanged (an overlap window re-reads rows on purpose) is
        // UNCHANGED, not "updated", so run history does not overstate. An adopted record (match_existing) is not in the map: it was
        // never "updated" by an earlier run, and is counted as updated.
        const before = updatedAtById.get(existingId);
        if (before !== undefined && new Date(after.updated_at).getTime() === before) stats.unchanged = (stats.unchanged ?? 0) + 1;
        else stats.updated += 1;
      } else {
        const created = await this.recordsService.create(workspaceId, targetDatabaseId, input, actorId, 1, 'automation');
        existingByExtVal.set(extVal, created.id);
        stats.created += 1;
      }
    }
  }
}

/** At run time a stored config is trusted but not assumed: an unparseable `match_existing` means "no matching" (the run still works), never a throw. */
function parseMatchExistingLoose(raw: unknown): MatchExisting | undefined {
  const parsed = matchExistingSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/** Best-effort ZodObject → plain-JSON form spec, for the web dialog's generic
 * config-form renderer (GET .../sources/providers). Loose by design — every
 * provider's configSchema here is a flat object of optional strings/arrays. */
type ZodIntrospectable = { description?: string; isOptional?: () => boolean; _def?: { type?: string; innerType?: ZodIntrospectable } };

/** Unwraps ZodDefault/ZodOptional wrappers to the underlying base type, e.g.
 * `z.boolean().default(false)` → the `z.boolean()` inside — so `kindOf` sees
 * "boolean", not the wrapper's own def. */
function unwrapZodType(field: ZodIntrospectable): ZodIntrospectable {
  let cur = field;
  while (cur?._def?.innerType) cur = cur._def.innerType;
  return cur;
}

/** Best-effort "what kind of input does this need" for the web dialog's
 * generic config-form renderer — MN-262's `input` (record) and `include_raw`
 * (boolean) are the first fields needing anything other than a plain text
 * box. Loose by design, same spirit as the rest of this function. */
function kindOfZodType(field: ZodIntrospectable): 'string' | 'number' | 'boolean' | 'array' | 'json' {
  const base = unwrapZodType(field)?._def?.type;
  if (base === 'boolean') return 'boolean';
  if (base === 'number') return 'number';
  if (base === 'array') return 'array';
  if (base === 'record' || base === 'object') return 'json';
  return 'string';
}

function zodShapeToFormSpec(schema: { shape?: Record<string, unknown> }): Record<string, unknown> {
  const shape = (schema as { shape: Record<string, ZodIntrospectable> }).shape ?? {};
  const spec: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    spec[key] = {
      description: field?.description ?? null,
      required: field?.isOptional ? !field.isOptional() : true,
      kind: kindOfZodType(field),
    };
  }
  return spec;
}
