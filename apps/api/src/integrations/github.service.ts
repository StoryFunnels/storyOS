import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, UnprocessableEntityException } from '@nestjs/common';
import { runAsImportRun } from '../common/import-run-context';
import { and, eq, sql } from 'drizzle-orm';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { databases as databasesTable, fields as fieldsTable, selectOptions, workspaces } from '../db/schema';
import { notDeleted } from '../db/soft-delete';
import { env } from '../config/env';
import { DatabasesService } from '../databases/databases.service';
import { FieldsService } from '../fields/fields.service';
import { RecordsService } from '../records/records.service';
import { RelationsService } from '../relations/relations.service';
import { SpacesService } from '../workspaces/spaces.service';
import type { Membership } from '../workspaces/workspace-access.guard';
import { GithubAppService } from './github-app.service';
import { resolveGithubActor } from './github-actor';
import { withLinkDatabases } from './github-link-database';
import {
  clipReason,
  describeSyncFailure,
  presentSync,
  pruneSyncStatus,
  SYNC_MAX_PAGES,
  SYNC_PAGE_SIZE,
  type RepoSyncRecord,
  type SyncStatusStore,
  type SyncTrigger,
} from './github-sync-status';
import { openFields, sealFields, SEALED_SETTING_FIELDS } from '../common/settings-secret';

interface GithubIssue {
  number: number;
  title: string;
  state: 'open' | 'closed';
  html_url: string;
  labels: Array<{ name: string }>;
  assignee: { login: string } | null;
  pull_request?: object; // present when the "issue" is actually a PR
  body?: string | null;
}

interface GithubPull {
  number: number;
  title: string;
  state: 'open' | 'closed';
  merged_at: string | null;
  html_url: string;
  user: { login: string } | null;
  head: { ref: string };
  draft?: boolean;
}

/**
 * Which PR event moves the linked record where. Values are state-option
 * **labels** (not ids): a label survives a workspace re-provisioning the option,
 * and it is what an admin actually types. An explicit `null` means "this event
 * moves nothing" — that is how you switch a default off (see DEFAULT_STATE_AUTOMATION).
 */
export interface GithubStateAutomation {
  opened?: string | null;
  reopened?: string | null;
  review_requested?: string | null;
  review_approved?: string | null;
  review_changes_requested?: string | null;
  merged?: string | null;
  closed?: string | null;
  pushed?: string | null;
}

/** AC 4's defaults — opened → In Progress, review_requested → In Review, merged → Done. */
export const DEFAULT_STATE_AUTOMATION: GithubStateAutomation = {
  opened: 'In Progress',
  reopened: 'In Progress',
  review_requested: 'In Review',
  review_approved: null,
  review_changes_requested: null,
  merged: 'Done',
  // A PR closed *without* merging is an abandoned attempt, not a finished one —
  // moving the record anywhere on it would be a guess, so it defaults to off.
  closed: null,
  pushed: null,
};

/** Drop tally entries for repos that are now selected; undefined when nothing is left. */
function withoutSelected(
  tally: IgnoredDeliveries | undefined,
  selected: string[] | undefined,
): IgnoredDeliveries | undefined {
  if (!tally) return undefined;
  if (!selected || selected.length === 0) return tally;
  const kept = Object.fromEntries(Object.entries(tally).filter(([repo]) => !selected.includes(repo)));
  return Object.keys(kept).length > 0 ? (kept as IgnoredDeliveries) : undefined;
}

/** Client shape: newest first, with the overflow bucket reported separately. */
function presentIgnored(tally: IgnoredDeliveries | undefined) {
  const entries = Object.entries(tally ?? {}).filter(([repo]) => repo !== '_overflow') as Array<
    [string, IgnoredDelivery]
  >;
  return {
    repos: entries
      .map(([repo, v]) => ({ repo, ...v }))
      .sort((a, b) => b.last_seen_at.localeCompare(a.last_seen_at)),
    other_count: tally?._overflow?.count ?? 0,
  };
}

export interface GithubConfig {
  /** PAT. Optional: only the checks lookup (AC 3) needs it — the webhook does not. */
  token?: string;
  repos?: string[];
  /**
   * The GitHub App installation this workspace connected via OAuth (#247). Not a
   * secret — it names an installation, not a credential — so it is safe to return.
   * The installation TOKEN is minted on demand and never stored here.
   */
  installation_id?: number;
  /** HMAC-SHA256 key for `x-hub-signature-256` on inbound deliveries (#42). Write-only. */
  webhook_secret?: string;
  /**
   * The identity webhook-driven writes act as. There is no caller on an inbound
   * delivery, so writes are attributed to the admin who configured the hook —
   * never to a synthetic superuser.
   */
  webhook_actor_id?: string;
  /**
   * LEGACY single link database: which database `story-<n>` branch numbers resolve against (numbers are per-database). Applies to every
   * repo until the first per-repo save, which migrates it into `link_databases` and drops it (ticket #1368, github-link-database.ts).
   */
  link_database_id?: string;
  /**
   * Ticket #1368: the link database PER REPO, keyed by lower-case `owner/name`. Once present (even empty) only a repo's own entry counts;
   * a repo with none links nothing by number or identifier. Database ids, not secrets.
   */
  link_databases?: Record<string, string>;
  state_automation?: GithubStateAutomation;
  /** Code & reviews settings (#43) — account-level, not a secret. */
  reviews_settings?: GithubReviewSettings;
  /**
   * #828: deliveries that authenticated as this workspace but were skipped because
   * their repository is not in `repos`. Keyed by full name. Bounded: at most
   * MAX_IGNORED_REPOS keys, the rest only counted in `_overflow` (see
   * recordIgnoredDelivery). Not a secret; reset by disconnect, and an entry is
   * dropped the moment its repo is selected.
   */
  ignored_deliveries?: IgnoredDeliveries;
  /**
   * Ticket #1477: what the last event and the last sync did, PER tracked repository (github-sync-status.ts). Not a secret; pruned to the
   * tracked repos on save, cleared by disconnect.
   */
  sync_status?: SyncStatusStore;
}

export interface IgnoredDelivery {
  count: number;
  first_seen_at: string;
  last_seen_at: string;
  last_event: string;
}
export type IgnoredDeliveries = Record<string, IgnoredDelivery> & {
  _overflow?: { count: number; last_seen_at: string };
};

/** Distinct unselected repos remembered per workspace. A GitHub org rarely has more. */
export const MAX_IGNORED_REPOS = 50;

/** Code & reviews settings (#43 AC 5). Workspace-wide, stored alongside the rest
 *  of the GitHub config — no secret in here, so it round-trips through the client
 *  untouched (unlike `token`/`webhook_secret`). */
export interface GithubReviewSettings {
  /** Master switch — off hides the Reviews sidebar section and its API. */
  enabled: boolean;
  /**
   * Draft PRs don't normally request review; when true, requesting a review (or
   * submitting one) on a draft PR also marks it "ready for review" on GitHub.
   */
  auto_convert_draft: boolean;
  default_merge_strategy: 'merge' | 'squash' | 'rebase';
  code_theme: 'auto' | 'light' | 'dark';
  code_font: 'mono' | 'mono_lig' | 'system';
  notifications: {
    review_requests: boolean;
    comments_mentions: boolean;
  };
}

/** A settings PATCH: every field optional, `notifications`' own booleans too —
 *  unlike `Partial<GithubReviewSettings>`, which would still require the whole
 *  `notifications` object once present. */
export type GithubReviewSettingsPatch = Partial<Omit<GithubReviewSettings, 'notifications'>> & {
  notifications?: Partial<GithubReviewSettings['notifications']>;
};

export const DEFAULT_REVIEW_SETTINGS: GithubReviewSettings = {
  enabled: true,
  auto_convert_draft: false,
  // Matches this repo's own merge convention: squash. The citation here used to
  // read "CLAUDE.md: `gh pr merge --squash --auto`", quoting a line that no longer
  // exists — auto-merge was abolished on 2026-08-30 and CLAUDE.md corrected on
  // #773. The STRATEGY is unchanged and still right; only the source was stale.
  default_merge_strategy: 'squash',
  code_theme: 'auto',
  code_font: 'mono',
  notifications: { review_requests: true, comments_mentions: true },
};

export type GithubFetcher = (path: string, token: string) => Promise<unknown>;

/**
 * AC 3's "+ checks". `Unknown` is a first-class value, not a gap: without a PAT
 * there is no checks endpoint to ask, and saying so beats an empty cell that
 * reads as "no checks ran".
 */
const CHECKS_FIELD: Parameters<FieldsService['create']>[1] = {
  display_name: 'Checks',
  type: 'select',
  config: {},
  options: [
    { label: 'Success', color: 'green' },
    { label: 'Pending', color: 'yellow' },
    { label: 'Failure', color: 'red' },
    { label: 'Unknown', color: 'gray' },
  ],
};

/**
 * #247 AC 5: the id of the backlink comment this PR carries on GitHub. Stored as
 * text (comment ids are int64 — beyond a JS number) and, crucially, it is the
 * post-once guard: a set value means "already commented, PATCH don't POST", so a
 * GitHub redelivery never creates a second comment.
 */
const BACKLINK_COMMENT_FIELD: Parameters<FieldsService['create']>[1] = {
  display_name: 'Backlink Comment ID',
  type: 'text',
  config: {},
};
/** Its api_name (slugify('Backlink Comment ID')), used when reading/writing values. */
export const BACKLINK_COMMENT_API = 'backlink_comment_id';

const defaultFetcher: GithubFetcher = async (path, token) => {
  const res = await fetch(`https://api.github.com${path}`, {
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'storyos',
    },
  });
  if (!res.ok) {
    throw new UnprocessableEntityException(`GitHub API ${res.status} for ${path}`);
  }
  return res.json();
};

/**
 * GitHub integration v1 (MN-065): token-based import + refresh of Issues and
 * Pull Requests into a GitHub pack, idempotent by GitHub number, with
 * automatic PR↔Issue linking from "#N" / branch-name references. One-way,
 * webhook-less by design (self-host friendly); the token stays server-side.
 */
@Injectable()
export class GithubService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(GithubService.name);
  private timer: ReturnType<typeof setInterval> | null = null;

  /** Swappable in tests. */
  fetcher: GithubFetcher = defaultFetcher;

  /**
   * #476 — `sync()`'s issues/pulls fetches had NO pagination loop: a single
   * `per_page=100` call silently capped every sync at the newest (or oldest,
   * depending on GitHub's default sort) 100 items, dropping the rest with no
   * error. Mirrors GithubAppService.listRepos' own pagination shape (page-until
   * short-page, bounded so a misbehaving API can't loop forever).
   */
  private async fetchAllPages<T>(basePath: string, token: string): Promise<{ items: T[]; truncated: boolean }> {
    const out: T[] = [];
    let truncated = false;
    for (let page = 1; page <= SYNC_MAX_PAGES; page++) {
      const batch = (await this.fetcher(`${basePath}&page=${page}`, token)) as T[];
      out.push(...batch);
      if (batch.length < SYNC_PAGE_SIZE) break;
      // Ticket #1477: a full last page means there may be more. The old loop stopped here without saying so.
      if (page === SYNC_MAX_PAGES) truncated = true;
    }
    return { items: out, truncated };
  }

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly spaces: SpacesService,
    private readonly databasesService: DatabasesService,
    private readonly fields: FieldsService,
    private readonly recordsService: RecordsService,
    private readonly relationsService: RelationsService,
    private readonly githubApp: GithubAppService,
  ) {}

  /**
   * #476 — a periodic safety net, not the primary mechanism. `sync()`'s intended
   * ongoing path is GithubWebhookService's inbound webhook; this exists because
   * that webhook can silently stop delivering (a rotated secret, a re-issued
   * installation id, a narrowed repo picker — none of which raise an alert, by
   * the webhook handler's own "never 4xx a delivery" design) with nothing else
   * to notice or recover. 15 minutes: frequent enough that "PRs keep appearing
   * without manual intervention" holds even with the webhook fully broken,
   * infrequent enough not to burn through GitHub's rate limit across many
   * workspaces. Mirrors AutomationsService's own setInterval-in-onModuleInit
   * shape (this codebase has no cron/scheduler dependency at all).
   */
  onModuleInit() {
    if (env().NODE_ENV !== 'test') {
      this.timer = setInterval(() => void this.reconcileAll(), 15 * 60_000);
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async reconcileAll(): Promise<void> {
    try {
      await this.reconcileAllInner();
    } catch (err) {
      // An untracked setInterval callback throwing is fatal to the whole
      // process, not just this feature — mirrors AutomationsService.tick().
      this.logger.error(`github reconciliation tick failed: ${String(err)}`);
    }
  }

  private async reconcileAllInner(): Promise<void> {
    // Only workspaces that have actually configured at least one repo — jsonb
    // path query mirrors the advisory-lock precedent's own inline `sql` usage
    // elsewhere in this codebase rather than a full ORM predicate, since
    // `settings` has no typed column for this.
    const configured = await this.db.query.workspaces.findMany({
      where: sql`jsonb_array_length(coalesce(${workspaces.settings}->'github'->'repos', '[]'::jsonb)) > 0`,
      columns: { id: true },
    });
    for (const ws of configured) {
      // Advisory lock: safe if multiple replicas tick simultaneously (same precedent as AutomationsService.tickInner's per-rule lock).
      // Ticket #1477: TRANSACTION-scoped. The lock used to be session-level, taken and released through the pool, so the unlock could run
      // on a different connection than the lock: the lock then stayed held on the first one and every later tick of that workspace saw
      // "locked" and silently `continue`d. A transaction lock is released by the end of the transaction on the connection that took it.
      // The sync itself runs on other pool connections; this transaction only holds the lock.
      let busy = false;
      try {
        await this.db.transaction(async (tx) => {
          const lockResult = (await tx.execute(
            sql`SELECT pg_try_advisory_xact_lock(hashtext(${`github-sync:${ws.id}`})) AS locked`,
          )) as unknown as { rows?: Array<{ locked: boolean }> };
          if (!lockResult.rows?.[0]?.locked) {
            busy = true;
            return;
          }
          await this.reconcileWorkspace(ws.id);
        });
      } catch (err) {
        this.logger.error(`github reconciliation failed for workspace ${ws.id}: ${String(err)}`);
      }
      if (busy) {
        // A skipped workspace used to leave no trace at all. Say so where the settings page can show it.
        await this.recordRunFailure(
          ws.id,
          (await this.readConfig(ws.id)).repos ?? [],
          'Another sync of this workspace was already running, so this scheduled run was skipped. The next run tries again.',
          'scheduled',
          'skipped',
        );
      }
    }
  }

  /** One workspace's scheduled sync. Misconfiguration (bad token, revoked install) is recorded per repo and never stops the next workspace. */
  private async reconcileWorkspace(workspaceId: string): Promise<void> {
    try {
      const config = await this.readConfig(workspaceId);
      const membership = await resolveGithubActor(this.db, workspaceId, config);
      if (!membership) {
        this.logger.warn(`github reconciliation: no active actor for workspace ${workspaceId}`);
        await this.recordRunFailure(
          workspaceId,
          config.repos ?? [],
          'No active admin to run the sync as. Save the GitHub connection again as an admin.',
          'scheduled',
          'failed',
        );
        return;
      }
      await this.sync(membership, membership.userId, 'scheduled');
    } catch (err) {
      // sync() records its own preflight failures per repo before rethrowing; this is for the log and for isolation (#193).
      this.logger.error(`github reconciliation failed for workspace ${workspaceId}: ${String(err)}`);
    }
  }

  /** The full config, secrets included. Server-side only — never hand this to a client. */
  async readConfig(workspaceId: string): Promise<GithubConfig> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const github = (((ws?.settings ?? {}) as Record<string, unknown>).github as GithubConfig | undefined) ?? {};
    return openFields(github, SEALED_SETTING_FIELDS.github);
  }

  async saveConfig(
    workspaceId: string,
    config: {
      token?: string;
      repos?: string[];
      webhook_secret?: string;
      link_database_id?: string;
      link_databases?: Record<string, string | null>;
      state_automation?: GithubStateAutomation;
    },
    actorId?: string,
  ) {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const settings = (ws?.settings ?? {}) as Record<string, unknown>;
    const existing = (settings.github as GithubConfig) ?? {};
    const links = await this.linkConfigFor(workspaceId, existing, config);
    const nextRepos = config.repos !== undefined ? config.repos : (existing.repos ?? []);
    const github: GithubConfig = {
      token: config.token !== undefined ? config.token : existing.token,
      repos: nextRepos,
      // OAuth-owned; saveConfig never touches it (see saveInstallationId).
      installation_id: existing.installation_id,
      webhook_secret:
        config.webhook_secret !== undefined ? config.webhook_secret : existing.webhook_secret,
      // Whoever set the secret owns what the hook does with it, so the actor
      // follows the secret. Existing actor is kept when the secret isn't touched.
      webhook_actor_id:
        config.webhook_secret !== undefined && actorId ? actorId : existing.webhook_actor_id,
      link_database_id: links.link_database_id,
      link_databases: links.link_databases,
      state_automation:
        config.state_automation !== undefined ? config.state_automation : existing.state_automation,
      // #828: the tally is not an input, so a save must not wipe it — but a repo
      // that has just been selected is no longer ignored, so its entry goes.
      ignored_deliveries: withoutSelected(existing.ignored_deliveries, config.repos),
      // Ticket #1477: not an input either. Keep the record of every repo that stays tracked; a deselected repo's history goes with it, so
      // selecting it again starts from "never synced" instead of inheriting an old success.
      sync_status: pruneSyncStatus(existing.sync_status, nextRepos),
    };
    await this.db
      .update(workspaces)
      .set({ settings: { ...settings, github: sealFields(github, SEALED_SETTING_FIELDS.github) } })
      .where(eq(workspaces.id, workspaceId));
    return this.present(github);
  }

  /**
   * Ticket #1368: the link-database half of a save. Each per-repo entry must be a live database of THIS workspace (a foreign or missing
   * id is a 422 that says the same thing for both, so it cannot be used to probe other tenants). The first per-repo save migrates the
   * legacy single value into entries for the watched repos; with no watched repos there is nothing to migrate it onto, so that save is
   * refused rather than silently dropping a working connection. After that the old single field is refused too: two settings that
   * can disagree is the defect this replaces.
   */
  private async linkConfigFor(
    workspaceId: string,
    existing: GithubConfig,
    patch: { repos?: string[]; link_database_id?: string; link_databases?: Record<string, string | null> },
  ): Promise<{ link_database_id: string | undefined; link_databases: Record<string, string> | undefined }> {
    if (patch.link_databases === undefined) {
      if (patch.link_database_id !== undefined && existing.link_databases !== undefined) {
        throw new UnprocessableEntityException('This connection links per repository: set link_databases instead of link_database_id');
      }
      return {
        link_database_id: patch.link_database_id !== undefined ? patch.link_database_id : existing.link_database_id,
        link_databases: existing.link_databases,
      };
    }
    const wanted = [...new Set(Object.values(patch.link_databases).filter((v): v is string => v !== null))];
    for (const databaseId of wanted) {
      const found = await this.db.query.databases.findFirst({
        where: and(eq(databasesTable.id, databaseId), eq(databasesTable.workspaceId, workspaceId), notDeleted(databasesTable.deletedAt)),
        columns: { id: true },
      });
      if (!found) throw new UnprocessableEntityException('link_databases must name databases of this workspace');
    }
    const watched = patch.repos ?? existing.repos ?? [];
    if (existing.link_databases === undefined && existing.link_database_id && watched.length === 0) {
      throw new UnprocessableEntityException(
        'Select the repositories to watch first: the existing workspace-wide link database is carried over onto them when a repository gets its own',
      );
    }
    return withLinkDatabases({ ...existing, repos: watched }, patch.link_databases);
  }

  /**
   * #828: remember that a delivery for `repo` was skipped as not-selected, so the
   * integration settings can say so instead of looking healthy. Called from the
   * webhook skip branch, which must answer 200 regardless — so this swallows its
   * own failure (logged) and never changes the outcome.
   *
   * Bounded: one entry per distinct repo, at most MAX_IGNORED_REPOS of them; further
   * repos only bump `_overflow.count`. Repo names come from deliveries that already
   * passed HMAC authentication, so an outsider cannot mint keys. Writes go through
   * a single jsonb_set under a row lock, so concurrent deliveries cannot lose each
   * other's counts and no other part of `settings` is rewritten.
   */
  async recordIgnoredDelivery(workspaceId: string, repo: string, event: string): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const rows = await tx
          .select({ settings: workspaces.settings })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .for('update');
        const settings = (rows[0]?.settings ?? {}) as Record<string, unknown>;
        const github = settings.github as GithubConfig | undefined;
        if (!github) return;
        const now = new Date().toISOString();
        const next: IgnoredDeliveries = { ...(github.ignored_deliveries ?? {}) };
        const prior = next[repo];
        if (prior) {
          next[repo] = { ...prior, count: prior.count + 1, last_seen_at: now, last_event: event };
        } else if (Object.keys(next).filter((k) => k !== '_overflow').length < MAX_IGNORED_REPOS) {
          next[repo] = { count: 1, first_seen_at: now, last_seen_at: now, last_event: event };
        } else {
          next._overflow = { count: (next._overflow?.count ?? 0) + 1, last_seen_at: now };
        }
        await tx.execute(
          sql`UPDATE workspaces
              SET settings = jsonb_set(settings, '{github,ignored_deliveries}', ${JSON.stringify(next)}::jsonb, true)
              WHERE id = ${workspaceId}`,
        );
      });
    } catch (err) {
      this.logger.warn(`github webhook: could not record ignored delivery for ${repo}: ${String(err)}`);
    }
  }

  /**
   * Ticket #1477: apply per-repo changes to the stored sync status under a row lock, in one jsonb_set, exactly like recordIgnoredDelivery
   * (concurrent webhooks and a running sync cannot lose each other's fields, and nothing else in `settings` is rewritten). Swallows its
   * own failure: recording what happened must never change what happened.
   */
  private async patchSyncStatus(
    workspaceId: string,
    patches: Record<string, (prior: RepoSyncRecord) => RepoSyncRecord>,
  ): Promise<void> {
    try {
      await this.db.transaction(async (tx) => {
        const rows = await tx.select({ settings: workspaces.settings }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('update');
        const github = ((rows[0]?.settings ?? {}) as Record<string, unknown>).github as GithubConfig | undefined;
        if (!github) return;
        const next: SyncStatusStore = { ...(github.sync_status ?? {}) };
        for (const [repo, patch] of Object.entries(patches)) next[repo] = patch(next[repo] ?? {});
        await tx.execute(
          sql`UPDATE workspaces
              SET settings = jsonb_set(settings, '{github,sync_status}', ${JSON.stringify(next)}::jsonb, true)
              WHERE id = ${workspaceId}`,
        );
      });
    } catch (err) {
      this.logger.warn(`github sync status: could not record for workspace ${workspaceId}: ${String(err)}`);
    }
  }

  /** The newest webhook delivery for a TRACKED repo. The caller has already checked the repo is selected, so an outsider cannot mint keys. */
  async recordEvent(workspaceId: string, repo: string, event: string): Promise<void> {
    const now = new Date().toISOString();
    await this.patchSyncStatus(workspaceId, { [repo]: (prior) => ({ ...prior, last_event_at: now, last_event: event }) });
  }

  /** A run that could not start (no credentials, no actor, lock held) is a result for EVERY tracked repo, with the reason. */
  private async recordRunFailure(
    workspaceId: string,
    repos: string[],
    reason: string,
    trigger: SyncTrigger,
    outcome: 'failed' | 'skipped',
  ): Promise<void> {
    const now = new Date().toISOString();
    const clipped = clipReason(reason);
    const patches: Record<string, (prior: RepoSyncRecord) => RepoSyncRecord> = {};
    for (const repo of repos) {
      patches[repo] = (prior) => ({
        ...prior,
        last_attempt_at: now,
        last_finished_at: now,
        outcome,
        trigger,
        prs_written: 0,
        prs_created: 0,
        prs_failed: 0,
        issues_written: 0,
        issues_failed: 0,
        truncated: false,
        reason: clipped,
        issues_reason: null,
        consecutive_failures: (prior.consecutive_failures ?? 0) + 1,
      });
    }
    if (repos.length > 0) await this.patchSyncStatus(workspaceId, patches);
  }

  async getConfig(workspaceId: string) {
    return this.present(await this.readConfig(workspaceId));
  }

  /**
   * MN-249: clear the stored token/App installation/repos/webhook secret so the
   * integrations directory shows this platform as not-connected again. Watched
   * repos and state-automation mapping are reset with it — reconnecting starts
   * from a clean slate rather than silently resurrecting a stale repo list.
   */
  async disconnect(workspaceId: string) {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const settings = (ws?.settings ?? {}) as Record<string, unknown>;
    await this.db
      .update(workspaces)
      .set({ settings: { ...settings, github: {} } })
      .where(eq(workspaces.id, workspaceId));
    return this.present({});
  }

  /**
   * Persist the installation id captured on the OAuth callback (#247). Kept
   * separate from `saveConfig` so the unauthenticated callback path writes only
   * this one field and can never clobber a token/secret/repo set.
   */
  async saveInstallationId(workspaceId: string, installationId: number) {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const settings = (ws?.settings ?? {}) as Record<string, unknown>;
    const existing = (settings.github as GithubConfig) ?? {};
    const github: GithubConfig = { ...existing, installation_id: installationId };
    await this.db
      .update(workspaces)
      .set({ settings: { ...settings, github: sealFields(github, SEALED_SETTING_FIELDS.github) } })
      .where(eq(workspaces.id, workspaceId));
    return this.present(github);
  }

  /** Code & reviews settings (#43 AC 5), defaulted. No secrets — returned as-is. */
  async getReviewSettings(workspaceId: string): Promise<GithubReviewSettings> {
    const config = await this.readConfig(workspaceId);
    return {
      ...DEFAULT_REVIEW_SETTINGS,
      ...(config.reviews_settings ?? {}),
      notifications: {
        ...DEFAULT_REVIEW_SETTINGS.notifications,
        ...(config.reviews_settings?.notifications ?? {}),
      },
    };
  }

  /**
   * Shallow-merge a settings patch and persist. Kept separate from `saveConfig`
   * (same reasoning as `saveInstallationId`): a settings-only save can never
   * clobber the token/secret/repo set, and vice versa.
   */
  async saveReviewSettings(
    workspaceId: string,
    patch: GithubReviewSettingsPatch,
  ): Promise<GithubReviewSettings> {
    const ws = await this.db.query.workspaces.findFirst({ where: eq(workspaces.id, workspaceId) });
    const settings = (ws?.settings ?? {}) as Record<string, unknown>;
    const existing = (settings.github as GithubConfig) ?? {};
    const current = await this.getReviewSettings(workspaceId);
    const next: GithubReviewSettings = {
      ...current,
      ...patch,
      notifications: { ...current.notifications, ...(patch.notifications ?? {}) },
    };
    const github: GithubConfig = { ...existing, reviews_settings: next };
    await this.db
      .update(workspaces)
      .set({ settings: { ...settings, github: sealFields(github, SEALED_SETTING_FIELDS.github) } })
      .where(eq(workspaces.id, workspaceId));
    return next;
  }

  /**
   * Client-safe view (AC 6). The token and the webhook secret are write-only:
   * they are reported as presence booleans and never as values. Anything that
   * ever grows a new secret here must go through `redactSecrets` naming too —
   * the workspace `settings` blob is served by WorkspacesService, which redacts.
   */
  private present(github: GithubConfig) {
    const repos = github.repos ?? [];
    return {
      repos,
      has_token: Boolean(github.token),
      has_webhook_secret: Boolean(github.webhook_secret),
      link_database_id: github.link_database_id ?? null,
      // Ticket #1368: null = the legacy workspace-wide setting is still in force; an object = per-repo, and only its entries count.
      link_databases: github.link_databases ?? null,
      state_automation: { ...DEFAULT_STATE_AUTOMATION, ...(github.state_automation ?? {}) },
      // App connect state (#247). The installation id is not a secret; the token
      // it mints is, and never appears here. Lets the UI show
      // "Connected as installation N, M repos" without exposing anything secret.
      connected: github.installation_id !== undefined && github.installation_id !== null,
      installation_id: github.installation_id ?? null,
      // #828: deliveries we received and discarded because the repo is not selected.
      ignored_deliveries: presentIgnored(github.ignored_deliveries),
      // Ticket #1477: the one verdict for the page ("Working" only when sync.working is true) and the per-repo record behind it.
      sync: presentSync(repos, github.sync_status),
    };
  }

  async ensurePack(membership: Membership) {
    const all = await this.db.query.databases.findMany({
      where: eq(databasesTable.workspaceId, membership.workspaceId),
    });
    let issuesDb = all.find((d) => d.name === 'GitHub Issues');
    let pullsDb = all.find((d) => d.name === 'GitHub Pull Requests');
    if (issuesDb && pullsDb) {
      // A pack provisioned before #42 predates the Checks field, and one from
      // before #247 predates the backlink-comment field — grow both in place
      // rather than making the webhook a second, divergent provisioner.
      await this.ensureField(pullsDb.id, 'checks', CHECKS_FIELD);
      await this.ensureField(pullsDb.id, BACKLINK_COMMENT_API, BACKLINK_COMMENT_FIELD);
      return { issuesDb, pullsDb, created: false };
    }

    // #221: curated refs, not emoji — #251 retired emoji in favour of
    // `brand:<slug>` / `set:<name>`. EntityIcon still tolerates a legacy emoji on
    // an existing row, but a new write should never add one.
    const space = await this.spaces.create(membership.workspaceId, { name: 'GitHub', icon: 'brand:github' });
    issuesDb = (await this.databasesService.create(membership, {
      space_id: space.id,
      name: 'GitHub Issues',
      icon: 'set:bug',
    })) as typeof issuesDb;
    pullsDb = (await this.databasesService.create(membership, {
      space_id: space.id,
      name: 'GitHub Pull Requests',
      icon: 'set:git-pull-request',
    })) as typeof pullsDb;

    const issueFields: Array<Parameters<FieldsService['create']>[1]> = [
      { display_name: 'Repo', type: 'text', config: {} },
      { display_name: 'Number', type: 'number', config: {} },
      { display_name: 'State', type: 'select', config: {}, options: [{ label: 'Open', color: 'green' }, { label: 'Closed', color: 'purple' }] },
      { display_name: 'Labels', type: 'text', config: {} },
      { display_name: 'Assignee (login)', type: 'text', config: {} },
      { display_name: 'URL', type: 'url', config: {} },
    ];
    for (const f of issueFields) await this.fields.create(issuesDb!.id, f);
    const pullFields: Array<Parameters<FieldsService['create']>[1]> = [
      { display_name: 'Repo', type: 'text', config: {} },
      { display_name: 'Number', type: 'number', config: {} },
      { display_name: 'State', type: 'select', config: {}, options: [{ label: 'Open', color: 'green' }, { label: 'Merged', color: 'purple' }, { label: 'Closed', color: 'brown' }, { label: 'Draft', color: 'gray' }] },
      { display_name: 'Branch', type: 'text', config: {} },
      { display_name: 'Author (login)', type: 'text', config: {} },
      { display_name: 'URL', type: 'url', config: {} },
      CHECKS_FIELD,
      BACKLINK_COMMENT_FIELD,
    ];
    for (const f of pullFields) await this.fields.create(pullsDb!.id, f);

    await this.relationsService.create(membership, {
      database_a_id: pullsDb!.id,
      database_b_id: issuesDb!.id,
      cardinality: 'many_to_many',
      field_a_name: 'Closes Issues',
      field_b_name: 'Pull Requests',
    });
    return { issuesDb: issuesDb!, pullsDb: pullsDb!, created: true };
  }

  /** Add a field to a pack database if it isn't there yet, found by api_name. */
  private async ensureField(
    databaseId: string,
    apiName: string,
    spec: Parameters<FieldsService['create']>[1],
  ): Promise<void> {
    const existing = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    if (!existing) await this.fields.create(databaseId, spec);
  }

  /** label → option id for a select field, for writing values. */
  async optionIdsByLabel(databaseId: string, apiName: string): Promise<Map<string, string>> {
    const field = await this.db.query.fields.findFirst({
      where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, apiName)),
    });
    const options = field
      ? await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, field.id) })
      : [];
    return new Map(options.map((o) => [o.label, o.id]));
  }

  /**
   * Find-or-create a record keyed by (repo, number) — the identity GitHub gives
   * us. Public because the webhook (#42) upserts the *same* PR rows this
   * importer does: two writers, one row per PR, no duplicates either way.
   */
  async upsert(
    membership: Membership,
    databaseId: string,
    repo: string,
    number: number,
    values: Record<string, unknown>,
    actorId: string,
  ): Promise<{ id: string; created: boolean }> {
    const existing = await this.recordsService.query(databaseId, {
      filter: { and: [{ field: 'repo', op: 'eq', value: repo }, { field: 'number', op: 'eq', value: number }] },
      sorts: [],
      limit: 1,
    } as never, actorId);
    if (existing.data[0]) {
      // #481 — a GitHub webhook/sync write, never a person typing.
      await runAsImportRun(() => this.recordsService.update(
        membership.workspaceId,
        databaseId,
        existing.data[0]!.id,
        values,
        actorId,
        0,
        'automation',
      ));
      return { id: existing.data[0].id, created: false };
    }
    const created = await runAsImportRun(() => this.recordsService.create(
      membership.workspaceId,
      databaseId,
      { ...values, repo, number },
      actorId,
      0,
      'automation',
    ));
    return { id: created.id, created: true };
  }

  async sync(membership: Membership, actorId: string, trigger: SyncTrigger = 'manual') {
    const workspaceId = membership.workspaceId;
    const config = await this.readConfig(workspaceId);
    const repos = config.repos ?? [];
    if (repos.length === 0) {
      throw new UnprocessableEntityException('Select at least one repository to sync first');
    }
    // Ticket #1477: everything before the per-repo loop used to fail with nothing recorded, so a workspace with no usable credentials
    // looked the same as one that had never been asked to sync. Record the reason against every tracked repo, then fail as before.
    let issuesDb: Awaited<ReturnType<GithubService['ensurePack']>>['issuesDb'];
    let pullsDb: Awaited<ReturnType<GithubService['ensurePack']>>['pullsDb'];
    let issueStates: Map<string, string>;
    let pullStates: Map<string, string>;
    let token: string;
    try {
      // App-native: a connected installation syncs off its installation token — no
      // PAT required. PAT stays as the fallback when there's no installation (or its
      // token mint fails). Either way `token` is a GitHub bearer the fetcher can use.
      const resolved = await this.resolveToken(config);
      if (!resolved) {
        throw new UnprocessableEntityException('Connect the GitHub App or add a personal access token before syncing');
      }
      token = resolved;
      ({ issuesDb, pullsDb } = await this.ensurePack(membership));
      const stateOptions = async (databaseId: string) => {
        const stateField = await this.db.query.fields.findFirst({
          where: and(eq(fieldsTable.databaseId, databaseId), eq(fieldsTable.apiName, 'state')),
        });
        const options = stateField
          ? await this.db.query.selectOptions.findMany({ where: eq(selectOptions.fieldId, stateField.id) })
          : [];
        return new Map(options.map((o) => [o.label, o.id]));
      };
      issueStates = await stateOptions(issuesDb.id);
      pullStates = await stateOptions(pullsDb.id);
    } catch (err) {
      await this.recordRunFailure(workspaceId, repos, err instanceof Error ? err.message : String(err), trigger, 'failed');
      throw err;
    }

    const summary = {
      issues: 0,
      pulls: 0,
      linked: 0,
      repos,
      skipped: [] as { repo: string; reason: string }[],
      /** Ticket #1477: the issues call (or some of its items) failed for these repos while the pull requests were still synced. */
      issues_failed: [] as { repo: string; reason: string }[],
    };
    // number → record id per repo, for the linking pass
    const issueIds = new Map<string, string>();

    for (const repo of repos) {
      const attemptedAt = new Date().toISOString();
      const run = {
        prsWritten: 0,
        prsCreated: 0,
        prsFailed: 0,
        issuesWritten: 0,
        issuesFailed: 0,
        truncated: false,
        reason: null as string | null,
        issuesReason: null as string | null,
      };
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) {
        run.reason = `Invalid repository name "${clipReason(repo)}" — use owner/name`;
        summary.skipped.push({ repo, reason: run.reason });
      } else {
        // Ticket #1477: two legs, each in its OWN try. One try around both meant a refused issues call (an App without Issues access, or
        // issues turned off) abandoned the repo before its pull requests were even requested.
        try {
          const { items: issues, truncated } = await this.fetchAllPages<GithubIssue>(`/repos/${repo}/issues?state=all&per_page=100`, token);
          if (truncated) run.truncated = true;
          for (const issue of issues) {
            if (issue.pull_request) continue; // the issues endpoint includes PRs
            try {
              const { id } = await this.upsert(membership, issuesDb.id, repo, issue.number, {
                name: issue.title,
                state: issueStates.get(issue.state === 'open' ? 'Open' : 'Closed') ?? null,
                labels: issue.labels.map((l) => l.name).join(', ') || null,
                assignee_login: issue.assignee?.login ?? null,
                url: issue.html_url,
              }, actorId);
              issueIds.set(`${repo}#${issue.number}`, id);
              summary.issues++;
              run.issuesWritten++;
            } catch (err) {
              run.issuesFailed++;
              this.logger.warn(`github sync: issue ${repo}#${issue.number} not saved: ${String(err)}`);
            }
          }
          if (run.issuesFailed > 0) run.issuesReason = `${run.issuesFailed} issue${run.issuesFailed === 1 ? '' : 's'} could not be saved.`;
        } catch (err) {
          run.issuesReason = describeSyncFailure(err, 'issues');
        }
        if (run.issuesReason) summary.issues_failed.push({ repo, reason: run.issuesReason });

        try {
          const { items: pulls, truncated } = await this.fetchAllPages<GithubPull>(`/repos/${repo}/pulls?state=all&per_page=100`, token);
          if (truncated) run.truncated = true;
          const prRelationField = (await this.recordsService.fieldDefs(pullsDb.id)).find((d) => d.type === 'relation');
          for (const pull of pulls) {
            // Per item too: one PR that cannot be saved no longer abandons the rest of the repository.
            try {
              const state = pull.merged_at ? 'Merged' : pull.draft ? 'Draft' : pull.state === 'open' ? 'Open' : 'Closed';
              const { id, created } = await this.upsert(membership, pullsDb.id, repo, pull.number, {
                name: pull.title,
                state: pullStates.get(state) ?? null,
                branch: pull.head.ref,
                author_login: pull.user?.login ?? null,
                url: pull.html_url,
              }, actorId);
              summary.pulls++;
              run.prsWritten++;
              if (created) run.prsCreated++;

              // Auto-link (the "significantly better" part): #N in title or issue-number in branch name.
              if (!prRelationField) continue;
              const referenced = new Set<number>();
              for (const match of pull.title.matchAll(/#(\d+)/g)) referenced.add(Number(match[1]));
              for (const match of pull.head.ref.matchAll(/(?:^|[/_-])(\d{1,6})(?:[/_-]|$)/g)) referenced.add(Number(match[1]));
              const targets = [...referenced]
                .map((n) => issueIds.get(`${repo}#${n}`))
                .filter((v): v is string => Boolean(v));
              if (targets.length > 0) {
                await this.relationsService
                  .addLinks(workspaceId, pullsDb.id, id, prRelationField.id, targets, actorId)
                  .then(() => { summary.linked += targets.length; })
                  .catch(() => undefined);
              }
            } catch (err) {
              run.prsFailed++;
              this.logger.warn(`github sync: pull request ${repo}#${pull.number} not saved: ${String(err)}`);
            }
          }
          if (run.prsFailed > 0) {
            run.reason = `${run.prsFailed} pull request${run.prsFailed === 1 ? '' : 's'} could not be saved.`;
            summary.skipped.push({ repo, reason: run.reason });
          }
        } catch (err) {
          // #193: one inaccessible or misconfigured repo (403 no-access, 404, 410, or a bad name) must NOT abort the whole sync. Skip it,
          // record why (now in words, not a raw upstream message), and keep going with the rest.
          run.reason = describeSyncFailure(err, 'pulls');
          summary.skipped.push({ repo, reason: run.reason });
        }
      }

      // The PR leg is what "synced" means: a repo whose pull requests were all written is synced even if its issues call was refused.
      const prLegClean = run.reason === null;
      const outcome: RepoSyncRecord['outcome'] = !prLegClean ? (run.prsWritten > 0 ? 'partial' : 'failed') : run.issuesReason ? 'partial' : 'ok';
      const finishedAt = new Date().toISOString();
      await this.patchSyncStatus(workspaceId, {
        [repo]: (prior) => ({
          ...prior,
          last_attempt_at: attemptedAt,
          last_finished_at: finishedAt,
          last_success_at: prLegClean ? finishedAt : prior.last_success_at,
          outcome,
          trigger,
          prs_written: run.prsWritten,
          prs_created: run.prsCreated,
          prs_failed: run.prsFailed,
          issues_written: run.issuesWritten,
          issues_failed: run.issuesFailed,
          truncated: run.truncated,
          reason: run.reason,
          issues_reason: run.issuesReason,
          consecutive_failures: outcome === 'failed' ? (prior.consecutive_failures ?? 0) + 1 : 0,
        }),
      });
    }

    return summary;
  }

  /**
   * The bearer token any GitHub call authenticates with — sync's fetcher and
   * the Reviews surface (#43) both resolve through here. Prefers the connected
   * GitHub App installation (mint on demand, no PAT needed); falls back to the
   * stored PAT when there's no installation or its token can't be minted (revoked
   * install, GitHub down). null → neither is available and the caller can't run.
   */
  async resolveToken(config: GithubConfig): Promise<string | null> {
    if (
      config.installation_id !== undefined &&
      config.installation_id !== null &&
      this.githubApp.isConfigured()
    ) {
      try {
        return await this.githubApp.installationToken(config.installation_id);
      } catch {
        // Fall through to the PAT — the App may be mid-revocation.
      }
    }
    return config.token ?? null;
  }
}
