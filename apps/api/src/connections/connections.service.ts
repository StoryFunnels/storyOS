import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm';
import type { ProviderDescriptorSummary } from '@storyos/schemas';
import { DB } from '../db/db.module';
import type { Db } from '../db/client';
import { automationJobs, automations, connections, databases, oauthStateUses, sources } from '../db/schema';
import { recordConnectionKeyReplaced } from '../activity/structural-events';
import { env } from '../config/env';
import { open, seal } from '../common/secretbox';
import { NotificationsService } from '../notifications/notifications.service';
import { DeploymentService } from '../deployment/deployment.service';
import { availabilityFor, httpBaseUrlProblem, PROVIDER_REGISTRY } from './providers';
import type { ConnectionFetcher, ProviderDescriptor } from './providers';

type ConnectionRow = typeof connections.$inferSelect;

/** The CSRF-signed state carried through the OAuth round-trip (mirrors
 * GithubAppService.signState/verifyState in integrations/github-app.service.ts). */
export interface OAuthState {
  ws: string;
  provider: string;
  /** The admin who started the connect — becomes the connection's createdBy,
   * and later the refresh-failure notification recipient. */
  uid: string;
  n: string;
  t: number;
}

export const STATE_MAX_AGE_MS = 10 * 60 * 1000;
/** Refresh an OAuth2 connection's token once it's within this long of expiry. */
const REFRESH_WINDOW_MS = 15 * 60 * 1000;
const REFRESH_TICK_MS = 5 * 60 * 1000;

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

interface OAuthTokenResponse {
  access_token?: string;
  refresh_token?: string;
  token_type?: string;
  scope?: string;
  expires_in?: number;
}

/**
 * MN-252 — the workspace credential registry. Owns the `connections` table,
 * the provider registry, the OAuth2 authorize/callback plumbing, and the
 * background token-refresh loop. Exported so later tickets (send_email,
 * post_social, the Apify source, http_request…) can inject it exactly like
 * automations.module.ts imports IntegrationsModule today.
 */
@Injectable()
export class ConnectionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ConnectionsService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  /** Swappable in tests — forwarded into every provider healthCheck/OAuth call. */
  fetcher: ConnectionFetcher = (url, init) =>
    fetch(url, { method: init.method ?? 'GET', headers: init.headers, body: init.body }) as unknown as ReturnType<ConnectionFetcher>;

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly notifications: NotificationsService,
    private readonly deployment: DeploymentService,
  ) {}

  onModuleInit() {
    if (env().NODE_ENV !== 'test') {
      this.timer = setInterval(() => void this.refreshDueTokens(), REFRESH_TICK_MS);
      // #1035 — one-time-in-effect: connections made before `base_url` existed get it from where their rules already send them.
      void this.backfillHttpBaseUrls().catch((e: unknown) => this.logger.warn(`http base_url backfill failed: ${String(e)}`));
    }
  }

  /**
   * #1035 — the credential of an HTTP connection is only sent to its `base_url`, and every connection made before that existed has
   * none. The URL a rule sends to is already the admin's de-facto statement of where the credential goes, so it is taken from there,
   * but ONLY when it is unambiguous: every http_request action that uses the connection has a literal host and they all share ONE
   * origin. The base URL is that ORIGIN (not a path), because a rule's path says nothing about what else the API exposes.
   * Anything else (no rule uses it, rules point at several origins, a templated host) is LEFT without one, flagged `needs_base_url`,
   * and its runs fail loudly until an admin sets one. Idempotent: only connections without a base URL are touched.
   */
  async backfillHttpBaseUrls(): Promise<{ set: number; ambiguous: number; unused: number }> {
    const rows = await this.db.query.connections.findMany({ where: eq(connections.provider, 'http') });
    const result = { set: 0, ambiguous: 0, unused: 0 };
    for (const row of rows) {
      if (this.httpBaseUrl(row)) continue;
      const rules = await this.db
        .select({ actions: automations.actions })
        .from(automations)
        .innerJoin(databases, eq(databases.id, automations.databaseId))
        .where(eq(databases.workspaceId, row.workspaceId));
      const origins = new Set<string>();
      let templatedHost = false;
      let used = false;
      for (const rule of rules) {
        for (const action of (Array.isArray(rule.actions) ? rule.actions : []) as Array<{ type?: string; url?: string; connection_id?: string }>) {
          if (action?.type !== 'http_request' || action.connection_id !== row.id || typeof action.url !== 'string') continue;
          used = true;
          const authority = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(action.url)?.[1] ?? '';
          if (authority.includes('{') || authority.includes('}')) { templatedHost = true; continue; }
          try {
            const u = new URL(action.url);
            if (httpBaseUrlProblem(u.origin) === null) origins.add(u.origin);
            else templatedHost = true;
          } catch {
            templatedHost = true;
          }
        }
      }
      if (!used) { result.unused++; continue; }
      if (templatedHost || origins.size !== 1) { result.ambiguous++; continue; }
      const auth = JSON.parse(open(row.authSealed)) as Record<string, unknown>;
      await this.db.update(connections).set({ authSealed: seal(JSON.stringify({ ...auth, base_url: [...origins][0] })) }).where(eq(connections.id, row.id));
      result.set++;
    }
    if (result.set || result.ambiguous || result.unused) {
      this.logger.log(`http connection base_url backfill: ${result.set} set from their rules, ${result.ambiguous} ambiguous, ${result.unused} unused (these need an admin to set one)`);
    }
    return result;
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  // ── provider catalog ─────────────────────────────────────────────────────

  /**
   * The provider catalog (GET .../connections/providers). #345/#346: each entry
   * now carries its `tier` and a server-authoritative `availability` verdict for
   * THIS deployment (resolved from tier + hosted-vs-self-managed + the operator's
   * OAuth env) plus the optional `availability_note`, so #347's gallery renders
   * connect / configure / upsell without re-deriving anything client-side.
   */
  listProviders(): { data: ProviderDescriptorSummary[] } {
    const isHosted = this.deployment.isHosted;
    const data = [...PROVIDER_REGISTRY.values()].map((p) => ({
      id: p.id,
      label: p.label,
      auth_kind: p.authKind,
      tier: p.tier,
      availability: availabilityFor(p, { isHosted }),
      ...(p.availabilityNote ? { availability_note: p.availabilityNote } : {}),
      ...(p.oauth
        ? {
            oauth: {
              scopes: p.oauth.scopes,
              configured: Boolean(process.env[p.oauth.clientIdEnv]?.trim() && process.env[p.oauth.clientSecretEnv]?.trim()),
            },
          }
        : {}),
    }));
    return { data };
  }

  // ── CRUD ─────────────────────────────────────────────────────────────────

  async list(workspaceId: string) {
    const rows = await this.db.query.connections.findMany({
      where: eq(connections.workspaceId, workspaceId),
      orderBy: [desc(connections.createdAt)],
    });
    const errorCounts = rows.length
      ? await this.recentErrorCounts(rows.map((r) => r.id))
      : new Map<string, number>();
    return { data: rows.map((r) => this.present(r, errorCounts.get(r.id) ?? 0)) };
  }

  /**
   * MN-264 — last-24h failed-job count per connection, for the Connections
   * health strip. Reads automation_jobs (MN-253's durable queue) rather than
   * a new counter: `updatedAt` is bumped by `$onUpdate` on every status write,
   * so a job's `status = 'failed'` row's `updatedAt` IS its failure time.
   */
  private async recentErrorCounts(connectionIds: string[]): Promise<Map<string, number>> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const rows = await this.db
      .select({ connectionId: automationJobs.connectionId, count: sql<number>`count(*)::int` })
      .from(automationJobs)
      .where(
        and(
          inArray(automationJobs.connectionId, connectionIds),
          eq(automationJobs.status, 'failed'),
          gte(automationJobs.updatedAt, since),
        ),
      )
      .groupBy(automationJobs.connectionId);
    return new Map(rows.filter((r) => r.connectionId).map((r) => [r.connectionId as string, r.count]));
  }

  /** #1035 — the non-secret `base_url` of an HTTP connection, read out of its sealed auth server-side; the credential itself is never returned. */
  private httpBaseUrl(row: ConnectionRow): string | null {
    if (row.provider !== 'http') return null;
    try {
      const auth = JSON.parse(open(row.authSealed)) as { base_url?: unknown };
      return typeof auth.base_url === 'string' && auth.base_url ? auth.base_url : null;
    } catch {
      return null;
    }
  }

  /** #1035 — set the one URL prefix an HTTP connection's credential may be sent to. Admin only (the controller). */
  async setBaseUrl(workspaceId: string, id: string, baseUrl: string) {
    const row = await this.requireRow(workspaceId, id);
    if (row.provider !== 'http') throw new UnprocessableEntityException('Only an HTTP connection has a base URL');
    const problem = httpBaseUrlProblem(baseUrl);
    if (problem) throw new UnprocessableEntityException(problem);
    const auth = JSON.parse(open(row.authSealed)) as Record<string, unknown>;
    const [updated] = await this.db
      .update(connections)
      .set({ authSealed: seal(JSON.stringify({ ...auth, base_url: baseUrl })) })
      .where(and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)))
      .returning();
    return this.present(updated!);
  }

  /** Client-safe view — NEVER includes authSealed (MN-252 AC). */
  private present(row: ConnectionRow, errorCount24h = 0) {
    const baseUrl = this.httpBaseUrl(row);
    return {
      ...(row.provider === 'http' ? { base_url: baseUrl, needs_base_url: baseUrl === null } : {}),
      id: row.id,
      provider: row.provider,
      name: row.name,
      status: row.status,
      scopes: (row.scopes ?? []) as string[],
      last_ok_at: row.lastOkAt ? row.lastOkAt.toISOString() : null,
      created_at: row.createdAt.toISOString(),
      // MN-264: circuit-breaker + recent-error visibility for the Connections
      // health strip. breakerOpenUntil was pre-provisioned by MN-253 but never
      // surfaced to a client until now.
      error_count_24h: errorCount24h,
      breaker_open_until: row.breakerOpenUntil ? row.breakerOpenUntil.toISOString() : null,
    };
  }

  async create(
    workspaceId: string,
    input: { provider: string; name: string; auth: Record<string, unknown> },
    userId: string,
  ) {
    const descriptor = this.requireProvider(input.provider);
    if (descriptor.authKind === 'oauth2') {
      throw new BadRequestException(
        `${descriptor.label} connects via OAuth — use the connect button, not a direct create.`,
      );
    }
    // Runs BEFORE insert (MN-252 AC): a connection that never worked is never stored.
    await descriptor.healthCheck(input.auth, this.fetcher);
    // MN-256: resolveScopes may itself throw (e.g. a from_address whose
    // domain isn't Resend-verified) — same "never store a bad credential"
    // rule healthCheck enforces, just for a fact healthCheck alone can't see.
    const scopes = descriptor.resolveScopes ? await descriptor.resolveScopes(input.auth, this.fetcher) : [];
    const sealed = seal(JSON.stringify(input.auth));
    const [row] = await this.db
      .insert(connections)
      .values({
        workspaceId,
        provider: descriptor.id,
        name: input.name,
        authSealed: sealed,
        scopes,
        status: 'active',
        lastOkAt: new Date(),
        createdBy: userId,
      })
      .returning();
    return this.present(row!);
  }

  /**
   * MN-264 — manual circuit-breaker reset: clears `breakerOpenUntil` (and the
   * error streak that opened it) so JobRunnerService's claim loop stops
   * short-circuiting this connection's jobs before the 30-minute cool-down
   * elapses on its own. Does not touch history — queued/failed jobs are
   * untouched; the next claim just isn't gated on the breaker anymore.
   */
  async resume(workspaceId: string, id: string) {
    await this.requireRow(workspaceId, id);
    const [row] = await this.db
      .update(connections)
      .set({ breakerOpenUntil: null, errorStreak: 0 })
      .where(and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)))
      .returning();
    return this.present(row!);
  }

  /**
   * Ticket #1472 — Replace key: swap the credential on an EXISTING connection, keeping its id, so every source and rule that uses it
   * carries on (disconnect + connect makes a new id and orphans them all). Admin only (the controller).
   *
   *  1. only the provider's `keyFields` are taken from the request and merged over the stored auth, so nothing else the connection
   *     holds can be changed through here (an HTTP connection's `base_url` is the one that matters: it decides where the credential
   *     may be sent). A field it does not list is refused BY NAME, never echoing a value.
   *  2. the merged credential is checked exactly as connect checks it (`healthCheck`, then `resolveScopes`): a key that never worked
   *     is never stored.
   *  3. a provider with an account to compare (`compareIdentity`) must find the SAME one, or the key is refused and NOTHING changes.
   *  4. sealed with the same `seal` as connect; the connection goes back to `active` with its error streak and circuit breaker reset.
   *  5. every source on this connection that is in the `error` status goes back to `active`. The engine sets `error` in exactly two
   *     places, both caused by the credential (a Stripe 401/403 and a missing connection), so none is errored "for another reason";
   *     `paused` sources stay paused (a person chose that). Their cursors are kept, so the next run carries on where it stopped.
   *  6. one `connection.key_replaced` audit event, with no key in it.
   *
   * The key is never returned, logged or put in an error: the response is the ordinary client-safe connection plus two counters.
   */
  async replaceKey(workspaceId: string, id: string, input: { auth: Record<string, unknown> }) {
    const row = await this.requireRow(workspaceId, id);
    const descriptor = this.requireProvider(row.provider);
    if (!descriptor.keyFields?.length) {
      throw new UnprocessableEntityException(
        descriptor.authKind === 'oauth2'
          ? `${descriptor.label} connects through a sign-in, not a pasted key. Reconnect it from Settings → Integrations instead.`
          : `${descriptor.label} connections have no single key to replace. Disconnect it and connect it again.`,
      );
    }
    const allowed = new Set<string>(descriptor.keyFields);
    const offered = Object.keys(input.auth ?? {});
    const unknown = offered.filter((k) => !allowed.has(k));
    if (unknown.length || offered.length === 0) {
      throw new UnprocessableEntityException(
        offered.length === 0
          ? `Send the new key as auth: { ${descriptor.keyFields.map((f) => `"${f}"`).join(', ')} }`
          : `Only ${descriptor.keyFields.join(', ')} can be replaced on a ${descriptor.label} connection (not: ${unknown.join(', ')})`,
      );
    }
    const current = JSON.parse(open(row.authSealed)) as Record<string, unknown>;
    // An http connection's credential fields are alternatives (bearer vs basic vs headers): a replacement is the WHOLE credential.
    const next: Record<string, unknown> =
      row.provider === 'http'
        ? { base_url: current['base_url'], ...input.auth }
        : { ...current, ...input.auth };
    await descriptor.healthCheck(next, this.fetcher);
    const scopes = descriptor.resolveScopes ? await descriptor.resolveScopes(next, this.fetcher) : ((row.scopes ?? []) as string[]);
    const verdict = descriptor.compareIdentity?.((row.scopes ?? []) as string[], scopes) ?? { ok: true as const, checked: false };
    if (!verdict.ok) throw new UnprocessableEntityException(verdict.message);

    const reactivated = await this.db.transaction(async (tx) => {
      const [updated] = await tx
        .update(connections)
        .set({ authSealed: seal(JSON.stringify(next)), scopes, status: 'active', lastOkAt: new Date(), errorStreak: 0, breakerOpenUntil: null })
        .where(and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)))
        .returning();
      const back = await tx
        .update(sources)
        .set({ status: 'active' })
        .where(and(eq(sources.connectionId, id), eq(sources.workspaceId, workspaceId), eq(sources.status, 'error')))
        .returning({ id: sources.id });
      await recordConnectionKeyReplaced(tx, {
        workspaceId,
        id,
        name: row.name,
        provider: row.provider,
        sourcesReactivated: back.length,
        identityChecked: verdict.checked,
      });
      return { connection: updated!, count: back.length };
    });
    return { ...this.present(reactivated.connection), sources_reactivated: reactivated.count, identity_checked: verdict.checked };
  }

  /**
   * Ticket #1475 — a connection made before its provider recorded who it belongs to (`descriptor.needsIdentity`) learns it the first
   * time a source run succeeds: the provider's own `resolveScopes` is run once more on the STORED credential and, if it can now name
   * the account, the scopes are replaced. Never throws and never changes status: a key that still cannot say simply stays as it is
   * (Replace key keeps refusing and says why). One DB read per run for the one provider that asks; nothing for any other.
   */
  async adoptIdentity(workspaceId: string, id: string): Promise<boolean> {
    const row = await this.db.query.connections.findFirst({ where: and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)) });
    if (!row) return false;
    const descriptor = PROVIDER_REGISTRY.get(row.provider);
    const have = (row.scopes ?? []) as string[];
    if (!descriptor?.needsIdentity?.(have) || !descriptor.resolveScopes) return false;
    try {
      const scopes = await descriptor.resolveScopes(JSON.parse(open(row.authSealed)), this.fetcher);
      if (descriptor.needsIdentity(scopes)) return false;
      // The same key, so the same account: only a mode that differs from what was recorded would be odd, and then nothing is changed.
      const mode = (s: string[]) => s.find((x) => x.startsWith('mode:'));
      if (mode(have) && mode(have) !== mode(scopes)) return false;
      await this.db.update(connections).set({ scopes }).where(and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)));
      return true;
    } catch {
      return false;
    }
  }

  /** Hard-delete (MN-252 AC) — no soft-delete/tombstone for credentials. */
  async remove(workspaceId: string, id: string) {
    const deleted = await this.db
      .delete(connections)
      .where(and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)))
      .returning({ id: connections.id });
    if (deleted.length === 0) throw new NotFoundException('Connection not found');
    return { deleted: true };
  }

  async test(workspaceId: string, id: string) {
    const row = await this.requireRow(workspaceId, id);
    const descriptor = this.requireProvider(row.provider);
    const auth: unknown = JSON.parse(open(row.authSealed));
    try {
      await descriptor.healthCheck(auth, this.fetcher);
      // MN-256: re-resolve scopes on every re-test too, so a Resend domain
      // that's since been verified (or a from_address added after the fact
      // by recreating the connection) is picked up without a separate path.
      const scopes = descriptor.resolveScopes ? await descriptor.resolveScopes(auth, this.fetcher) : row.scopes;
      await this.db
        .update(connections)
        .set({ status: 'active', lastOkAt: new Date(), errorStreak: 0, scopes })
        .where(eq(connections.id, id));
      return { ok: true };
    } catch (error) {
      await this.db
        .update(connections)
        .set({ status: 'error', errorStreak: sql`${connections.errorStreak} + 1` })
        .where(eq(connections.id, id));
      throw error instanceof UnprocessableEntityException
        ? error
        : new UnprocessableEntityException(`${descriptor.label} check failed: ${String(error)}`);
    }
  }

  /**
   * MN-253 — the `connectionAuth` helper handed to every JobRunnerService
   * executor. Throws NotFoundException if the connection is gone or belongs
   * to a different workspace; executors re-validate at run time since a
   * connection can be deleted after a rule was saved (validate() only checks
   * at save time).
   */
  async getDecryptedAuth(workspaceId: string, connectionId: string): Promise<{ provider: string; auth: unknown }> {
    const row = await this.requireRow(workspaceId, connectionId);
    return { provider: row.provider, auth: JSON.parse(open(row.authSealed)) };
  }

  private async requireRow(workspaceId: string, id: string): Promise<ConnectionRow> {
    const row = await this.db.query.connections.findFirst({
      where: and(eq(connections.id, id), eq(connections.workspaceId, workspaceId)),
    });
    if (!row) throw new NotFoundException('Connection not found');
    return row;
  }

  /** 404, not 400 — an unrecognized provider id is "no such resource in the
   * registry", the same shape as requireRow/requireOAuthProvider/requireEnv
   * below, not a malformed request. */
  private requireProvider(id: string): ProviderDescriptor {
    const descriptor = PROVIDER_REGISTRY.get(id);
    if (!descriptor) throw new NotFoundException(`Unknown provider "${id}"`);
    return descriptor;
  }

  private requireOAuthProvider(id: string): ProviderDescriptor {
    const descriptor = this.requireProvider(id);
    if (descriptor.authKind !== 'oauth2' || !descriptor.oauth) {
      throw new NotFoundException(`"${id}" does not support OAuth connect`);
    }
    return descriptor;
  }

  private requireEnv(name: string): string {
    const value = process.env[name]?.trim();
    if (!value) throw new NotFoundException(`${name} is not configured on this server`);
    return value;
  }

  // ── OAuth2 ───────────────────────────────────────────────────────────────

  callbackUrl(): string {
    return `${env().API_URL}/api/v1/connections/oauth/callback`;
  }

  /** 302 target for "Connect" on an oauth2 provider. Throws 404 if the
   * provider is unknown, isn't oauth2, or the server has no client id/secret. */
  authorizeUrl(workspaceId: string, provider: string, userId: string): string {
    return this.startOAuth(workspaceId, provider, userId).url;
  }

  /**
   * #1048 — the authorize URL AND the nonce inside its state. The start route puts the nonce in a short-lived cookie on the
   * browser that pressed Connect; the callback accepts the state only from that browser (`consumeOAuthState`), so an authorize
   * link opened anywhere else cannot finish a connect into the workspace that made it.
   */
  startOAuth(workspaceId: string, provider: string, userId: string): { url: string; nonce: string } {
    const descriptor = this.requireOAuthProvider(provider);
    const clientId = this.requireEnv(descriptor.oauth!.clientIdEnv);
    this.requireEnv(descriptor.oauth!.clientSecretEnv); // fail fast if only half-configured
    const nonce = randomBytes(18).toString('base64url');
    const state = this.signState({ ws: workspaceId, provider, uid: userId, n: nonce, t: Date.now() });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: this.callbackUrl(),
      response_type: 'code',
      scope: descriptor.oauth!.scopes.join(descriptor.oauth!.scopeSeparator ?? ' '),
      state,
      ...(descriptor.oauth!.extraAuthParams ?? {}),
    });
    return { url: `${descriptor.oauth!.authUrl}?${params.toString()}`, nonce };
  }

  /**
   * #1048 — the two checks a verified state still has to pass at the callback:
   *  1. it comes back to the browser that started it: `cookieNonce` (the start route's cookie) equals the state's nonce;
   *  2. it is used ONCE: its nonce is recorded, and a second callback with it fails the insert.
   * False on either. Recorded only after the cookie matched, so a stranger replaying a link cannot burn the real one.
   */
  async consumeOAuthState(state: OAuthState, cookieNonce: string | undefined): Promise<boolean> {
    if (!cookieNonce || !state.n) return false;
    const a = Buffer.from(cookieNonce, 'utf8');
    const b = Buffer.from(state.n, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return false;
    await this.db.delete(oauthStateUses).where(lt(oauthStateUses.usedAt, new Date(Date.now() - 2 * STATE_MAX_AGE_MS)));
    const inserted = await this.db.insert(oauthStateUses).values({ nonce: state.n }).onConflictDoNothing().returning({ nonce: oauthStateUses.nonce });
    return inserted.length === 1;
  }

  /** A tamper-proof, time-boxed `state` (HMAC-SHA256, BETTER_AUTH_SECRET) —
   * the callback is unauthenticated, so this is what proves the workspace,
   * provider and initiating admin, not any request-supplied value (CSRF). */
  private signState(payload: OAuthState): string {
    const data = base64url(JSON.stringify(payload));
    return `${data}.${this.stateHmac(data)}`;
  }

  /** Verify a returned `state`. Constant-time compare; rejects tamper and expiry. */
  verifyOAuthState(state: string | undefined): OAuthState | null {
    if (!state) return null;
    const dot = state.lastIndexOf('.');
    if (dot <= 0) return null;
    const data = state.slice(0, dot);
    const sig = state.slice(dot + 1);
    const expected = this.stateHmac(data);
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8')) as OAuthState;
      if (!payload.ws || !payload.provider || !payload.uid || typeof payload.t !== 'number') return null;
      if (Date.now() - payload.t > STATE_MAX_AGE_MS) return null;
      return payload;
    } catch {
      return null;
    }
  }

  private stateHmac(data: string): string {
    return createHmac('sha256', env().BETTER_AUTH_SECRET).update(data).digest('hex');
  }

  /** The callback's actual work: exchange `code`, seal the tokens, insert the row. */
  async completeOAuth(verified: OAuthState, code: string) {
    const descriptor = this.requireOAuthProvider(verified.provider);
    const clientId = this.requireEnv(descriptor.oauth!.clientIdEnv);
    const clientSecret = this.requireEnv(descriptor.oauth!.clientSecretEnv);
    const res = await this.fetcher(descriptor.oauth!.tokenUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: this.callbackUrl(),
      }).toString(),
    });
    if (res.status < 200 || res.status >= 300) {
      throw new UnprocessableEntityException(`${descriptor.label} token exchange failed (HTTP ${res.status})`);
    }
    const body = (await res.json()) as OAuthTokenResponse;
    if (!body.access_token) {
      throw new UnprocessableEntityException(`${descriptor.label} token exchange returned no access token`);
    }
    const now = Date.now();
    let auth: unknown = {
      access_token: body.access_token,
      refresh_token: body.refresh_token,
      token_type: body.token_type,
      scope: body.scope,
      obtained_at: now,
      expires_at: body.expires_in ? now + body.expires_in * 1000 : undefined,
    };
    let scopes: string[] = descriptor.oauth!.scopes;
    if (descriptor.finishOAuth) {
      // Ticket #51 — a provider with more than one round-trip (Meta) builds its own sealed blob and its own non-secret scopes.
      const finished = await descriptor.finishOAuth(
        { access_token: body.access_token, refresh_token: body.refresh_token, token_type: body.token_type, scope: body.scope, expires_in: body.expires_in },
        { clientId, clientSecret },
        this.fetcher,
      );
      auth = finished.auth;
      scopes = finished.scopes;
    }
    const sealed = seal(JSON.stringify(auth));
    const [row] = await this.db
      .insert(connections)
      .values({
        workspaceId: verified.ws,
        provider: descriptor.id,
        name: descriptor.label,
        authSealed: sealed,
        scopes,
        status: 'active',
        lastOkAt: new Date(),
        createdBy: verified.uid,
      })
      .returning();
    return this.present(row!);
  }

  // ── refresh loop (Step 4) ────────────────────────────────────────────────

  /** Public for tests — normally driven by the 5-minute onModuleInit timer. */
  async refreshDueTokens(): Promise<void> {
    const rows = await this.db.query.connections.findMany({ where: eq(connections.status, 'active') });
    for (const row of rows) {
      const descriptor = PROVIDER_REGISTRY.get(row.provider);
      if (!descriptor || descriptor.authKind !== 'oauth2' || !descriptor.oauth) continue;
      await this.refreshOne(row, descriptor);
    }
  }

  private async refreshOne(row: ConnectionRow, descriptor: ProviderDescriptor): Promise<void> {
    let auth: { refresh_token?: string; expires_at?: number };
    try {
      auth = JSON.parse(open(row.authSealed)) as { refresh_token?: string; expires_at?: number };
    } catch (error) {
      this.logger.warn(`connection ${row.id}: could not decrypt auth for refresh check: ${String(error)}`);
      return;
    }
    if (!auth.expires_at || auth.expires_at - Date.now() > REFRESH_WINDOW_MS) return; // not due yet
    if (!auth.refresh_token) {
      await this.flagExpired(row);
      return;
    }
    try {
      const clientId = this.requireEnv(descriptor.oauth!.clientIdEnv);
      const clientSecret = this.requireEnv(descriptor.oauth!.clientSecretEnv);
      const res = await this.fetcher(descriptor.oauth!.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: auth.refresh_token,
          client_id: clientId,
          client_secret: clientSecret,
        }).toString(),
      });
      if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as OAuthTokenResponse;
      if (!body.access_token) throw new Error('refresh response missing access_token');
      const now = Date.now();
      const refreshed = {
        ...auth,
        access_token: body.access_token,
        refresh_token: body.refresh_token ?? auth.refresh_token,
        obtained_at: now,
        expires_at: body.expires_in ? now + body.expires_in * 1000 : undefined,
      };
      await this.db
        .update(connections)
        .set({ authSealed: seal(JSON.stringify(refreshed)), status: 'active', lastOkAt: new Date(), errorStreak: 0 })
        .where(eq(connections.id, row.id));
    } catch (error) {
      this.logger.warn(`connection ${row.id} (${row.provider}) refresh failed: ${String(error)}`);
      await this.flagExpired(row);
    }
  }

  // ── quota (#239) ─────────────────────────────────────────────────────────

  /**
   * #239 — daily API-quota guard shared by every source polling through one
   * connection (a workspace can point several sources at the same YouTube
   * connection). Returns false — and leaves `quotaState` untouched — when
   * consuming `units` would exceed `dailyBudget` for today; otherwise
   * consumes them and returns true. Scoped separately from the MN-253
   * `connectionRateState` token bucket on the same row: that one paces
   * outbound action calls with backoff; this one is a same-day usage ceiling
   * for scheduled polling, reset by day rollover rather than by refill rate.
   */
  async checkAndConsumeQuota(connectionId: string, units: number, dailyBudget: number): Promise<boolean> {
    const row = await this.db.query.connections.findFirst({ where: eq(connections.id, connectionId) });
    if (!row) return false;
    const today = new Date().toISOString().slice(0, 10);
    const state = (row.quotaState ?? {}) as { date?: string; used?: number };
    const usedToday = state.date === today ? (state.used ?? 0) : 0;
    if (usedToday + units > dailyBudget) return false;
    await this.db
      .update(connections)
      .set({ quotaState: { date: today, used: usedToday + units } })
      .where(eq(connections.id, connectionId));
    return true;
  }

  /**
   * Ticket #51 — a provider told us mid-publish that the credential is no longer valid (Meta error 190: the page was
   * de-authorized, the password changed, the token was invalidated). Flips the connection to `expired` and tells whoever
   * connected it, the same as a failed refresh does. Idempotent and never throws: it is called from inside a failing job.
   */
  async flagReconnectRequired(workspaceId: string, connectionId: string): Promise<void> {
    const row = await this.db.query.connections.findFirst({
      where: and(eq(connections.id, connectionId), eq(connections.workspaceId, workspaceId)),
    });
    if (!row || row.status === 'expired') return;
    await this.flagExpired(row).catch((error) => this.logger.warn(`connection ${connectionId}: could not flag reconnect: ${String(error)}`));
  }

  private async flagExpired(row: ConnectionRow): Promise<void> {
    await this.db
      .update(connections)
      .set({ status: 'expired', errorStreak: sql`${connections.errorStreak} + 1` })
      .where(eq(connections.id, row.id));
    if (!row.createdBy) return;
    // Best-effort, like every other notify() producer — a notification failure
    // must never fail the refresh sweep.
    await this.notifications
      .notify({
        workspaceId: row.workspaceId,
        actorId: row.createdBy,
        type: 'connection_error',
        recipients: [row.createdBy],
        snippet: `${row.provider} connection "${row.name}" needs reconnecting`,
        allowSelf: true,
      })
      .catch(() => undefined);
  }
}
