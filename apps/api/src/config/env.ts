import { hkdfSync, randomBytes } from 'node:crypto';
import { z } from 'zod';

/**
 * The value BETTER_AUTH_SECRET used to default to in this file. It is public in
 * this repo's history, so any production instance signing sessions with it can
 * have *any* user's session cookie forged — full account takeover, no exploit
 * skill required. Production must refuse to boot with it. (MN-231 / MN-232)
 */
export const LEGACY_DEFAULT_AUTH_SECRET =
  'storyos-dev-secret-change-in-production';

/**
 * Resolve BETTER_AUTH_SECRET, or refuse to boot. In production the secret must
 * be explicitly set to a value that is neither the well-known legacy default nor
 * obviously too short to be a generated key. Outside production an unset secret
 * becomes a random per-boot value — never a shared constant baked into source,
 * because a committed default is exactly the vulnerability above.
 */
export function resolveAuthSecret(
  nodeEnv: 'development' | 'test' | 'production',
  provided: string | undefined,
): string {
  const value = provided?.trim();
  if (nodeEnv === 'production') {
    const weak =
      !value || value === LEGACY_DEFAULT_AUTH_SECRET || value.length < 16;
    if (weak) {
      throw new Error(
        [
          'FATAL: refusing to boot in production with an unsafe BETTER_AUTH_SECRET.',
          value
            ? 'The value is the well-known default or too short to be a real key.'
            : 'BETTER_AUTH_SECRET is not set.',
          'Sessions are signed with this key: a public or guessable value lets anyone',
          'forge a login for any user. Set a strong, unique secret before starting:',
          '',
          '    BETTER_AUTH_SECRET=$(openssl rand -hex 32)',
          '',
        ].join('\n'),
      );
    }
    return value;
  }
  // development / test: no sessions worth preserving across restarts, so an
  // ephemeral per-boot secret is safe and keeps a shared constant out of source.
  return value && value.length > 0 ? value : randomBytes(32).toString('hex');
}

/**
 * Ticket #1045: the bundled MinIO used to ship `storyos` / `storyos-minio` as its
 * root credentials, so an operator who enabled the profile without overriding them
 * ran an object store with a published, guessable login. With STORAGE_DRIVER=s3 the
 * API now refuses to boot unless S3_ACCESS_KEY and S3_SECRET_KEY are set to values
 * that are not those old defaults. The local-disk driver reads neither variable.
 */
export const LEGACY_S3_ACCESS_KEY = 'storyos';
export const LEGACY_S3_SECRET_KEY = 'storyos-minio';

export function assertS3Credentials(
  driver: 'local' | 's3',
  accessKey: string | undefined,
  secretKey: string | undefined,
): void {
  if (driver !== 's3') return;
  const missing = [
    ...(accessKey?.trim() ? [] : ['S3_ACCESS_KEY']),
    ...(secretKey?.trim() ? [] : ['S3_SECRET_KEY']),
  ];
  const legacy =
    accessKey?.trim() === LEGACY_S3_ACCESS_KEY || secretKey?.trim() === LEGACY_S3_SECRET_KEY;
  if (missing.length === 0 && !legacy) return;
  throw new Error(
    [
      'FATAL: refusing to boot with STORAGE_DRIVER=s3 and unsafe object-store credentials.',
      missing.length
        ? `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} not set.`
        : 'S3_ACCESS_KEY / S3_SECRET_KEY still hold the old built-in defaults (storyos / storyos-minio), which are public.',
      'Set S3_ACCESS_KEY and S3_SECRET_KEY in .env to your own values (for the bundled MinIO,',
      'e.g. S3_SECRET_KEY=$(openssl rand -hex 24)), or use STORAGE_DRIVER=local.',
    ].join('\n'),
  );
}

const HEX_64_RE = /^[0-9a-f]{64}$/i;

/**
 * Resolve CONNECTIONS_MASTER_KEY (MN-252), or refuse to boot. This key seals
 * every row in `connections` (secretbox.ts) — an OAuth token, an Apify key, a
 * Resend key — so a weak or shared key is exactly as bad as a weak
 * BETTER_AUTH_SECRET, just for credentials instead of sessions.
 *
 * In production it must be an explicit 64-char hex string (32 bytes for
 * AES-256), the same shape `openssl rand -hex 32` produces. Outside
 * production, an unset key is derived deterministically via HKDF from
 * BETTER_AUTH_SECRET, so a local setup needs no new env var — but note this
 * means a dev/test key changes whenever BETTER_AUTH_SECRET does (including
 * BETTER_AUTH_SECRET's own per-boot randomness when it is unset), so rows
 * sealed in one boot won't decrypt after a restart unless BETTER_AUTH_SECRET
 * is itself pinned in `.env`. That mirrors the existing session-secret
 * trade-off exactly, and self-host operators already set BETTER_AUTH_SECRET.
 */
export function resolveConnectionsMasterKey(
  nodeEnv: 'development' | 'test' | 'production',
  provided: string | undefined,
  authSecret: string,
): string {
  const value = provided?.trim();
  if (nodeEnv === 'production') {
    const weak = !value || !HEX_64_RE.test(value);
    if (weak) {
      throw new Error(
        [
          'FATAL: refusing to boot in production with an unsafe CONNECTIONS_MASTER_KEY.',
          value
            ? 'The value is not a 64-character hex string (32 bytes).'
            : 'CONNECTIONS_MASTER_KEY is not set.',
          'This key encrypts every connected provider credential at rest — a weak or',
          'guessable value defeats that entirely. Set a strong, unique key before starting:',
          '',
          '    CONNECTIONS_MASTER_KEY=$(openssl rand -hex 32)',
          '',
        ].join('\n'),
      );
    }
    return value.toLowerCase();
  }
  if (value && HEX_64_RE.test(value)) return value.toLowerCase();
  // development / test: derive from BETTER_AUTH_SECRET via HKDF-SHA256 so a
  // fresh checkout encrypts/decrypts connections with zero extra setup.
  const derived = hkdfSync(
    'sha256',
    Buffer.from(authSecret, 'utf8'),
    Buffer.alloc(0),
    Buffer.from('storyos.connections.master-key.v1'),
    32,
  );
  return Buffer.from(derived).toString('hex');
}

/** The value `.env.example` shipped for RESEND_API_KEY before ticket #1337; never a real key. */
export const RESEND_KEY_PLACEHOLDER = 're_your_resend_api_key_here';

export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  /**
   * #553 — "what commit is this deployment serving," answerable in one
   * unauthenticated request instead of diffing chunk hashes (Vera's own
   * words: this cost two separate multi-hour investigations before this
   * ticket existed). Deliberately baked into the IMAGE at build time
   * (docker/api.Dockerfile's ARG, set from `github.sha` in
   * build-images.yml) — never read from the host's `.env` at request time,
   * because that file is what the DEPLOY SCRIPT writes and would keep
   * claiming the new sha even if the container swap silently failed. A
   * baked-in value can only ever say what this exact running process was
   * actually built from. Unset (any non-Docker dev/test boot) reads as
   * null, never a fabricated placeholder.
   */
  GIT_SHA: z.string().optional(),
  /** #553 — same reasoning as GIT_SHA, baked alongside it. */
  BUILD_TIME: z.string().optional(),
  /**
   * #451 — request-log verbosity. Defaults to today's behaviour ('info', and
   * 'silent' under test), so nothing changes unless an operator asks. It exists
   * because a setup script that makes several hundred API calls buries its own
   * progress output under a request log nobody reads: `LOG_LEVEL=warn` makes
   * `seed:agent-uat` legible without turning logging off in the server.
   */
  LOG_LEVEL: z.enum(['silent', 'error', 'warn', 'info', 'debug', 'trace']).optional(),
  PORT: z.coerce.number().int().positive().default(3001),
  DATABASE_URL: z
    .string()
    .default('postgres://storyos:storyos@localhost:5432/storyos'),
  /** Public URL of the API (better-auth base). */
  API_URL: z.string().default('http://localhost:3001'),
  /** Web app origin, for auth redirects/trusted origins. */
  WEB_URL: z.string().default('http://localhost:3000'),
  /** Resolved via resolveAuthSecret() in env(); never defaulted to a constant. */
  BETTER_AUTH_SECRET: z.string().optional(),
  /**
   * Resolved via resolveConnectionsMasterKey() in env() (MN-252); never
   * defaulted to a constant. Encrypts the `connections` registry at rest.
   */
  CONNECTIONS_MASTER_KEY: z.string().optional(),
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().default(1025),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  MAIL_FROM: z.string().default('Quill from StoryOS <quill@storyos.local>'),
  /**
   * Transactional email via Resend's HTTP API (MN-103) — invitations, mention
   * notifications, and better-auth's verification/reset mail. Preferred over
   * SMTP_HOST when both are set. Unset (every self-host, and any dev box that
   * hasn't wired Resend) falls back to SMTP_HOST if that's configured, else
   * emails are logged instead of sent — same "never crash" degrade the mailer
   * has always had.
   */
  RESEND_API_KEY: z
    .string()
    .optional()
    // Ticket #1337: a blank value, or the placeholder an older .env.example shipped, means "no key". Otherwise a plain
    // copy of that file called Resend with a fake key at every sign-up (401, user left unverified, no hint).
    .transform((v) => {
      const key = v?.trim();
      return key && key !== RESEND_KEY_PLACEHOLDER ? key : undefined;
    }),
  /**
   * MN-256 — send_email automation action daily send cap, per plan. Plain
   * env-tunable numbers (not a PlanDef field in billing/plans.ts) until the
   * entitlements model grows a per-capability metering key for it — see
   * billing epic MN-168's follow-up. `entitlements.service.ts`'s
   * `emailDailyCap()` is the one place these are read; self-host (Stripe
   * disabled) ignores them entirely (unlimited, same as every other
   * entitlement there).
   */
  EMAIL_DAILY_CAP_FREE: z.coerce.number().int().positive().default(20),
  EMAIL_DAILY_CAP_PRO: z.coerce.number().int().positive().default(200),
  EMAIL_DAILY_CAP_BUSINESS: z.coerce.number().int().positive().default(1_000),
  EMAIL_DAILY_CAP_ENTERPRISE: z.coerce.number().int().positive().default(10_000),
  /**
   * OAuth for the hosted MCP (MN-154). Off by default; requires the oidc tables
   * migrated. When on, better-auth acts as the OAuth authorization server for MCP
   * connectors.
   *
   * ⚠️ #331 FOOTGUN: PATs keep working regardless, BUT enabling this changes how the
   * MCP endpoint challenges *unauthenticated* clients (it advertises OAuth via
   * `resource_metadata`), which makes some connectors treat the resource as OAuth-only
   * and abandon a PAT they'd otherwise send — an existing connection then fails every
   * tool call with a confusing "Authentication required". Test the OAuth flow end to
   * end before enabling in production and expect some clients to need reconnection.
   * See docs/self-hosting.md → "Hosted MCP & OAuth". Boot logs a warning when on.
   */
  MCP_OAUTH: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /**
   * #1030 — extra https hosts OAuth clients may register redirect URIs on, beyond the built-in AI hosts (claude.ai,
   * chatgpt.com, ...), loopback and native-app schemes. Comma-separated. Unset = built-ins only.
   */
  MCP_OAUTH_REDIRECT_HOSTS: z.string().optional(),
  /** Per token/session. Test default is effectively unlimited. */
  RATE_LIMIT_PER_MINUTE: z.coerce
    .number()
    .int()
    .positive()
    .default(process.env.NODE_ENV === 'test' ? 1_000_000 : 300),
  /**
   * MN-257 — better-auth's sign-in routes are mounted directly on the raw
   * Fastify instance (see mountAuthHandler in app.setup.ts), bypassing Nest's
   * guard chain entirely, including ApiThrottlerGuard. These two env vars
   * bound the app-level backstop applied in src/auth/auth-rate-limit.ts.
   * Test default is effectively unlimited, same convention as
   * RATE_LIMIT_PER_MINUTE above — individual test files that need to actually
   * reach the limit override it via process.env before the app module import
   * (see test/helpers/auth-rate-limit.ts).
   */
  AUTH_SIGNIN_RATE_LIMIT_MAX: z.coerce
    .number()
    .int()
    .positive()
    .default(process.env.NODE_ENV === 'test' ? 1_000_000 : 10),
  AUTH_SIGNIN_RATE_LIMIT_WINDOW_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60_000),
  /**
   * Containers run migrations on boot (MN-031); dev uses pnpm db:migrate.
   *
   * NOT z.coerce.boolean(): that wraps JS's Boolean(), and Boolean("false") is
   * true — any non-empty string coerces to true, silently inverting an explicit
   * "false" in .env/compose. Same trap MCP_OAUTH and STRIPE_TAX_ENABLED above
   * already work around.
   */
  RUN_MIGRATIONS: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /** Attachment storage (MN-029): local disk by default, s3 for MinIO/S3. */
  STORAGE_DRIVER: z.enum(['local', 's3']).default('local'),
  ATTACHMENTS_DIR: z.string().default('./data/attachments'),
  ATTACHMENT_MAX_BYTES: z.coerce.number().int().positive().default(20 * 1024 * 1024),
  /**
   * Ticket #1514 - the largest FILE an importer copies into StoryOS (a screen recording, a PDF, a large picture), in bytes. Read as a stream, so
   * the figure costs disk, not memory. A GUESS made without the real sizes of the files it was chosen for (the largest are only known to be
   * over 10 MB); raise it with this variable. Whatever is set, it is clamped to `IMPORTED_FILE_HARD_CEILING_BYTES` (1 GiB, files.service.ts):
   * a typo cannot turn the copy into a way to fill the disk.
   */
  IMPORTED_FILE_MAX_BYTES: z.coerce.number().int().positive().default(250 * 1024 * 1024),
  S3_ENDPOINT: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_BUCKET: z.string().default('storyos-attachments'),
  S3_ACCESS_KEY: z.string().optional(),
  S3_SECRET_KEY: z.string().optional(),
  /**
   * Path-style S3 addressing, needed for MinIO/most S3-compatible endpoints.
   * Defaults to true (the common case for self-hosted S3). NOT z.coerce.boolean()
   * — same silent-inversion trap as RUN_MIGRATIONS above; an explicit
   * S3_FORCE_PATH_STYLE=false must actually disable it.
   */
  S3_FORCE_PATH_STYLE: z
    .string()
    .optional()
    .transform((v) => (v === undefined ? true : v === 'true' || v === '1')),
  GOOGLE_CLIENT_ID: z.string().optional(),
  GOOGLE_CLIENT_SECRET: z.string().optional(),
  /**
   * Ticket #42 / MN-257 — a self-managed operator's own LinkedIn OAuth app
   * (connections/providers/linkedin.ts's `oauth.clientIdEnv`/`clientSecretEnv`),
   * same Tier B shape as GOOGLE_CLIENT_ID/SECRET above. Hosted StoryOS
   * supplies its own managed app instead; see availability.ts's truth table.
   */
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  /**
   * #817 — server-side product analytics (PostHog). BOTH must be set or the API
   * makes no network call at all and ships zero analytics: unset is the default
   * for every fresh clone and every self-hoster, the same by-construction safety
   * apps/web/src/lib/posthog-server.ts has. Hosted StoryOS sets them; nobody
   * else is expected to, and nothing else changes if they do not.
   */
  POSTHOG_PROJECT_TOKEN: z.string().optional(),
  POSTHOG_HOST: z.string().optional(),
  /**
   * MN-263 — extra comma-separated CIDRs (v4 or v6) net-guard.ts always
   * refuses, on top of its built-in private/reserved/metadata blocklist.
   * For hosted-infra ranges specific to a deployment (e.g. a VPC CIDR the
   * API itself lives in) that aren't covered by the generic private-address
   * check. Empty by default.
   */
  BLOCKED_CIDRS: z.string().optional().default(''),
  /**
   * Ticket #1467 - shared secret between the web server and this API. The signer page is rendered server-side, so the web server
   * forwards the signer's own IP and user agent (`X-Signer-IP`, `X-Signer-User-Agent`) and proves it is the web server by sending
   * this value in `X-Web-Forward-Secret`. Only then does the signer audit trail record those values; with it unset (the default)
   * the forwarded headers are ignored and the trail records the connection's own address. Set the SAME value on the web server.
   * Ticket #1500: docker-compose.yml passes this through as `${WEB_FORWARD_SECRET:-}`, so an operator who never set it hands the
   * container an EMPTY string. Empty means unset (a bare `min(16)` would refuse to boot on it); a non-empty value shorter than 16
   * characters is still rejected loudly, because a short secret the operator believes is protecting something is worse than a refusal.
   */
  WEB_FORWARD_SECRET: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(16).optional()),
  /**
   * MN-263 — self-host escape hatch: comma-separated CIDRs allowed to bypass
   * net-guard's private-address refusal, but ONLY on the http_request
   * automation action's send path (net-guard.ts's assertPublicHost takes this
   * as an explicit opt-in list, never a global toggle). Lets a self-hosted
   * StoryOS call an intranet API (e.g. 10.0.5.20) from a rule. Never bypasses
   * BLOCKED_CIDRS or the metadata-address blocklist — those stay refused even
   * when a CIDR here would otherwise cover them. Empty by default (nothing is
   * private-allowed until an operator opts in).
   */
  HTTP_ACTION_ALLOW_PRIVATE_CIDRS: z.string().optional().default(''),
  /**
   * #1044 — comma-separated CIDRs a workspace SMTP connection may reach although they are private (a self-hosted StoryOS whose
   * mail relay sits on its own network, e.g. 10.0.0.0/8). Empty by default: an SMTP connection must point at a public host.
   * BLOCKED_CIDRS and the metadata addresses stay refused either way. The operator's own SMTP_HOST (transactional mail) is not
   * affected: it is the operator's setting, not a workspace's.
   */
  SMTP_ALLOW_PRIVATE_CIDRS: z.string().optional().default(''),
  /**
   * #239 — daily YouTube Data API v3 quota (default 10,000 units, the stock
   * per-project allocation; reads cost 1 unit/call). SourcesService checks
   * this before each sync cycle and marks the run 'skipped_quota' instead of
   * calling the API once a connection's same-day usage would exceed it.
   */
  YOUTUBE_DAILY_QUOTA_UNITS: z.coerce.number().int().positive().default(10_000),
  /**
   * MN-261 — kill-switch for the `linkedin.org_engagement` source, mirroring
   * the same LinkedIn app-review gate MN-257's post_social executor will need
   * (`r_organization_social` is a restricted-review scope). OFF by default:
   * the provider is registered (so config validates, tests run) but its
   * `sync()` refuses to call out until an operator has actually cleared
   * LinkedIn's review and flips this on.
   *
   * NOT z.coerce.boolean(): Boolean("false") is true — see STRIPE_TAX_ENABLED
   * above for the same trap.
   */
  LINKEDIN_ACTIONS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /**
   * Ticket #51 — Meta (Facebook Pages + Instagram) publishing. Tier B like LinkedIn: hosted StoryOS supplies a verified app,
   * a self-managed operator brings their own (META_APP_ID/META_APP_SECRET, read by connections/providers/meta.ts's
   * `oauth.clientIdEnv`/`clientSecretEnv`). The app needs Meta's own App Review for pages_manage_posts and
   * instagram_content_publish before anyone outside the app's own testers can connect, so META_ACTIONS_ENABLED is the same
   * save-time kill-switch LINKEDIN_ACTIONS_ENABLED is: OFF by default, no post_social to facebook_page/instagram_business can
   * be saved or run until an operator turns it on. Not z.coerce.boolean() (Boolean("false") is true).
   */
  META_APP_ID: z.string().optional(),
  META_APP_SECRET: z.string().optional(),
  META_ACTIONS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /** The Graph API version the Meta provider calls. Meta retires old versions on a schedule, so it is one setting, not a literal in ten places. */
  META_GRAPH_VERSION: z
    .string()
    .regex(/^v[0-9]+\.[0-9]+$/, 'META_GRAPH_VERSION looks like v21.0')
    .default('v21.0'),
  /**
   * Ticket #60 — YouTube upload. Tier B like Meta and LinkedIn: hosted StoryOS supplies a verified Google app, a self-managed
   * operator brings their own (YOUTUBE_CLIENT_ID/YOUTUBE_CLIENT_SECRET, read by connections/providers/youtube.ts's
   * `oauth.clientIdEnv`/`clientSecretEnv`). A DEDICATED client, not GOOGLE_CLIENT_ID: that one backs "Continue with Google" and the
   * read-only YouTube source, and `youtube.upload` is a sensitive scope Google verifies per app, so it must not widen sign-in
   * consent. YOUTUBE_ACTIONS_ENABLED is the same save-time kill-switch the other networks have: OFF by default, so no post_social
   * to `youtube_channel` can be saved or run until an operator turns it on after Google has cleared the app.
   */
  YOUTUBE_CLIENT_ID: z.string().optional(),
  YOUTUBE_CLIENT_SECRET: z.string().optional(),
  YOUTUBE_ACTIONS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /** The largest video one upload will send (bytes). The attachment's own size cap (ATTACHMENT_MAX_BYTES) still applies first. */
  YOUTUBE_MAX_UPLOAD_BYTES: z.coerce.number().int().positive().default(8 * 1024 * 1024 * 1024),
  /** Bytes per resumable-upload chunk. YouTube wants a multiple of 256 KiB; a smaller chunk resumes cheaper, a larger one needs fewer calls. */
  YOUTUBE_UPLOAD_CHUNK_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .refine((n) => n % (256 * 1024) === 0, 'YOUTUBE_UPLOAD_CHUNK_BYTES must be a multiple of 262144 (256 KiB)')
    .default(8 * 1024 * 1024),
  /**
   * #345 — deployment mode signal for the integration-tier resolver
   * (parent #344). Explicit override of "is this hosted StoryOS Cloud?":
   *   - 'true'/'1'  → force hosted (managed OAuth apps available).
   *   - 'false'/'0' → force self-managed, even if Stripe is wired.
   *   - UNSET (the default) → derive it: hosted iff billing is configured
   *     (STRIPE_SECRET_KEY set), reusing StripeService.enabled's
   *     "billing configured ⇒ hosted-ish" shape so self-host needs no new var.
   * Kept a raw string (not a boolean transform) precisely so DeploymentService
   * can tell "unset → derive" apart from an explicit "false". Read only by
   * DeploymentService (deployment/deployment.service.ts).
   */
  STORYOS_HOSTED: z.string().optional(),
  /**
   * Billing (MN-165). All optional: with STRIPE_SECRET_KEY unset the billing
   * module runs in "disabled" mode — every workspace is Free, checkout/portal
   * endpoints 503, and the webhook no-ops. Self-hosters never touch Stripe.
   * Price ids come from `pnpm --filter @storyos/api billing:seed` (test mode).
   */
  /**
   * #850 — how far BEHIND a webhook subscription's cursor the dispatcher still looks for events
   * it has not queued yet. `activity_events.created_at` is the transaction START time, not the
   * commit time, so a transaction that begins before a scan and commits after it writes rows
   * stamped behind the cursor; re-reading this window (and skipping what is already queued)
   * is what picks them up. It is a BOUND, not a proof: a transaction that stays open longer
   * than this can still lose its events. Keep it above the longest transaction you permit
   * (statement_timeout / idle_in_transaction_session_timeout), at the cost of a wider re-read
   * on every scan.
   */
  WEBHOOK_SCAN_LOOKBACK_SECONDS: z.coerce.number().int().min(0).max(86_400).default(300),
  /**
   * Ticket #1024 — SELF-HOSTED only (no Stripe key, so no plans): how many days a record-level `activity_events` row is kept before the
   * daily purge deletes it. A whole number of days; unset, empty, `0` or `never` keeps everything (there is no default window and no
   * minimum). With STRIPE_SECRET_KEY set (hosted) this is ignored and each workspace's plan decides (ACTIVITY_RETENTION_DAYS_BY_PLAN in
   * activity/activity-retention.service.ts, which also holds what the purge never deletes and the floors). Kept a raw string here and parsed
   * by `parseRetentionDays`. Garbage refuses to boot, like every other numeric variable, rather than silently meaning "keep forever".
   */
  ACTIVITY_EVENTS_RETENTION_DAYS: z
    .string()
    .optional()
    .refine((v) => v === undefined || v.trim() === '' || /^(never|\d+)$/i.test(v.trim()), {
      message: 'ACTIVITY_EVENTS_RETENTION_DAYS must be a whole number of days, 0, or "never"',
    }),
  STRIPE_SECRET_KEY: z.string().optional(),
  STRIPE_WEBHOOK_SECRET: z.string().optional(),
  STRIPE_PRICE_PRO: z.string().optional(),
  STRIPE_PRICE_BUSINESS: z.string().optional(),
  /** The $12/member/mo licensed seat-overage price, shared by Pro and Business. */
  STRIPE_PRICE_SEAT: z.string().optional(),
  /**
   * Stripe Tax is OFF by default (MN-165). It's a paid add-on that needs the Tax
   * settings activated; enable only when you're ready to calculate/collect VAT or
   * sales tax. With it off, Checkout neither computes nor collects tax.
   *
   * NOT z.coerce.boolean(): that wraps JS's Boolean(), and Boolean("false") is
   * true — any non-empty string coerces to true, silently inverting an explicit
   * "false" in .env/compose. Same trap MCP_OAUTH above already works around.
   */
  STRIPE_TAX_ENABLED: z
    .string()
    .optional()
    .transform((v) => v === 'true' || v === '1'),
  /** 30 days per MN-107; overridable only to shorten dev cycles. */
  BILLING_TRIAL_DAYS: z.coerce.number().int().positive().default(30),
  /**
   * MN-189 follow-up (#265) — how many consecutive off-session auto-reload
   * charge failures a workspace tolerates before auto-reload is disabled and
   * the workspace notified. See AI_CREDIT_AUTO_RELOAD_BACKOFF_MINUTES
   * (plans.ts) for the backoff between attempts; if this is set higher than
   * that array's length, the last (longest) backoff is reused for the extra
   * attempts.
   */
  AI_CREDIT_AUTO_RELOAD_MAX_ATTEMPTS: z.coerce.number().int().positive().default(3),
  /**
   * MN-104 — the instance operator. On boot, if a user with this email
   * exists, they're granted platform_admin (idempotent). Unset = nobody is a
   * platform admin and /admin is unreachable by anyone. Re-checked every
   * boot, so setting this before the operator has signed up is safe — it
   * just no-ops until they do, then takes effect on the next restart.
   */
  PLATFORM_ADMIN_EMAIL: z.string().optional(),
  /**
   * MN-217c (#246) — the Architect's managed proposer (`ManagedAiProposer`,
   * managed-ai-client.ts) calls OpenAI's Chat Completions API directly over
   * `fetch` (no SDK). Unset means the proposer throws a clear "not
   * configured" 422 rather than silently degrading to template matching —
   * same honesty as RESEND_API_KEY/STRIPE_SECRET_KEY above, and the same
   * reasoning `ManagedAiRuntime`'s stub documents for the sibling runtime seam.
   */
  OPENAI_API_KEY: z.string().optional(),
  /** Model id for the managed proposer's completion call. */
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  /**
   * #357 / ADR-0016 §1 — where Tyron reaches the MCP server whose tool catalog it
   * drives. Defaults to the compose service address, so a standard deployment
   * needs no new variable; a split deployment overrides it.
   *
   * Tyron does NOT hold its own tool definitions: it discovers them here at
   * runtime, which is what makes drift from `packages/mcp/src/tools.ts`
   * impossible. The cost is an availability edge (api → mcp), accepted in the
   * ADR — when this is unreachable Tyron says so rather than pretending to act.
   */
  TYRON_MCP_URL: z.string().default('http://mcp:3002/mcp'),
  /**
   * #262 / #794 — base URL of the PDF sidecar (Gotenberg, a headless Chromium in
   * its own container with no internet egress). Unset means PDF export answers 503
   * "not configured" rather than failing mysteriously — self-hosters opt in by
   * running the sidecar (compose profile) and setting this.
   */
  PDF_RENDERER_URL: z.string().optional(),
  /** Hard ceiling on one render. Past it the request fails 504 instead of hanging. */
  PDF_RENDER_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(30_000),
  /** Renders accepted at once, running + queued. Renders run one at a time (#794). */
  PDF_RENDER_MAX_PENDING: z.coerce.number().int().min(1).max(50).default(4),
});

export type Env = Omit<
  z.infer<typeof envSchema>,
  'BETTER_AUTH_SECRET' | 'CONNECTIONS_MASTER_KEY'
> & {
  /** Always resolved to a concrete secret (or boot is refused). */
  BETTER_AUTH_SECRET: string;
  /** Always resolved to a 64-char hex key (or boot is refused). */
  CONNECTIONS_MASTER_KEY: string;
};

let cached: Env | undefined;

export function env(): Env {
  if (!cached) {
    const parsed = envSchema.parse(process.env);
    assertS3Credentials(parsed.STORAGE_DRIVER, parsed.S3_ACCESS_KEY, parsed.S3_SECRET_KEY);
    const authSecret = resolveAuthSecret(parsed.NODE_ENV, parsed.BETTER_AUTH_SECRET);
    cached = {
      ...parsed,
      BETTER_AUTH_SECRET: authSecret,
      CONNECTIONS_MASTER_KEY: resolveConnectionsMasterKey(
        parsed.NODE_ENV,
        parsed.CONNECTIONS_MASTER_KEY,
        authSecret,
      ),
    };
  }
  return cached;
}
