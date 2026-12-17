# Directory submission pack (ticket #1413)

Everything needed to list StoryOS in **Claude's Connectors Directory** and **ChatGPT's directory**, prepared up to the submit button. Nothing here has been submitted or published. Submitting is Ievgen's step: it needs a paid-plan owner login on Claude and a verified organization on OpenAI, and publishing needs his yes.

| File | What it is |
|---|---|
| [claude-connectors-directory.md](claude-connectors-directory.md) | Requirements, what StoryOS already meets, gaps, listing copy and portal answers for Claude |
| [chatgpt-app-directory.md](chatgpt-app-directory.md) | The same for ChatGPT |
| [tool-run-results.md](tool-run-results.md) | The every-tool run (ticket AC4): per tool, listed, annotations, schema, and what a call did |
| this file | What is shared, the combined gap list, the Pinewood reviewer guide, example prompts, and the two-line submit checklists |

**How to read the status words.** MET = checked against the repo or the live endpoint on 2026-12-10. GAP = something StoryOS does not have yet. UNCONFIRMED = the public docs did not say, or could not be read; do not treat it as a requirement or as satisfied until someone checks. Requirement text is paraphrased from the cited public pages as of 2026-12-10; those pages change, so re-read them on the day of submission.

## What StoryOS already has

| Item | Status | Evidence |
|---|---|---|
| Remote MCP server over HTTPS | MET | `https://mcp.storyos.dev/mcp` (Streamable HTTP, stateless); `/health` answers 200 |
| OAuth 2.0 with discovery | MET | `/.well-known/oauth-protected-resource` on the MCP host lists `https://app.storyos.dev` as authorization server; its `/.well-known/oauth-authorization-server` advertises authorize, token, JWKS and a **dynamic client registration** endpoint, grants `authorization_code` and `refresh_token`, scopes `openid profile email offline_access storyos.mcp` |
| Tool annotations on every tool (`title`, `readOnlyHint`, `destructiveHint`, `openWorldHint`, `idempotentHint` where true) | MET once PR #1719 merges and is deployed | The blocker on this ticket. Per-tool table: `docs/api/guides/mcp-tool-annotations.md` (added by PR #1719) |
| Read and write split into separate tools | MET | No catch-all request tool; create, update and delete are separate tools (the Claude checklist rejects a single tool taking both safe and unsafe HTTP methods) |
| Tool names at most 64 characters | MET (verify with the check below) | Longest names are around 40 characters; re-check on the day |
| Public website, privacy policy and terms | PAGES MET, CONTENT HAS GAPS | `https://storyos.dev/legal/privacy/` and `https://storyos.dev/legal/terms/` answer 200 and were read on 2026-12-10; the contents fall short of both directories' lists, see [the legal-page check](#privacy-policy-and-terms-checked-against-the-directories-lists) |
| Security contact | MET | `security@storyos.dev` on the website; `https://storyos.dev/security/` |
| Public documentation of the connector | MET | `https://docs.storyos.dev` MCP pages (OAuth connect guide, tools guide); in the repo `apps/docs/src/content/docs/mcp/oauth.md` |
| Official MCP Registry listing | MET | `dev.storyos/storyos` (see `server.json`) |
| First-party API only | MET | The server calls StoryOS's own API; domain `mcp.storyos.dev` matches the service |
| No money movement, no AI media generation | MET | Neither exists as a tool |

## Gaps, in the order they block a submission

Items marked **Ievgen's step** are his to do; the pack prepares everything up to them.

1. **Annotations are not deployed.** PR #1719 adds them; the directories scan the hosted server, so the listing cannot pass until that is merged and deployed. **Ievgen's call.**
2. **Reviewer account with Pinewood data.** **Ievgen's step.** Both directories test with a login. See [the reviewer guide](#reviewer-test-account-guide-pinewood). The account and workspace do not exist yet; no credentials are in this repo and none may be.
3. **Privacy policy and terms contents.** Read on 2026-12-10 and found short of both lists (no retention periods, no user controls, no named subprocessors, no restricted-data statement, no cloud storage location, no privacy contact address; the terms have no termination, liability, governing-law or contact text, and say nothing about AI tools reaching a workspace through MCP). Details and the two lists in [the legal-page check](#privacy-policy-and-terms-checked-against-the-directories-lists). GAP. The pages live in the separate website checkout, not this repo; changing them is website work for the website owner, not done here.
4. **Support contact.** Decided: `hello@storyos.dev` (it is the address the site already publishes). Used in both listings. No new mailbox needed.
5. **Logo and icon files.** Checked 2026-12-10: `apps/web/public/icon-512.png` is a 512x512 RGBA PNG, `apps/web/public/brand/mark.svg` is a square SVG (64x64 viewBox); both satisfy OpenAI's rule (square, at least 48x48, PNG/JPEG/WebP/SVG, at most 5 MiB, the first page read for icons: <https://developers.openai.com/apps-sdk/deploy/submission>). The `logo*.png` files are 232x64 and 464x128: not square, so not for the logo field. Claude's pages read state no icon size rule, so none is required as far as published; use the same square files.
6. **MCP Inspector run, every tool.** Ticket AC4. Run with a scripted MCP client on a rig, results in [tool-run-results.md](tool-run-results.md). The Inspector UI and its OAuth panel were not run, and the run was against the code in PR #1719, not the hosted server; re-run against the hosted server once #1719 is deployed.
7. **Demo recording URL** (OpenAI requires one for MCP review). **Ievgen's step.** Does not exist.
8. **OpenAI domain verification file** at `https://mcp.storyos.dev/.well-known/openai-apps-challenge`, token supplied by OpenAI at submission time. **Ievgen's step** to obtain the token; the MCP server does not serve the file today, so after the token is issued a small code or proxy change is needed.
9. **OpenAI organization verification** in the OpenAI Platform Dashboard. **Ievgen's step.**
10. **Screenshots.** Required by Claude only for an MCP App (carousel); StoryOS is a plain MCP connector, so not needed there. OpenAI's submission page states no screenshot requirement (read 2026-12-10), so none is required as far as published. If either portal asks on the day, screenshots must come from the fake Pinewood data only.
11. **Tool descriptions as policy surface.** Read through on 2026-12-10: all 219 listed titles and descriptions were read, and every title, description and parameter text was scanned by pattern. One description needed wording (`run_skill`, changed in PR #1719) and one note was rephrased; a guard test now fails on instruction-to-the-model patterns. The long TOOL NOTES text behind `get_started` (about 446k characters) was scanned by pattern, **not read line by line**. Details in the PR #1719 description.
12. **Tool-set weight and the description budget.** Not a directory rule, but the annotations add about 22.7k characters to `tools/list` (see PR #1719).

## Privacy policy and terms checked against the directories' lists

Read live on 2026-12-10 (source in the separate `storyos-website` checkout, `src/pages/legal/privacy.astro` and `terms.astro`, read only). Both pages say "Last updated: July 2026".

| Required by | Item | Privacy policy says | Verdict |
|---|---|---|---|
| ChatGPT, Claude | Data collected / categories | Workspace data (records, files, documents, comments), account details for authentication and billing, page-view counts | PARTIAL: no list of categories, nothing on connection credentials or OAuth tokens StoryOS stores for connected apps |
| ChatGPT, Claude | Purposes / usage | Running the hosted service, login and billing, cookie-free visit counts | MET |
| ChatGPT, Claude | Recipients / third-party sharing | Only the AI model provider a user configures receives what an agent reads through MCP | PARTIAL: no hosting provider, payment processor or other subprocessor named |
| ChatGPT, Claude | Retention periods | Not stated | GAP |
| ChatGPT | User controls | No access, deletion or export described | GAP |
| Claude | Storage | Self-hosted data stays on the operator's servers; cloud location not stated | PARTIAL |
| ChatGPT | No restricted data (card, health, government ID, credentials) collected | Not addressed | GAP: a statement is needed, and StoryOS does store connection credentials |
| Claude | Contact | Questions go through the project's GitHub repository | PARTIAL: no email address for privacy requests |

| Required by | Terms item | Terms say | Verdict |
|---|---|---|---|
| ChatGPT (terms URL) | Acceptable use | Present | MET |
| Both (good practice; the terms URL is required by ChatGPT) | Termination, liability limit, governing law, contact | Absent | GAP |
| Both | How a user's AI tool reaching the workspace through MCP is treated | Not mentioned | GAP |

The verdicts come from reading the pages, not from legal advice. Closing these gaps is website work in the separate checkout and was not done here.

## Example prompts (Pinewood data only)

Used for both listings. Each is under 128 characters (OpenAI allows three; Claude's portal asks for use cases in prose).

1. `Show me every Pinewood Studio project that is overdue, grouped by client.`
2. `Add a task to the Harbor Cafe rebrand: review logo concepts, due Friday, assigned to me.`
3. `Summarize this week's comments across the Pinewood Studio content calendar.`
4. `Which Pinewood invoices are still unpaid, and how many days late is each?`
5. `Create a content calendar database for a small agency, with a status board.`

Prompts 1, 3 and 4 only read. 2 and 5 write; the reviewer account's workspace is disposable.

## Reviewer test-account guide (Pinewood)

Pinewood Studio is the fake marketing agency whose synthetic data fills the standing local stack (see [pinewood-local-stack.md](../pinewood-local-stack.md)). Every name in it is invented.

**To build (GAP, not done):**

1. On the hosted instance, create a dedicated workspace named `Pinewood Studio (reviewers)` owned by a dedicated reviewer user, loaded from the Pinewood agency template so it has clients, projects, tasks, invoices and a content calendar.
2. The reviewer user signs in with a password the reviewers can use: no MFA, no email or SMS code, no magic link, no private-network access (OpenAI rejects submissions that need these; Claude asks for test access by email when a listing goes to its Verified review). Credentials go in each portal's own reviewer field, never in this repo, a ticket or a chat.
3. Give the user the admin role in that workspace, so every tool is offered, and say so in the notes.
4. Reset the workspace from the template after each review round.

**Connecting a reviewer's client:** add a custom connector pointing at `https://mcp.storyos.dev/mcp`, click Connect, sign in on the StoryOS page, choose **One workspace** (the Pinewood reviewer workspace) and click Allow.

**Exercising every tool (AC4):** a scripted run on a rig is recorded in [tool-run-results.md](tool-run-results.md). To repeat it by hand against the hosted server once PR #1719 is deployed:

1. `npx @modelcontextprotocol/inspector`, transport Streamable HTTP, URL `https://mcp.storyos.dev/mcp`, then complete the OAuth flow in the Auth panel (or paste a personal access token for a reviewer-workspace token).
2. List tools. Confirm the count matches the annotations table and every tool shows a title and read-only or destructive hint.
3. Call each tool once with valid arguments against the Pinewood workspace: all read tools first, then the creating ones, then updates and deletes against records the run itself created. Record per tool: arguments, success or the error text, and whether the error was actionable. Don't run `remove_sample_data` on the demo workspace: it deletes the workspace's sample records for real. **Reviewers: pace your calls.** The API allows 300 requests a minute per credential and answers the rest with 429 Too Many Requests; running every tool in a burst will hit it. The limit is deliberate and is not raised for review. About two to three calls a second stays under it; if a call returns 429, wait a few seconds and repeat it.
4. Inspector builds its form from `tools/list`, which declares `required` on every tool whose argument the server enforces (PR #1719). A tool with no required argument shows none.

## Submit checklists (for Ievgen)

**Claude** (`claude.ai/directory/manage`, paid-plan owner). Ievgen's steps: create the reviewer account and workspace; decide whether the privacy and terms gaps are closed first; confirm PR #1719 is deployed; Submit new, MCP connector, paste `https://mcp.storyos.dev/mcp`, fill the steps from [claude-connectors-directory.md](claude-connectors-directory.md) with support contact `hello@storyos.dev`, tick the Inspector confirmation (after re-running against the hosted server) and the seven policy acknowledgments, submit, and answer the reviewer's test-access email.

**ChatGPT** (OpenAI Developer Platform). Ievgen's steps: verify the OpenAI organization; create the reviewer account; record the demo; obtain the domain-verification token and have the file served; build the plugin ZIP from [chatgpt-app-directory.md](chatgpt-app-directory.md); enter reviewer credentials, three example prompts, five positive and three negative test cases and the demo URL in Review details; submit, then publish after approval.

Mark ticket #1413 Done when both submissions are in, and track review outcomes in comments. Companion documentation and website tasks are tracked separately by their owners.

## Sources (read 2026-12-10)

- Claude pre-submission checklist and review criteria: <https://claude.com/docs/connectors/building/review-criteria>
- Claude directory overview (who can submit, review process): <https://claude.com/docs/directory/publish.md>
- Claude submission portal steps: <https://claude.com/docs/connectors/building/submission>
- Claude directory terms and policy: <https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms>, <https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy>
- OpenAI plugin guidelines (the current name for the ChatGPT directory's submission rules): <https://developers.openai.com/apps-sdk/app-submission-guidelines>
- OpenAI submission checklist: <https://developers.openai.com/apps-sdk/deploy/submission>
