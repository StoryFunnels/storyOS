# Self-hosting integrations

Which external integrations work on a self-managed StoryOS box, and what — if
anything — you as the operator have to configure to enable each one.

Every provider under **Settings → Integrations** declares a **tier** by *who owns
the credential*. The tier (not the auth mechanism) decides whether an integration
works out of the box, needs one-time operator setup, or is genuinely cloud-only.
The full model, truth table, and contributor checklist live in
[architecture/integration-tiers.md](architecture/integration-tiers.md); this page
is the operator-facing recipe.

> **The one rule that shapes this page:** an OAuth integration's per-user setup is
> **never** an end user's job. Users connect their *account* with one click; they
> never register an OAuth app or paste a client id/secret. Registering the OAuth
> app is a one-time **operator/env** task, done here — once — for everyone on your
> instance.

## Works out of the box (Tier A — user brings their own key)

These need **no operator setup at all**. Each user adds their own API key (or
SMTP/HTTP credential) on its page under **Settings → Integrations**; StoryOS verifies it and
stores it encrypted at rest. They are `connectable` on every deployment, hosted
or self-managed.

| Provider | Connection id | What the user supplies |
|---|---|---|
| Apify | `apify` | Personal API token (used by scheduled sources) |
| ClickUp | `clickup` | A **personal API token** (starts `pk_`) made under ClickUp's Settings, Apps, entered on the ClickUp page under Settings, Integrations. **Nothing to configure on a self-managed install**: the token is the user's own and works wherever StoryOS runs. Read-only: the import (ticket #1504) never writes to ClickUp. The token is sent bare in the `Authorization` header to `api.clickup.com` only; it is never sent to the host that serves a task's files. ClickUp allows 100 API calls a minute per token, and the import paces itself under that. |
| monday.com | `monday` | A **personal API token** made in monday.com (avatar, Developers, My access tokens; on current plans it can also be found under Administration, Connections), entered on the monday.com page under Settings, Integrations. **Nothing to configure on a self-managed install**: the token is the user's own and works wherever StoryOS runs. Read-only: the import (ticket #1506) only sends GraphQL queries to `api.monday.com`, never a mutation. The token is sent bare in the `Authorization` header to that host only; it is never sent to the host that serves a file. monday.com allows a number of API calls a day that depends on the plan, and a query-cost budget a minute: the import waits and retries, and stops with a clear message at the daily limit. |
| Asana | `asana` | A **personal access token** made in Asana's developer console (My apps, Personal access tokens), entered on the Asana page under Settings, Integrations. **Nothing to configure on a self-managed install**: the token is the user's own and works wherever StoryOS runs. Read-only: the import (ticket #1505) never writes to Asana. The token is sent as a Bearer header to `app.asana.com` only; it is never sent to the host that serves a task's files. Asana allows 150 API calls a minute on a free domain and 1,500 on a paid one, and the import paces itself under the lower figure. |
| Trello | `trello` | An **API key and a token**, both entered on the Trello page under Settings, Integrations. The key comes from a Power-Up made at Trello's developer page (trello.com/power-ups/admin, API key) and the token from the "Token" link there. **Nothing to configure on a self-managed install**: both are the user's own and work wherever StoryOS runs. Read-only: the import (ticket #1490) never writes to Trello. They are sent in the `Authorization` header to `api.trello.com` and `trello.com` only, never in an address and never to the object storage a file download redirects to. Trello allows 300 requests per 10 seconds per key and 100 per token, and the import paces itself under that. **The connection holding them is deleted when the import ends** (done or failed), so a person connects Trello again for the next import. |
| Notion | `notion` | An **internal integration token** (starts `secret_` or `ntn_`) made on Notion's integrations page with the "Read content" capability and, to match people to members, "Read user information including email addresses"; each database and page to import must then be shared with the integration from its Connections menu in Notion (used by the Notion import, ticket #258). **Nothing to configure on a self-managed install.** Read-only: the import never writes to Notion. The token is sent only to `api.notion.com`; it is never sent to the host that serves a page's files. Notion allows about 3 requests a second, and the import paces itself under that. |
| Airtable | `airtable` | A **personal access token** made on Airtable's own token page with two scopes only, `schema.bases:read` and `data.records:read`, and the bases to import added to it (used by the Airtable import). Read-only: the import never writes to Airtable. The token is only ever sent to `api.airtable.com`; it is never sent to the host that serves a file. |
| Resend | `resend` | Resend API key (+ a verified from-address for `send_email`) |
| SMTP | `smtp` | Host / port / from-address (optional user + pass) |
| HTTP | `http` | Bearer token, basic auth, or a custom header for the `http_request` action, **plus a `base_url`**: the one URL prefix (scheme, host, port and path) the credential may be sent to. A rule on this connection can only call URLs inside it; anything else is refused before a request is made, and a redirect to another origin drops the credential. A connection made before `base_url` existed sends nothing until an admin sets one (`PATCH /workspaces/{ws}/connections/{id}` with `{ "base_url": "https://api.example.com/v1" }`). |
| Shopify | `shopify` | Store `*.myshopify.com` domain + a custom app's Admin API access token (used by the product-catalogue sources) |
| Stripe | `stripe` | A **restricted, read-only** API key (`rk_test_…` or `rk_live_…`) (used by the seven Stripe sources) |

### Shopify: creating the Admin API access token

Shopify is Tier A because the merchant brings their own credential — there is no
StoryOS-owned OAuth app, so it works identically on hosted and self-managed with
**no operator setup**. Each user creates a custom app in their own store admin:

1. In the Shopify admin, go to **Settings → Apps and sales channels → Develop
   apps → Create an app**.
2. Under **Configuration → Admin API integration**, grant the read scopes the
   catalogue sources need: **`read_products`** (products, variants, collections)
   and, for inventory totals, **`read_inventory`**.
3. **Install** the app, then copy the **Admin API access token** (`shpat_…`) —
   Shopify shows it once.
4. In StoryOS, **Settings → Integrations → Shopify**, paste the store domain
   (`your-store.myshopify.com`) and the access token. StoryOS verifies the token
   against the Admin API (a `{ shop { name } }` probe) and stores it encrypted at
   rest. The token is only ever sent to the validated `*.myshopify.com` host.

Public-app OAuth for Shopify (a one-click install without a hand-created token)
would be a future Tier B upgrade; it is intentionally not required today.

#### Shopify: real-time webhook sync (optional)

The catalogue sources sync on a schedule out of the box. To also converge
changes in **near-real time**, StoryOS exposes an HMAC-verified receiver that a
Shopify webhook can POST product/collection changes to. It upserts through the
exact same GID-keyed, idempotent path the scheduled sync uses, so a webhook and
a scheduled tick for the same object never duplicate or fight each other; a
webhook is purely an accelerator.

1. **Set the signing secret** (self-managed only — never commit it):

   ```sh
   SHOPIFY_WEBHOOK_SECRET=<your Shopify app's API secret key>
   ```

   Shopify signs every webhook with the app's **API secret key** and StoryOS
   verifies the `X-Shopify-Hmac-Sha256` header against this value over the raw
   request body. A delivery that doesn't verify is rejected (`401`). With the
   secret unset, the receiver rejects all deliveries — the scheduled sync still
   runs unchanged.

2. **Register the webhooks** in the store admin under **Settings →
   Notifications → Webhooks** (or via the Admin API), pointing each topic at
   the per-connection callback URL — the `<connectionId>` is the id of the
   Shopify connection you created above:

   | Callback URL | `{API_URL}/api/v1/providers/shopify/webhook/<connectionId>` |
   |---|---|

   Register these topics (JSON format): **`products/create`**,
   **`products/update`**, **`products/delete`**, **`collections/create`**,
   **`collections/update`**, **`collections/delete`**. (Variant changes arrive
   inside the product payload — there is no separate variant topic to
   register.)

   Notes: a **delete** is acknowledged but left as a no-op on the record, matching
   the scheduled sync's "history stays" semantics (it never removes a record
   when Shopify stops returning an object). A **collection** webhook updates the
   collection's own fields in real time; collection *membership*
   (product↔collection links) still converges on the next scheduled
   `shopify.collections` tick, because Shopify's collection webhook payload does
   not carry the member-product list.

   Auto-registration of these webhooks from the connection is **not** wired yet
   (a noted follow-up); register them manually as above for now.

### Stripe: creating a restricted read-only key

Stripe is Tier A: you bring your own key, there is no StoryOS-owned OAuth app,
and **no environment variable is needed** on a self-managed instance. StoryOS
only ever *reads* from Stripe (it issues `GET` requests and nothing else), and it
refuses a full secret key (`sk_…`) on purpose: a secret key can move money, so
pasting one would hand StoryOS far more than it needs. Create a restricted key:

1. In the Stripe Dashboard go to **Developers → API keys → Create restricted
   key**.
2. Give it a name (for example "StoryOS read-only") and set **Read** on the
   resources you want to copy, leaving everything else at **None**:

   | Resource | Needed for |
   |---|---|
   | **Account** | Always. StoryOS refuses a key that cannot read its account, because it could not tell it from a key belonging to another company |
   | **Customers** | Customers |
   | **Products** | Products |
   | **Prices** | Prices |
   | **Subscriptions** | Subscriptions |
   | **Invoices** | Invoices |
   | **Charges** (shown as *Charges and Refunds* in some dashboards) | Payments, Refunds |
   | **Events** (optional, recommended) | Spotting changed rows without re-reading everything |

   A source whose resource has no Read permission fails its run with an error
   naming the resource ("set Invoices to Read"); the other
   sources keep working.
3. Create the key and copy it — Stripe shows it once. Test-mode and live-mode
   keys are both accepted, and the connection is labelled **test** or **live**
   with the account name so you can tell them apart.
4. In StoryOS, **Settings → Integrations → Stripe**, paste the key. StoryOS
   checks it with one read of your account, then stores it encrypted at rest.
   The key is never shown again, and it is removed from every log line, error
   and API response.

**What syncs.** Customers, Products, Prices, Subscriptions (including cancelled
ones), Invoices, Payments (Stripe *charges*) and Refunds, each into its own
database, with relations: Subscription → Customer, Price → Product, Invoice →
Customer and Subscription, Payment → Customer and Invoice, Refund → Payment.
Amounts are converted from Stripe's smallest currency unit into real money
(a ¥5,000 invoice stays 5000, a 12,500-fils BHD charge becomes 12.500) and each
row carries its currency in a Currency column. Payment intents that never
produced a charge are not copied.

**How it runs.** The first run copies everything and may take several scheduler
passes on a large account; later runs read only what changed (new objects by
creation time, edits and deletions through Stripe's events, which Stripe keeps
for 30 days). Stripe has no "changed since" filter on its list endpoints, so a
source that has not run for 25 days, or has not done a full pass in a week, does
a complete re-read to be safe, and says so in its run history. Rate limits (429)
are retried with backoff. A revoked key fails the run with a message to create a
new key; the source keeps its schedule and recovers on the next run after you
update the connection.

**Guided setup.** `POST /api/v1/workspaces/{ws}/integrations/stripe/setup` (or
the one-click flow in the app) creates the databases, relations and sources in
one go. The schedule is chosen at setup (daily by default, or hourly) and can be
changed afterwards on each source like any other source.

**Matching customers onto an existing Clients or Companies database.** Instead
of creating a Customers database you can point setup at one you already have,
by its email field. The rules:

- Emails are compared ignoring case and surrounding spaces.
- Exactly one record with that email and no Stripe customer ID yet is adopted:
  the Stripe customer ID and the Stripe-only columns are filled in, and your
  own columns (name, email, phone, anything you added) are never changed.
- Two or more records with that email: the customer is skipped and counted as
  *ambiguous* in the run. Nothing is guessed.
- No record with that email: the customer is skipped and counted as
  *unmatched*. No record is created; invoices and payments still sync and link
  up once the customer is matched.
- A record that already holds a Stripe customer ID is never taken over.

The **core** app — records, databases, views, automations, MCP — likewise needs
none of these; they are optional add-ons a user turns on per workspace.

## Operator-optional (Tier B — env-configured OAuth apps)

These connect over OAuth. On **StoryOS Cloud** they are one-click, because we
operate a verified OAuth app centrally. On a **self-managed** box there is no such
app until *you* register one and wire its client id/secret into the environment.
Until you do, the gallery shows the provider as **operator-only** (a
"Set up by the server operator" hint) — never a dead Connect button, and never a
per-user "create your own app" wall. Once the env vars are set, the same provider
flips to **Connectable** for every user on the instance.

All of StoryOS's current Tier B providers are **Google** products and share a
single OAuth app — set **`GOOGLE_CLIENT_ID`** and **`GOOGLE_CLIENT_SECRET`** once
and every Google-backed connection lights up. (Note: **YouTube** rides on the
`google` connection — the same client id/secret, just a different scope; there is
no separate "YouTube" OAuth app to register.)

### One-time setup (Google)

1. In the Google Cloud console, create (or reuse) a project and an **OAuth 2.0
   Client ID** of type *Web application*.
2. Register these **authorized redirect URIs** (substitute your public
   `API_URL`). Both the login button and every OAuth provider under Integrations share
   the same two callbacks — you do **not** register a separate URI per provider:

   | Purpose | Redirect URI |
   |---|---|
   | "Continue with Google" (login) | `{API_URL}/api/v1/auth/callback/google` |
   | Connections (YouTube, Google Calendar) | `{API_URL}/api/v1/connections/oauth/callback` |

   For a local box that is `http://localhost:3001/api/v1/auth/callback/google` and
   `http://localhost:3001/api/v1/connections/oauth/callback`; for a real
   deployment use your public origin, e.g.
   `https://os.example.com/api/v1/connections/oauth/callback`.
3. Add the scopes each connection requests (below) on the OAuth consent screen. A
   self-managed app in *testing* mode works for a small team without Google
   verification; publishing / verification is only needed to remove the unverified-
   app warning for a wider audience.
4. Set the client id/secret in `.env` (they are already wired through
   `docker-compose.yml`):

   ```bash
   GOOGLE_CLIENT_ID=your-google-client-id
   GOOGLE_CLIENT_SECRET=your-google-client-secret
   ```

   Restart the `api` container. Both **YouTube** and **Google Calendar** become
   Connectable — no code change, no per-provider var.

### Tier B provider reference

| Provider | Connection id | Client id env | Client secret env | OAuth scopes |
|---|---|---|---|---|
| YouTube | `google` | `GOOGLE_CLIENT_ID` | `GOOGLE_CLIENT_SECRET` | `openid`, `email`, `https://www.googleapis.com/auth/youtube.readonly` |
| Google Calendar | `google-calendar` | `GOOGLE_CLIENT_ID` | `GOOGLE_CLIENT_SECRET` | `openid`, `email`, `https://www.googleapis.com/auth/calendar` |
| YouTube (upload) | `youtube` | `YOUTUBE_CLIENT_ID` | `YOUTUBE_CLIENT_SECRET` | `https://www.googleapis.com/auth/youtube.upload`, `https://www.googleapis.com/auth/youtube.readonly` |
| Facebook & Instagram (publishing) | `meta` | `META_APP_ID` | `META_APP_SECRET` | `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`, `instagram_basic`, `instagram_content_publish` |

Both request read-oriented Google scopes (YouTube is read-only; Calendar requests
`auth/calendar`). They are **separate connections on purpose** — connecting
Calendar must never silently widen the permissions of an unrelated YouTube
connection — but they read the *same* `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`.
A half-configured env (id set, secret blank, or vice-versa) counts as unconfigured
and keeps the provider operator-only.

### One-time setup (YouTube upload)

Uploading a record's video to a YouTube channel needs a Google OAuth client you own. It is a
**separate client from the sign-in one** on purpose: `youtube.upload` is a sensitive scope that Google
verifies per app, and it must not widen the "Continue with Google" consent or the read-only YouTube
connection the YouTube source uses.

1. In a Google Cloud project, enable the **YouTube Data API v3**, configure the OAuth consent screen and
   create an OAuth client of type *Web application*.
2. Register the redirect URI `{API_URL}/api/v1/connections/oauth/callback`, and add the two scopes in
   the table above. Google only lets people outside the app's own test users connect after it has
   verified the app for `youtube.upload`.
3. Set the client id and secret, and switch uploading on:

   ```
   YOUTUBE_CLIENT_ID=your-youtube-client-id
   YOUTUBE_CLIENT_SECRET=your-youtube-client-secret
   YOUTUBE_ACTIONS_ENABLED=true
   ```

   `YOUTUBE_MAX_UPLOAD_BYTES` (default 8 GB) caps one video; a video is also limited by
   `ATTACHMENT_MAX_BYTES`. `YOUTUBE_UPLOAD_CHUNK_BYTES` (default 8 MiB, a multiple of 256 KiB) is the size
   of each piece sent, so an interrupted upload resumes from the last piece rather than starting over.
4. Restart the `api` container. **YouTube (upload)** becomes Connectable. Without the id and secret the
   gallery shows it as one you can turn on, not as a broken button.

Every upload spends YouTube API quota (about 1,600 of a project's default 10,000 units a day, so roughly
six uploads a day until Google raises it). When the quota is used up the upload waits and tries again
after the daily reset (midnight Pacific time); it does not retry in a loop.

### One-time setup (Facebook and Instagram publishing)

Publishing a post to a Facebook Page or an Instagram business account needs a Meta app you own.

1. Create a Meta app with **Facebook Login** and add the products your posts need. Request the
   permissions in the table above. Meta only lets people outside the app's own testers connect after
   its own review of `pages_manage_posts` and `instagram_content_publish`.
2. Register the redirect URI `{API_URL}/api/v1/connections/oauth/callback` as a valid OAuth redirect
   URI in the app's Facebook Login settings.
3. Set the app's id and secret, and switch publishing on:

   ```
   META_APP_ID=your-meta-app-id
   META_APP_SECRET=your-meta-app-secret
   META_ACTIONS_ENABLED=true
   ```

   `META_GRAPH_VERSION` (default `v21.0`) pins the Graph API version StoryOS calls; change it when Meta
   retires that version.
4. Restart the `api` container. **Facebook & Instagram** becomes Connectable. Without the id and
   secret the gallery shows it as one you can turn on, not as a broken button.

Instagram fetches the post's image from the address in `API_URL`, so that address must be reachable from
the internet. The image is handed over through a short-lived signed link (15 minutes) and is never made
public. A Facebook photo is uploaded as bytes with the post and needs no public address.

## Slack link previews (operator setup, optional)

A StoryOS record link pasted into your Slack workspace can show the record's **title and state** (and
nothing else) as a card. It works only for records open to every member: a restricted space or database,
a trashed record, a personal space and the Members directory never get a card, and a link into another
StoryOS workspace gets none either. It is **operator-configured**: StoryOS receives Slack's `link_shared`
events and answers them with `chat.unfurl`, so on a self-managed box the Slack app is yours.

1. **Set the signing secret** (never commit it):

   ```sh
   SLACK_SIGNING_SECRET=<your Slack app's signing secret>
   ```

   Slack signs every request with it, and StoryOS verifies `X-Slack-Signature` over the raw body, with a
   five-minute timestamp window. With the secret unset or blank, **every request is refused** (`401`) and
   no preview is ever shown: the signature is the only authentication this endpoint has. Restart the API
   after setting it, before the next step.

2. **In the Slack app** (api.slack.com/apps):

   | Setting | Value |
   |---|---|
   | Event Subscriptions, Request URL | `{API_URL}/api/v1/integrations/slack/events` |
   | Subscribe to bot events | `link_shared` |
   | App unfurl domains | the host of `WEB_URL`, no scheme or path (for example `os.example.com`) |
   | Bot token scopes | `links:read`, `links:write` (reinstall the app afterwards) |

   Slack sends a `url_verification` request as soon as the Request URL is saved; StoryOS answers it once
   the secret is set.

3. **Save the app's bot token** under **Settings → Integrations → Slack** in the workspace that should get
   previews. StoryOS asks Slack (`auth.test`) which Slack workspace that token belongs to, and only that
   Slack workspace's links get cards. Two StoryOS workspaces holding a token for the same Slack workspace
   is ambiguous, and neither gets previews.

The only host StoryOS calls for this is `slack.com`. A one-click OAuth install, which replaces step 3, is
tracked as ticket #1378.

## Cloud-only (Tier C — hosted StoryOS only)

**None today.** No integration is reserved to hosted StoryOS Cloud; there is no
Tier C (`hosted_only`) provider in the registry. If one is ever added, a
self-managed box will show it as **"Available on StoryOS Cloud"** (an upsell), and
this section will name it.

### Why managed OAuth apps are a Cloud convenience

A verified OAuth app's redirect URIs and provider verification are scoped to
StoryOS Cloud's own domain — a self-managed operator cannot reuse ours, which is
exactly why the Tier B one-time setup above exists. So "Google integrations work
with zero setup" is a genuine hosted-Cloud convenience, not something self-managed
can inherit for free. The trade is deliberate and honest: on self-managed you
supply your own Google app (once), and then it is entirely yours.

## See also

- [self-hosting.md](self-hosting.md) — full self-host guide and the complete
  environment matrix (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` and the rest).
- [architecture/integration-tiers.md](architecture/integration-tiers.md) — the
  tier model, the `availabilityFor()` truth table, and the new-provider checklist.
