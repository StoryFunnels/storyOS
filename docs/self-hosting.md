# Self-hosting StoryOS

The whole product, on your machine, free to self-host. Five containers start by default, from one command.

## Requirements

- Docker with Compose v2
- **Memory:** we have not measured a minimum for running StoryOS, so there is no "1 GB is enough" promise. The reference deployment has 4 GB. **Building** the images on the host needs more memory than running them: on a small host build one at a time, or use prebuilt images (see "Low-memory hosts" under Upgrading).
- (Optional) a domain + reverse proxy with TLS for real deployments

## Quickstart

```bash
git clone https://github.com/StoryFunnels/storyOS.git storyos && cd storyos
cp .env.example .env
# one-time: generate the two secrets the stack requires (keep this file; back it up)
printf 'BETTER_AUTH_SECRET=%s\nCONNECTIONS_MASTER_KEY=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 32)" >> .env
docker compose up -d --build
```

**The first run builds three images from source** (api, web, mcp): expect 15 to 20 minutes on a laptop-class machine. Later starts take seconds. Follow the build with `docker compose logs -f`. The product needs only `api` and `web`; `docker compose up -d --build caddy` builds and starts just postgres, api, web and the proxy, and skips the MCP image. (`mcp` is not behind a profile: `docker compose up -d --build` starts it, and the production override runs it.)

Open http://localhost and sign up. Sign-up signs you straight in and leads to a **Create your workspace** step (a name, then the Business Pack or **Start empty**); that step is where the workspace is made, sign-up only creates your account. Migrations run automatically when the API boots.

No mail provider is needed to get started: with no `RESEND_API_KEY` and no `SMTP_HOST`, the API logs each email instead of sending it, and an unverified address blocks nothing. Read a verification link with `docker compose logs api | grep "Email delivery not configured"`.

The bundled Caddy proxy serves everything on **one origin** (port 80): the web app at `/` and the API at `/api/*`. For a real deployment, set `API_URL` and `WEB_URL` in `.env` to your public URL (e.g. `https://os.example.com` for both) — auth validates request origins against `WEB_URL`, so a mismatch shows "Invalid origin" at login. TLS: put the domain behind Cloudflare (proxied, SSL mode Flexible) or edit `docker/Caddyfile` to use your domain name and let Caddy issue certificates itself (needs ports 80+443 reachable).

## Environment matrix

Set in `.env` next to `docker-compose.yml`. Only `BETTER_AUTH_SECRET` and `CONNECTIONS_MASTER_KEY` are required.

| Variable | Default | Notes |
|---|---|---|
| `BETTER_AUTH_SECRET` | — (required) | `openssl rand -hex 32`. The API **refuses to boot in production** if this is unset or left at a default — sessions are signed with it, so a public value means anyone can forge a login. |
| `POSTGRES_PASSWORD` | `storyos` | change for anything internet-facing |
| `API_URL` / `WEB_URL` | `http://localhost` (port 80) | set BOTH to your public URL (same origin), e.g. `https://os.example.com`. If you change `HTTP_PORT`, set both to `http://localhost:<port>`; auth only accepts requests whose Origin is exactly `WEB_URL` (otherwise: "Invalid origin") |
| `HTTP_PORT` / `HTTPS_PORT` | `80` / `443` | host ports of the caddy proxy |
| `RESEND_API_KEY`, `MAIL_FROM` | unset | invites/mentions/notifications/auth verify+reset email via Resend's HTTP API (MN-103) — the preferred path. Without it (and without `SMTP_HOST` below), invite links are copyable in the UI and other emails are logged instead of sent. |
| `SMTP_HOST/PORT/USER/PASS` | unset | fallback transport, used only when `RESEND_API_KEY` is unset. Any SMTP provider works (e.g. Resend's own relay: `smtp.resend.com`, user `resend`, pass `re_…`) |
| `GOOGLE_CLIENT_ID/SECRET` | unset | enables "Continue with Google" **and** the Google connection under **Connections** (MN-252) — the same OAuth app covers both. Redirect URIs: `{API_URL}/api/v1/auth/callback/google` (login) and `{API_URL}/api/v1/connections/oauth/callback` (Connections) |
| `OPENAI_API_KEY` | unset | server-side credential for managed StoryOS AI agent runs and Architect proposals. Unset keeps managed AI disabled. Your-own-AI over MCP never uses this key and is never metered by StoryOS. |
| `OPENAI_MODEL` | `gpt-4o-mini` | model used by the managed runtime and Architect proposer |
| `CONNECTIONS_MASTER_KEY` | — (required) | `openssl rand -hex 32` (exactly 64 hex characters). Encrypts every credential in **Connections** (Apify/Resend keys, OAuth tokens) at rest. Both `docker compose` and the API refuse to start if it is unset or malformed, and name the variable. Keep it and back it up with your database: changing it makes every saved connection unreadable. |
| `STORAGE_DRIVER` | `local` | `s3` for MinIO/S3/R2 |
| `S3_ENDPOINT/BUCKET/ACCESS_KEY/SECRET_KEY` | endpoint/bucket default to the bundled MinIO; **keys have no default** | `S3_ACCESS_KEY` and `S3_SECRET_KEY` are required with `STORAGE_DRIVER=s3` or `--profile minio` (api and minio refuse to start without them, or with the old `storyos` / `storyos-minio`) |
| `ATTACHMENT_MAX_BYTES` | 20971520 (20 MB) | per-file upload cap |
| `IMPORTED_FILE_MAX_BYTES` | 262144000 (250 MB) | largest file an import copies from another service (streamed; hard ceiling 1 GB) |
| `PDF_RENDERER_URL` | unset | base URL of the optional PDF renderer (`http://gotenberg:3000` with `--profile pdf`). Unset = PDF export is unavailable, which is the normal default. See [PDF export](#pdf-export-optional) |
| `WEB_FORWARD_SECRET` | unset | Optional, at least 16 characters. Sign requests: the signer page is rendered by the web server, which forwards the signer's own IP and device to the API (`X-Signer-IP`, `X-Signer-User-Agent`) together with this secret (`X-Web-Forward-Secret`). Set the **same** value on the API and the web server and the signer audit trail (and the signed PDF's audit page) shows the signer's address; unset, the forwarded values are ignored and it shows the web server's. Never exposed to the browser. |
| `RATE_LIMIT_PER_MINUTE` | 300 | per token/session |
| `ACTIVITY_EVENTS_RETENTION_DAYS` | unset (keep everything) | self-hosted only: days of record-level activity (edits, comments, links, the agent outward log) to keep before a daily job deletes it, so the activity table and your backups stop growing with every write. A whole number of days, or `never` / `0` / unset to keep everything. Hosted StoryOS ignores it and uses the plan values in [Activity retention](#activity-retention). Even when it is set, nothing is deleted before 27 December 2026. |
| `STRIPE_SECRET_KEY` | unset | enables paid billing (MN-165). **Unset = billing off**: every workspace is Free and self-host needs none of it. Use a `sk_live_…` key only in production. |
| `STRIPE_WEBHOOK_SECRET` | unset | `whsec_…` from your Stripe webhook endpoint (`{API_URL}/api/v1/billing/webhook`). Required for plan changes to sync back. |
| `STRIPE_PRICE_PRO/BUSINESS/SEAT` | unset | price ids from `pnpm --filter @storyos/api billing:seed` (run once per Stripe account/mode) |
| `STRIPE_TAX_ENABLED` | `false` | `true` to calculate/collect VAT/sales tax via Stripe Tax (paid add-on; must be activated in the dashboard) |
| `PLATFORM_ADMIN_EMAIL` | unset | on API boot, grants `/admin` access to this email if a matching user already signed up — otherwise logs a warning and retries next boot. Set it, sign up with that exact address first if you haven't, then restart the `api` container once. Manage further admins from `/admin` itself afterward rather than rotating this var. |
| `MCP_OAUTH` | `false` | Turns the API into an OAuth authorization server for hosted-MCP connectors (MN-154), so a claude.ai/ChatGPT connector can sign in instead of pasting a PAT. **Read the ⚠️ warning in [Hosted MCP & OAuth](#hosted-mcp--oauth) before enabling** — it changes how the MCP endpoint challenges clients and can make existing PAT connections need reconnection. Requires the oidc tables migrated. |
| `MCP_OAUTH_REDIRECT_HOSTS` | _(unset)_ | Only with `MCP_OAUTH`. Extra redirect URIs an OAuth client may register, beyond the built-in AI hosts (`claude.ai`, `claude.com`, `chatgpt.com`, `chat.openai.com`, `platform.openai.com`, `grok.com`, `console.x.ai`) and loopback addresses. Comma-separated https hosts. Custom app schemes (`cursor://`, `vscode://`) are allowed; `javascript:`, `data:`, `vbscript:`, `file:` and `blob:` never are. Registration of any other redirect URI is refused (#1030). |

## Client portals (#708)

Client portals (inviting an external, non-member recipient to a scoped view of your
data) are gated by plan tier on StoryOS Cloud, same as every other paid-tier
capability — but the never-paywalled-capability principle applies here exactly as
it does everywhere else: **leave `STRIPE_SECRET_KEY` unset (the default) and every
workspace is Free with billing off, and portal creation has no gate at all** — the
same code path that checks plan tier on Cloud short-circuits to "allowed" the
instant billing is disabled, before it ever asks what plan a workspace is on. A
recipient never counts as a billable seat either way, on Cloud or self-hosted.

If you set `STRIPE_SECRET_KEY` to run your own paid service on top of self-hosted
StoryOS, portal creation is then gated by whichever plan tier your own Stripe price
ids map a workspace to — the identical mechanism Cloud uses, not a separate rule,
because you are at that point choosing to meter your own customers rather than
running the free/self-host path.

## Hosted MCP & OAuth

The hosted MCP endpoint (`packages/mcp`, served at e.g. `https://mcp.storyos.dev/mcp`)
lets AI agents reach a workspace. It is **auth-method-agnostic**: it forwards whatever
`Authorization: Bearer …` it receives to the API, which validates it as a personal
access token (`mn_pat_…`) or — when `MCP_OAUTH` is on — an OAuth access token. A client
that presents a valid PAT always authenticates, **whether or not `MCP_OAUTH` is set**.

> ### ⚠️ Enabling `MCP_OAUTH` can silently break existing PAT connections
>
> When `MCP_OAUTH` is on, the MCP endpoint advertises OAuth on an *unauthenticated*
> probe (it returns `401` with a `WWW-Authenticate: … resource_metadata=…` challenge
> pointing at the authorization server). Some MCP clients read that as "this resource
> is **OAuth-only**" and abandon a PAT they were otherwise configured to send — so a
> connection that worked yesterday starts failing every tool call with a confusing
> **"Authentication required"**, even though nothing about the PAT changed. This is
> [#331](https://github.com/StoryFunnels/storyOS/issues/331). To reduce the blast
> radius the endpoint now advertises **both** an OAuth challenge and a plain PAT
> `Bearer` challenge, but a client that only reacts to `resource_metadata` may still
> switch itself to OAuth.
>
> **Before you flip it on:** test the full OAuth flow end to end with your target
> client, and expect that some PAT-based connectors will need to be **removed and
> re-added**. Do not enable it on a production instance that other people's PAT
> connectors depend on without warning them first. When it boots with `MCP_OAUTH` on,
> both the API and the MCP server log a warning to this effect.

### What a person approves (consent), and what an OAuth connection can reach

When `MCP_OAUTH` is on, **every** authorization stops on a consent page (`/oauth/consent` in the web app): it names the client, the host the code is sent to, and what is being asked, and the person chooses whether the client reaches **all their workspaces** (the default) or **one**. There is no read-only level: every connection reads and writes, and limiting which tools an AI may use is the client's job. Role and grants still apply in each workspace. No code is issued until they press Allow; Deny sends the client `access_denied`. The server forces this step, so a client cannot skip it by leaving out `prompt=consent` (#1030).

The approval is enforced on every request. A connection limited to one workspace answers `404` for any other; an all-workspaces connection reaches exactly the workspaces the person is a member of *at that moment* (one they join later works, one they leave stops), and never calls an admin-role route. A connection made **before** consent existed has no approval, and one approved **read-only** before that level was removed is not silently upgraded: both are refused until the client is reconnected, and Connect your AI marks them *Reconnect needed*. A person sees and removes their connections under **Settings → Connect your AI**; removing one ends it immediately.

Registration is open (RFC 7591) but only for redirect URIs real AI clients use: `claude.ai`, `claude.com`, `chatgpt.com`, `chat.openai.com`, `platform.openai.com`, `grok.com`, `console.x.ai`, loopback addresses (`127.0.0.1`, `localhost`, `[::1]`, any port) and native-app schemes such as `cursor://` and `vscode://`. Anything else is refused with `invalid_redirect_uri`. At authorize time the request's `redirect_uri` must be byte-for-byte one the client registered, except that a loopback address (`127.0.0.1`, `[::1]`, `localhost`) may use a different port than the one registered (RFC 8252 §7.3), as command-line clients pick a random one; scheme, host, path and query must still match, and the list is capped at 20 URIs per client. To allow another https host, set `MCP_OAUTH_REDIRECT_HOSTS` (for example `example.com`).

Leaving `MCP_OAUTH` unset (the default) keeps the endpoint PAT-only, which is the
right choice for most self-hosted setups: mint a PAT under **Settings → API tokens** and paste
it into the connector.

### Writes started failing after a deploy? Reconnect the client

An MCP client negotiates its tool schemas **once, when it connects**. Deploy a server
whose tool arguments have changed and an already-connected session keeps sending the
old shape, so its writes are rejected while its **reads keep working** — reads take
plain strings, and nothing about their shape changed. That asymmetry makes it look
like a data problem rather than a version problem
([#365](https://github.com/StoryFunnels/storyOS/issues/365)).

The server tolerates the common case — an argument that arrives JSON-**stringified**
is parsed rather than refused — so most schema changes no longer break live clients.
Tolerance cannot cover a **removed** argument or one whose **meaning** changed, because
there is nothing to coerce toward.

So when tool arguments are rejected on their **shape**:

- **Reconnect the client** (remove and re-add the connector, or restart the session).
  Do not retry different argument shapes — the server would refuse all of them.
- **Check the version.** The MCP server advertises `serverInfo.version` as
  `<package>+tools.<N>`, where `N` is the tool-argument schema version, and
  `get_started` prints the same value. If the `N` your client negotiated is lower than
  the one the server reports, the client is behind.

`N` is bumped only when a tool's argument shape changes — a new argument, a removed
one, a changed type, or a changed meaning — never for wording or for a brand-new tool.

## Connections (MN-252)

**Connections** (per-workspace, under **Settings → Integrations**, one page per provider) is a registry of external-provider
credentials shared by every automation action and source. Each provider declares a **tier** by who owns
the credential, and that tier — not the auth mechanism — decides what, if anything, you configure:

- **Tier A (API key)** — Apify, Resend, SMTP, HTTP. Work everywhere with **no operator setup**; each user
  adds their own key.
- **Tier B (env-configured OAuth)** — YouTube and Google Calendar. One-time operator setup: register a
  Google OAuth app and set `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` (above) — the same app covers login,
  YouTube, and Calendar. Until you do, the gallery shows the provider as operator-only rather than a dead
  Connect button. **End users never register an OAuth app or paste a client id/secret** — that is an
  operator/env concern, done once.
- **Tier C (cloud-only)** — none today.

Full operator recipe — exact redirect URIs, scopes, and the per-provider env vars — is in
**[Self-hosting integrations](self-hosting-integrations.md)**. The tier model itself is in
[integration tiers](architecture/integration-tiers.md).

## Activity retention

The audit log and the per-record activity feed read the `activity_events` table. A daily job deletes record-level events past a retention window, in small batches (safe with several API nodes). The window depends on the deployment:

| Where | Window |
|---|---|
| Hosted, Free plan | 30 days |
| Hosted, Pro plan | 1 year |
| Hosted, Business plan | 3 years |
| Hosted, Enterprise plan | Forever |
| Self-hosted | `ACTIVITY_EVENTS_RETENTION_DAYS`; unset, `0` or `never` keeps everything, a number is that many days (no minimum) |

Whatever the window, nothing is deleted before 27 December 2026, on hosted or self-hosted.

**And not before the status-history backfill has finished** (ticket #1521). The first time a server of an installation starts after an upgrade, it fills the permanent status history (`record_status_changes`) from the activity and version history that still exist, by itself, in the background, a few thousand rows at a time. It starts after the server is listening, so start-up and the health check do not wait for it; it saves its position, so a restart continues; only one server of an installation runs it at a time; and it remembers when it finished. The activity purge above and the version-history purge delete **nothing** until it has, on every installation and on any date, so a self-hosted install that sets `ACTIVITY_EVENTS_RETENTION_DAYS` does not lose a status change by upgrading late. If it fails it tries again with a growing pause (30 seconds, up to 30 minutes) and the purges stay on hold. You do not run anything. To see where it is: the API log says `status-history backfill: starting`, `continuing` and `finished` (counts only, no data), a held purge logs why, and a platform admin's `GET /api/v1/admin/overview` carries `statusHistoryBackfill` (`state`, `finishedAt`, counts, `purgesHeld`; `matched` against `written` is explained by `unusable`, `deletedRecordEvents` and `movedRecordEvents`, all counts, plus changes the status history already had). A self-hosted install that keeps everything (the default) never deletes any of this; the backfill still runs once, because the status history is also what progress charts read.

To run it by hand (a dry run that writes nothing, or a re-run), the command is in the image: `docker compose exec api node dist/status-history/backfill-cli.js --dry-run` (drop `--dry-run` to write). It prints counts only and is safe to repeat; it does not change the automatic run's saved position.

Setting `STRIPE_SECRET_KEY` is what turns the plan windows on: a deployment with a Stripe key is "hosted", a workspace with no billing row is Free (30 days), and `ACTIVITY_EVENTS_RETENTION_DAYS` is ignored. Without a Stripe key there are no plans and only the variable applies.

The agent's `outward.*` log has no record but does expire like the rest (subject to the current-month floor below); only events that are not about one record and are not `outward.*` are kept forever.

Never deleted, at any window: events that are not about one record (a space, database or view deleted or restricted, a portal link created or revoked, a Runner paired or revoked) and a change that set a person field (My Work's "assigned by" reads it). Also kept past the window: an agent's `outward.*` log for the current calendar month (agent budgets sum it), and any event a webhook subscription has not been delivered yet. The audit log list returns `retention_days`, the window for the workspace (`null` = kept forever). Record version history (restore) is a separate table with its own plan limit and is not affected.

## Data protection & GDPR

StoryOS includes admin tooling to export or erase a user's data for GDPR
data-subject requests — see [Data-subject requests](security/data-subject-requests.md).

**Web build note:** the web bundle calls the API with same-origin relative URLs by default — no rebuild needed when your domain changes. Only split-origin setups (API on a different host) need `NEXT_PUBLIC_API_URL=https://api.example.com` set at build time.

## Attachments with MinIO (optional)

Set your own credentials first. There are no defaults, and the container refuses to start without them:

```bash
# .env
S3_ACCESS_KEY=pick-a-key
S3_SECRET_KEY=$(openssl rand -hex 24)   # paste the generated value, not the command
```

```bash
docker compose --profile minio up -d
# once: open http://localhost:9001 and sign in with the S3_ACCESS_KEY / S3_SECRET_KEY above.
# Only the console (9001) is published, on the server's loopback; the S3 API (9000) is not
# published at all (the api reaches it as minio:9000 on the compose network).
# From your laptop: ssh -L 9001:127.0.0.1:9001 you@server → create bucket "storyos-attachments"
# then set STORAGE_DRIVER=s3 in .env and restart the api
```

**Upgrading from the old defaults (`storyos` / `storyos-minio`):** the api and the minio container now refuse to start with those values or with empty ones. Set new credentials in `.env`, then rotate. The existing data volume (`storyos_minio`) keeps its bucket contents and MinIO's own metadata. We have not verified what MinIO does when `MINIO_ROOT_*` changes on an existing volume (it may simply take the new root login, or it may need the old values or a re-initialised volume): check the MinIO documentation for your version and test on a copy of the volume before rotating. Treat any data that sat on a MinIO with the old defaults and a published port as potentially exposed, and rotate accordingly.

Default (`local`) storage keeps files in the `storyos_attachments` volume — simpler, fine for most teams.

## PDF export (optional)

Off by default. PDF export is rendered by a separate headless-Chromium container (Gotenberg) that is **pulled, never built on the host**, capped at **1 GB** of memory, renders **one document at a time**, and sits on a Docker network with **no internet access** by design — your documents are rendered inside your infrastructure and never leave it. It publishes no ports. The image is about 705 MB to download (compressed); with the profile off, nothing is downloaded or started.

```bash
# in .env:   PDF_RENDERER_URL=http://gotenberg:3000
docker compose --profile pdf up -d
```

With `PDF_RENDERER_URL` unset, PDF export reports "unavailable" rather than failing. Full page: [`apps/docs/src/content/docs/self-hosting/pdf-export.md`](../apps/docs/src/content/docs/self-hosting/pdf-export.md).

## Upgrade

```bash
git pull
docker compose up -d --build   # migrations run on api boot, idempotently
```

> **Low-memory hosts:** building `api`, `web`, and `mcp` at once can exhaust RAM
> on a small VM; the OOM killer may then take down running containers too. Build
> one at a time instead — `docker compose build api && docker compose build web
> && docker compose build mcp && docker compose up -d --build` — or use prebuilt images
> (below) so the host never compiles.

### Deploy from prebuilt images (no on-host build)

CI publishes the three service images to GHCR on every push to `main`
(`.github/workflows/build-images.yml`). To run them instead of building locally,
add the production override — the host only *pulls*:

```bash
git pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml pull
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d
```

Set `COMPOSE_FILE=docker-compose.yml:docker-compose.prod.yml` in `.env` to drop
the `-f` flags. `IMAGE_OWNER` defaults to the project's GHCR org and `IMAGE_TAG`
to `latest`; pin `IMAGE_TAG=<git-sha>` in `.env` to deploy or roll back to a
specific build. If the packages are private, run `docker login ghcr.io` once
with a token that has `read:packages`. Analytics (`NEXT_PUBLIC_POSTHOG_*`) are
baked into the published `web` image from the CI Actions *variables*, not from
your host `.env`. The `api` container has its own, separate analytics settings
(`POSTHOG_PROJECT_TOKEN` and `POSTHOG_HOST`), read at runtime and **unset by
default**: with either left blank the API sends no analytics at all, so a
self-hosted instance reports nothing unless you choose to configure it.

## Backup & restore

Everything lives in two places — the Postgres database and the attachments
(`storyos_attachments` volume, or your S3 bucket). They must be backed up and
restored **as a matched pair**. A one-liner to grab both right now:

```bash
./scripts/backup-restore/backup.sh   # → backups/<timestamp>/ (db + attachments + manifest)
```

For the full **tested** procedure — timestamped recovery points, restoring into
an isolated clone so you can rehearse recovery safely, the post-restore integrity
checks, encryption / off-host / monitoring guidance, and the Postgres PITR note
for larger deployments — see **[backup-restore.md](backup-restore.md)**. That
procedure is exercised in CI so it can't silently rot.

Treat those two files as one recovery point: label them with the same UTC
timestamp, encrypt them, copy them off the Docker host, and monitor the scheduled
job. A backup that has never been restored is not yet proven.

For a small Compose installation, test a restore into an isolated clone:

```bash
# In a disposable clone with an empty Postgres volume:
docker compose up -d postgres
cat backup.sql | docker compose exec -T postgres psql -U storyos storyos

# Restore attachments into the clone's attachment volume:
docker run --rm \
  -v storyos_storyos_attachments:/data \
  -v "$PWD":/backup \
  alpine sh -c 'cd / && tar xzf /backup/attachments.tgz'

docker compose up -d api web mcp
docker compose logs --tail=100 api
```

Verify login, workspace/record counts, relations, and at least one attachment
download before trusting the procedure. Run a restore drill after meaningful
version upgrades and on a regular schedule.

For larger or lower-RPO installations, use PostgreSQL continuous WAL archiving
and point-in-time recovery in addition to logical dumps. Keep backup storage in
a separate failure domain and restrict its credentials like production
credentials. See
[ADR-0015](decisions/ADR-0015-data-durability-and-recovery.md) for the recovery
model and restore order.

## The API

Your instance serves its own docs at `{API_URL}/api/docs` and the raw spec at `{API_URL}/api/v1/openapi.json`. Create personal access tokens in the app under **API tokens** — see [api/guides/authentication.md](api/guides/authentication.md).

### What commit is this deployment serving? (#553)

`GET {API_URL}/api/v1/build-info` returns `commit_sha` and `build_time` for the running API process. **Deliberately unauthenticated**: a commit sha of this (public, AGPL) repository is not a secret, and the moments this is most needed are exactly when something is misconfigured and you aren't sure what you're talking to — requiring auth would defeat most of the value.

There is also a bare `GET {API_URL}/` health check carrying the same two fields — but on a single-origin Caddy deployment (the bundled `docker-compose.yml`), that path is **not publicly reachable**: `docker/Caddyfile` only reverse-proxies `/api/*` to the API container, and bare `/` falls through to the web app's own catch-all instead. `/build-info` has no such exclusion, so it resolves under the same `/api/v1` prefix as every other API route and reaches the API container correctly through the proxy. The bare `/` health check still answers a *direct* hit to the API container's own port (e.g. from inside the compose network, or a split-origin deployment) — it just isn't the one to use through the public origin.

Both values are baked into the Docker image at *build* time (`docker/api.Dockerfile`'s `GIT_SHA`/`BUILD_TIME` build args, set from the CI checkout in `build-images.yml`), never read from a deploy-time `.env`. That distinction is the point: if a deploy fails to actually replace the running container, the old container keeps reporting its own (correct, old) sha rather than whatever the deploy script most recently wrote to disk. A self-built image (not pulled from GHCR) that doesn't pass these build args will report `null` for both — never a fabricated value.

The web app answers the same question for itself, independently, since it's a separate deployable and may be at a different commit: `GET {WEB_URL}/build-info` returns the identical `{commit_sha, build_time}` shape, baked into `docker/web.Dockerfile` the same way and for the same reason. It lives outside `/api/*` on purpose — that prefix is reverse-proxied to the API container, so a route under it would never reach the web process.
