# Directory submission pack (ticket #1413)

Everything needed to list StoryOS in **Claude's Connectors Directory** and **ChatGPT's directory**, prepared up to the submit button. Nothing here has been submitted or published. Submitting is Ievgen's step: it needs a paid-plan owner login on Claude and a verified organization on OpenAI, and publishing needs his yes.

| File | What it is |
|---|---|
| [claude-connectors-directory.md](claude-connectors-directory.md) | Requirements, what StoryOS already meets, gaps, listing copy and portal answers for Claude |
| [chatgpt-app-directory.md](chatgpt-app-directory.md) | The same for ChatGPT |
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
| Public website, privacy policy and terms | MET (content UNCONFIRMED against the requirements) | `https://storyos.dev/legal/privacy/` and `https://storyos.dev/legal/terms/` answer 200; see the gap on contents |
| Security contact | MET | `security@storyos.dev` on the website; `https://storyos.dev/security/` |
| Public documentation of the connector | MET | `https://docs.storyos.dev` MCP pages (OAuth connect guide, tools guide); in the repo `apps/docs/src/content/docs/mcp/oauth.md` |
| Official MCP Registry listing | MET | `dev.storyos/storyos` (see `server.json`) |
| First-party API only | MET | The server calls StoryOS's own API; domain `mcp.storyos.dev` matches the service |
| No money movement, no AI media generation | MET | Neither exists as a tool |

## Gaps, in the order they block a submission

1. **Annotations are not deployed.** PR #1719 adds them; the directories scan the hosted server, so the listing cannot pass until that is merged and deployed. Ievgen's call, not this pack's.
2. **A reviewer account with Pinewood data.** Both directories test with a login. See [the reviewer guide](#reviewer-test-account-guide-pinewood). The account and workspace do not exist yet. GAP, needs Ievgen to create (or approve creating) it; no credentials are in this repo and none may be.
3. **Privacy policy contents.** ChatGPT requires data categories, purposes, recipient categories, retention periods and user controls; Claude says a missing or incomplete policy is an immediate rejection (stated for local connectors; whether it is applied the same way to remote ones is UNCONFIRMED, so assume yes). A text search of the website's privacy page source found no mention of retention or deletion. GAP until someone reads the page against that list. The page lives in the separate website checkout, not this repo.
4. **Support contact.** `hello@storyos.dev` is the only general address on the site. Both directories want a support contact users can reach. Decision for Ievgen: use `hello@storyos.dev` or open a `support@` address.
5. **Logo and icon files.** The repo has `apps/web/public/brand/mark.svg`, `logo.svg` and PNGs, and `icon-512.png`. Not yet checked against either directory's size rules (OpenAI: square, at least 48x48, PNG/JPEG/WebP/SVG, at most 5 MiB). Claude's icon size rules were not on the pages read: UNCONFIRMED.
6. **MCP Inspector run, every tool, recorded.** Ticket AC4. NOT DONE. Claude's portal asks you to confirm it; OpenAI needs five positive test cases run against the reviewer account. Steps are in the reviewer guide.
7. **Demo recording URL** (OpenAI requires one for MCP review). Does not exist.
8. **OpenAI domain verification file** at `https://mcp.storyos.dev/.well-known/openai-apps-challenge`, token supplied by OpenAI at submission time. The MCP server does not serve it today. GAP, small code or proxy change after the token is issued.
9. **OpenAI organization verification** in the OpenAI Platform Dashboard. Ievgen's.
10. **Screenshots.** Required by Claude only for an MCP App (carousel); StoryOS is a plain MCP connector, so not needed there. For OpenAI, screenshot requirements were not on the pages read: UNCONFIRMED. Evidence screenshots must come from the fake Pinewood data only.
11. **Tool descriptions as policy surface.** Both reviews read descriptions and reject ones that tell the model how to behave, call other products, or pull instructions from outside. The descriptions are long and instruction-heavy by design (they point at `get_started`). A read-through of the customer set against the Claude rules was not done in this pass: NOT VERIFIED.
12. **Tool-set weight and the description budget.** Not a directory rule, but the annotations add about 22.7k characters to `tools/list` (see PR #1719).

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

**Exercising every tool with MCP Inspector (AC4, to run before submitting):**

1. `npx @modelcontextprotocol/inspector`, transport Streamable HTTP, URL `https://mcp.storyos.dev/mcp`, then complete the OAuth flow in the Auth panel (or paste a personal access token for a reviewer-workspace token).
2. List tools. Confirm the count matches the annotations table and every tool shows a title and read-only or destructive hint.
3. Call each tool once with valid arguments against the Pinewood workspace: all read tools first, then the creating ones, then updates and deletes against records the run itself created. Record per tool: arguments, success or the error text, and whether the error was actionable.
4. Save the table as `docs/directory/inspector-run.md` in a follow-up PR. Not done here, because it needs the reviewer workspace and a running deployment with PR #1719.

## Submit checklists (for Ievgen)

**Claude** (`claude.ai/directory/manage`, paid-plan owner): confirm PR #1719 is deployed and the reviewer account exists, then Submit new, MCP connector, paste `https://mcp.storyos.dev/mcp`, fill the steps from [claude-connectors-directory.md](claude-connectors-directory.md), tick the Inspector confirmation and the seven policy acknowledgments, submit.

**ChatGPT** (OpenAI Developer Platform, verified organization): confirm the same, build the plugin ZIP from [chatgpt-app-directory.md](chatgpt-app-directory.md), serve the domain-verification token, enter reviewer credentials, three example prompts, five positive and three negative test cases and the demo recording in Review details, submit, then publish after approval.

Mark ticket #1413 Done when both submissions are in, and track review outcomes in comments.

## Sources (read 2026-12-10)

- Claude pre-submission checklist and review criteria: <https://claude.com/docs/connectors/building/review-criteria>
- Claude submission portal steps: <https://claude.com/docs/connectors/building/submission>
- Claude directory terms and policy: <https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms>, <https://support.claude.com/en/articles/13145358-anthropic-software-directory-policy>
- OpenAI plugin guidelines (the current name for the ChatGPT directory's submission rules): <https://developers.openai.com/apps-sdk/app-submission-guidelines>
- OpenAI submission checklist: <https://developers.openai.com/apps-sdk/deploy/submission>
