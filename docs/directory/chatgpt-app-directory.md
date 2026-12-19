# ChatGPT directory: submission (ticket #1413)

Not submitted. **This file deliberately follows OpenAI's current "plugin" documentation** (a decision recorded on the ticket): OpenAI's pages now call directory entries plugins and submit them as a plugin ZIP plus a dashboard. The ticket and December 2025 coverage say "app". The submission page (read 2026-12-10) mentions only a "previous submission form" whose existing plugin can be downloaded as a ZIP, and says ZIP packages with app references (`apps` / `.app.json`) cannot currently be submitted; it does not say whether a separate classic app flow still exists, and no other public page read does. That one point stays UNCONFIRMED: it can only be settled in the dashboard. Check the dashboard on the day.

Sources: [plugin guidelines](https://developers.openai.com/apps-sdk/app-submission-guidelines), [submission checklist](https://developers.openai.com/apps-sdk/deploy/submission).

## Requirements and where StoryOS stands

| Requirement (paraphrased) | Status |
|---|---|
| Submitter is a verified individual or organization (OpenAI Platform Dashboard); owners submit, others need Apps Management Write | GAP: **Ievgen's step**, verify the organization |
| Stable public HTTPS MCP URL | MET: `https://mcp.storyos.dev/mcp` |
| OAuth: `authorizationUrl`, `tokenUrl`, `client.mode` (`provided`, `dcr` or `cimd`); API keys and fixed bearer tokens are not accepted for public submissions | MET with `dcr`: the authorization server advertises a registration endpoint. Personal access tokens are not offered to OpenAI |
| Domain verification: serve the token OpenAI gives at `https://mcp.storyos.dev/.well-known/openai-apps-challenge` as plain text | GAP: not served today. **Ievgen's step** to get the token from OpenAI; a small code or proxy change then serves it |
| Tool annotations: `readOnlyHint`, `destructiveHint`, `openWorldHint` as explicit booleans on every tool; justifications no longer required | MET after PR #1719 is deployed |
| Annotation semantics: `readOnlyHint` false for anything that changes state, queues work or sends; `destructiveHint` true for deletion, overwriting, cancellation, access revocation or irreversible sends, and being undoable does not justify false; `openWorldHint` false allowed for a bounded private workspace | MET: the table was built to the same definitions (updates that replace values are marked destructive; reads that only query are read-only; metered or provider-calling POSTs are not read-only) |
| Each model-callable operation is its own tool; no generic executor for unexposed operations | MET: all 219 listed tools were read on 2026-12-10; there is no catch-all request tool and none takes a free-form method or path |
| Tool descriptions state purpose, limits, side effects, and match behavior; must not tell the model to call other plugins | MET after PR #1719: read through 2026-12-10, one description reworded (`run_skill`), guard test added. Long notes behind `get_started` scanned by pattern only |
| Privacy policy covering data categories, purposes, recipients, retention, user controls; no restricted data (PCI, PHI, government IDs, credentials) collected | GAP: read 2026-12-10; no retention, no user controls, no restricted-data statement, partial recipients (README, "Privacy policy and terms checked"). StoryOS stores credentials for connections a user sets up (for example Slack, social accounts); the policy should say how |
| Support URL and terms URL, HTTPS, at most 1,024 characters each | Terms URL `https://storyos.dev/legal/terms/` exists but is thin (README). Support: `hello@storyos.dev` (decided); the field wants a URL, so `mailto:` is not valid for an HTTPS-only field: UNCONFIRMED whether the dashboard accepts it; otherwise a support page is needed |
| Reviewer credentials: a dedicated demo account with sample data, no MFA, no codes, no magic links | GAP: **Ievgen's step**, create the Pinewood reviewer workspace and account (README) |
| Five positive test cases (description, prompt, tools triggered, expected behavior) run with the test account, three negative cases | Drafted below, NOT RUN against the hosted server (the tools named were all seen listed in the rig run) |
| Demo recording URL, reviewer-accessible | GAP: **Ievgen's step** |
| Commerce: physical goods only; no ads; suitable for ages 13 to 17 | NOT APPLICABLE: StoryOS sells nothing through the connector and shows no ads. Whether a business-workspace product is "suitable for 13 to 17" in OpenAI's review is UNCONFIRMED |
| CSP and UI rules | NOT APPLICABLE: no UI widgets |
| Logo and screenshots | Logo rules read (below) and met; the submission page states no screenshot requirement (read 2026-12-10), so none is required as far as published |

Package notes from the checklist: the ZIP holds `plugin.json` (or `.codex-plugin/plugin.json`) and `mcp.json` (`.mcp.json`) and **must not contain secrets, `test_credentials` or `reviewer_instructions`** (the ZIP is rejected). Only one connected server per plugin. After approval OpenAI rescans the hosted server's tools daily; new tools stay held until approved.

## Listing fields (limits from the checklist; copy checked by counting)

| Field | Limit | Draft |
|---|---|---|
| `name` | 64, lowercase, digits, single hyphens | `storyos` |
| `displayName` | 30 | `StoryOS` (the guidelines say not to append "MCP" or "Plugin") |
| `shortDescription` (subtitle) | 30 | `Your team's work, in chat` |
| `longDescription` | 4,000 | see below |
| `developerName` | 80 | to match the verified organization: **Ievgen's step** |
| `category` | from the dashboard list | closest to Productivity (the page names "Productivity or Developer Tools" as examples). The full list is not public: UNCONFIRMED, only the dashboard shows it |
| `websiteURL` | HTTPS | `https://storyos.dev` |
| `supportURL` | HTTPS | support address `hello@storyos.dev`; see the support note in the table above |
| `privacyPolicyURL` | HTTPS | `https://storyos.dev/legal/privacy/` |
| `termsOfServiceURL` | HTTPS | `https://storyos.dev/legal/terms/` |
| `defaultPrompt` | up to 3, each at most 128, unique | prompts 1 to 3 below |
| `logo` | PNG/JPEG/WebP/SVG, at most 5 MiB, square, at least 48x48 | `apps/web/public/icon-512.png` (512x512 PNG) or `apps/web/public/brand/mark.svg` (square SVG) |
| `brandColor` | `#RRGGBB`, at least 2:1 against white | `#2F3B63`: the `--primary` token in the live site's stylesheet, <https://storyos.dev/_astro/license.B1tk2qLx.css>, read 2026-12-10 (`--primary:#2f3b63`; the gold `--brand-mark:#d4a017` is the logo accent and is too light against white). Contrast of `#2F3B63` on white is about 10.9:1 (WCAG relative-luminance formula, computed by hand). The hashed file name changes on each site build, so re-read it on the day |

Descriptions must not compare to others, disparage, make unverifiable claims, or advertise pricing, trials or promotions. (So the long description below does not mention the free plan, unlike the Claude copy.)

**longDescription draft:**

> StoryOS keeps a team's work in databases, documents and agent runs. This plugin lets ChatGPT work inside your StoryOS workspace as you, with exactly the access your account has.
>
> Ask it to find and summarize records, create and update them, add comments, move work between statuses, read and edit documents, review pending approvals, and see what your agents did. It can also set up structure: propose a schema from a plain-language goal, create databases and fields, or apply a starter template such as a content calendar.
>
> You sign in with your StoryOS account and choose one workspace or all of them. ChatGPT can only see and change what you can. Tools that only read are marked read-only; tools that delete or overwrite are marked destructive, so you are asked before anything is changed or removed. Approval rules set by your workspace admin for outward actions such as email or posting still apply. The one tool that emails people outside your workspace, `request_signature` (asking someone to sign a record), is marked as reaching outside StoryOS; ChatGPT can never sign, enter a code or decline for anyone.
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

**Reviewer information:** login URL `https://app.storyos.dev`, a dedicated reviewer user, workspace `Pinewood Studio (reviewers)`, admin role, no MFA. Credentials are entered in the dashboard's Review details only. Don't run `remove_sample_data` on the demo workspace: it deletes the workspace's sample records for real. Rate limit: 300 requests a minute per credential, answered with 429; reviewers should pace calls (README, reviewer guide). `commerce`: false.

## Two-line submit checklist

Ievgen's steps:

1. Organization verified; PR #1719 deployed; reviewer account created; domain-verification token obtained and the file served; every-tool run repeated on the hosted server; demo recording made; privacy and terms gaps decided.
2. Build the ZIP with the fields above (no secrets, no reviewer credentials), enter test cases and credentials in Review details, resolve automated findings, Submit for review, then Publish after approval.
