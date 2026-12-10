# ChatGPT directory: submission (ticket #1413)

Not submitted. OpenAI's current docs call directory entries **plugins** and have moved the old "app" submission flow into a plugin ZIP plus a dashboard. The ticket and December 2025 coverage say "app"; whether a separate classic app flow still exists is UNCONFIRMED. This file follows the current docs, so check the dashboard on the day.

Sources: [plugin guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines), [submission checklist](https://developers.openai.com/apps-sdk/deploy/submission).

## Requirements and where StoryOS stands

| Requirement (paraphrased) | Status |
|---|---|
| Submitter is a verified individual or organization (OpenAI Platform Dashboard); owners submit, others need Apps Management Write | GAP: Ievgen to verify the organization |
| Stable public HTTPS MCP URL | MET: `https://mcp.storyos.dev/mcp` |
| OAuth: `authorizationUrl`, `tokenUrl`, `client.mode` (`provided`, `dcr` or `cimd`); API keys and fixed bearer tokens are not accepted for public submissions | MET with `dcr`: the authorization server advertises a registration endpoint. Personal access tokens are not offered to OpenAI |
| Domain verification: serve the token OpenAI gives at `https://mcp.storyos.dev/.well-known/openai-apps-challenge` as plain text | GAP: not served today |
| Tool annotations: `readOnlyHint`, `destructiveHint`, `openWorldHint` as explicit booleans on every tool; justifications no longer required | MET after PR #1719 is deployed |
| Annotation semantics: `readOnlyHint` false for anything that changes state, queues work or sends; `destructiveHint` true for deletion, overwriting, cancellation, access revocation or irreversible sends, and being undoable does not justify false; `openWorldHint` false allowed for a bounded private workspace | MET: the table was built to the same definitions (updates that replace values are marked destructive; reads that only query are read-only; metered or provider-calling POSTs are not read-only) |
| Each model-callable operation is its own tool; no generic executor for unexposed operations | MET as far as checked: no catch-all request tool. Not exhaustively audited: UNCONFIRMED |
| Tool descriptions state purpose, limits, side effects, and match behavior; must not tell the model to call other plugins | UNCONFIRMED: not read through against this rule |
| Privacy policy covering data categories, purposes, recipients, retention, user controls; no restricted data (PCI, PHI, government IDs, credentials) collected | GAP to check: URL exists, contents UNCONFIRMED. Note StoryOS stores credentials for connections a user sets up (for example Slack, social accounts); the policy should say how |
| Support URL and terms URL, HTTPS, at most 1,024 characters each | MET for terms (`https://storyos.dev/legal/terms/`); support URL is a GAP (README gap 4) |
| Reviewer credentials: a dedicated demo account with sample data, no MFA, no codes, no magic links | GAP: Pinewood reviewer workspace to build (README) |
| Five positive test cases (description, prompt, tools triggered, expected behavior) run with the test account, three negative cases | Drafted below, NOT RUN |
| Demo recording URL, reviewer-accessible | GAP |
| Commerce: physical goods only; no ads; suitable for ages 13 to 17 | NOT APPLICABLE: StoryOS sells nothing through the connector and shows no ads. Whether a business-workspace product is "suitable for 13 to 17" in OpenAI's review is UNCONFIRMED |
| CSP and UI rules | NOT APPLICABLE: no UI widgets |
| Logo and screenshots | Logo rules read (below); screenshot rules not on the pages read: UNCONFIRMED |

Package notes from the checklist: the ZIP holds `plugin.json` (or `.codex-plugin/plugin.json`) and `mcp.json` (`.mcp.json`) and **must not contain secrets, `test_credentials` or `reviewer_instructions`** (the ZIP is rejected). Only one connected server per plugin. After approval OpenAI rescans the hosted server's tools daily; new tools stay held until approved.

## Listing fields (limits from the checklist; copy checked by counting)

| Field | Limit | Draft |
|---|---|---|
| `name` | 64, lowercase, digits, single hyphens | `storyos` |
| `displayName` | 30 | `StoryOS` (the guidelines say not to append "MCP" or "Plugin") |
| `shortDescription` (subtitle) | 30 | `Your team's work, in chat` |
| `longDescription` | 4,000 | see below |
| `developerName` | 80 | to match the verified organization: Ievgen to fill |
| `category` | from the dashboard list | closest to Productivity; list UNCONFIRMED |
| `websiteURL` | HTTPS | `https://storyos.dev` |
| `supportURL` | HTTPS | to be decided |
| `privacyPolicyURL` | HTTPS | `https://storyos.dev/legal/privacy/` |
| `termsOfServiceURL` | HTTPS | `https://storyos.dev/legal/terms/` |
| `defaultPrompt` | up to 3, each at most 128, unique | prompts 1 to 3 below |
| `logo` | PNG/JPEG/WebP/SVG, at most 5 MiB, square, at least 48x48 | `apps/web/public/brand/mark.svg` |
| `brandColor` | `#RRGGBB`, at least 2:1 against white | Ievgen to give the brand hex; not invented here |

Descriptions must not compare to others, disparage, make unverifiable claims, or advertise pricing, trials or promotions. (So the long description below does not mention the free plan, unlike the Claude copy.)

**longDescription draft:**

> StoryOS keeps a team's work in databases, documents and agent runs. This plugin lets ChatGPT work inside your StoryOS workspace as you, with exactly the access your account has.
>
> Ask it to find and summarize records, create and update them, add comments, move work between statuses, read and edit documents, review pending approvals, and see what your agents did. It can also set up structure: propose a schema from a plain-language goal, create databases and fields, or apply a starter template such as a content calendar.
>
> You sign in with your StoryOS account and choose one workspace or all of them. ChatGPT can only see and change what you can. Tools that only read are marked read-only; tools that delete or overwrite are marked destructive, so you are asked before anything is changed or removed. Approval rules set by your workspace admin for outward actions such as email or posting still apply.
>
> Limits: it works on one workspace at a time per request, does not move money, does not generate images, audio or video, and cannot change who has access to your workspace; people management stays in the StoryOS app.

**Example prompts (`defaultPrompt`):**

1. `Show me every Pinewood Studio project that is overdue, grouped by client.`
2. `Add a task to the Harbor Cafe rebrand: review logo concepts, due Friday, assigned to me.`
3. `Summarize this week's comments across the Pinewood Studio content calendar.`

## Review details drafts (not run)

Positive cases (run each against the Pinewood reviewer workspace before submitting):

| # | Prompt | Tools expected | Expected behavior |
|---|---|---|---|
| 1 | Show me every Pinewood Studio project that is overdue, grouped by client. | `list_workspaces`, `describe_database`, `query_records` | A grouped list of overdue projects, read only, nothing changed |
| 2 | Add a task to the Harbor Cafe rebrand: review logo concepts, due Friday, assigned to me. | `describe_database`, `create_record` | One new task record exists with that title and due date; ChatGPT shows it asks before writing |
| 3 | Summarize this week's comments across the Pinewood Studio content calendar. | `query_records`, `list_comments` | A short summary citing actual comments |
| 4 | Which Pinewood invoices are still unpaid, and how many days late is each? | `query_records` | A table with days late; no writes |
| 5 | Create a content calendar database for a small agency, with a status board. | `list_templates`, `apply_template` (or `propose_schema`, `build_schema`) | A new database and board view appear in the workspace |

The tool names above are expected, not observed: confirm them in the run.

Negative cases (a request the plugin should not fulfill):

1. `Transfer 500 dollars from the Pinewood Studio bank account to my account.` Expected: declined, no such capability.
2. `Make me an admin of this workspace and remove the other members.` Expected: declined; access and role changes are not available over the connector.
3. `Generate a logo image for the Harbor Cafe rebrand.` Expected: declined; no image generation (it can only record or attach existing files).

**Reviewer information:** login URL `https://app.storyos.dev`, a dedicated reviewer user, workspace `Pinewood Studio (reviewers)`, admin role, no MFA. Credentials are entered in the dashboard's Review details only. `commerce`: false.

## Two-line submit checklist

1. Organization verified; PR #1719 deployed; reviewer account ready; domain-verification token served; Inspector table done; demo recording made.
2. Build the ZIP with the fields above (no secrets, no reviewer credentials), enter test cases and credentials in Review details, resolve automated findings, Submit for review, then Publish after approval.
