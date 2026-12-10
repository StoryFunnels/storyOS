# Claude Connectors Directory: submission (ticket #1413)

Not submitted. Portal: <https://claude.ai/directory/manage>, Submit new, **MCP connector**. Who can submit: anyone on a paid Claude plan (role and organization rules: <https://claude.com/docs/directory/publish.md#confirm-you-can-submit-to-the-directory>, not read in this pass: UNCONFIRMED).

Sources: [review criteria](https://claude.com/docs/connectors/building/review-criteria), [submission steps](https://claude.com/docs/connectors/building/submission). Escalations: `mcp-review@anthropic.com` (per the submission page).

## Requirements and where StoryOS stands

| Requirement (Claude's wording, paraphrased) | Status |
|---|---|
| Remote server reachable over `https://` | MET: `https://mcp.storyos.dev/mcp` |
| OAuth 2.0 if tools act on a user's account | MET: discovery + dynamic client registration; see the shared table in [README.md](README.md) |
| Every tool has a `title` and the applicable `readOnlyHint` or `destructiveHint`; the portal flags tools missing them | MET after PR #1719 is deployed |
| Read and write operations in separate tools (a tool mixing safe and unsafe HTTP methods is rejected) | MET by design. The scan for this ticket found no tool with a free-form method or path parameter |
| Freeform-query tools must name their target API in the description | NOT APPLICABLE as far as checked: tools call fixed endpoints. Not exhaustively read: UNCONFIRMED |
| Tool names at most 64 characters | MET (longest is 38) |
| Descriptions narrow and accurate; must not tell Claude how to behave, call other products, or fetch instructions from outside | UNCONFIRMED. Descriptions were written for models and are long; a read-through against this rule is NOT DONE |
| Tools return successful responses on valid input; errors are specific, not "Bad Request" | UNCONFIRMED across all tools. Argument errors name the bad key and list the valid ones (tested), other tools not exhaustively checked |
| Responses reasonably sized | UNCONFIRMED: list and query tools paginate; no per-tool size audit was done |
| Calls own first-party API; domain matches service | MET |
| No money transfer, no AI image/video/audio generation | MET |
| Public documentation by publish date | MET: `https://docs.storyos.dev/mcp/oauth/` and the MCP guides |
| Privacy policy URL | GAP to check: URL exists, contents UNCONFIRMED against the policy topics (data collected, usage and storage, third-party sharing, retention, contact) |
| Support contact | GAP: decide the address (see README) |
| Tested with MCP Inspector or as a custom connector, every tool | NOT DONE (README, "Exercising every tool") |
| Test access for Verified review: a reviewer emails and asks | Needs the Pinewood reviewer account (README). Never put credentials in the portal |
| Directory terms and policy acknowledged | Ievgen accepts in the portal. Terms: <https://support.claude.com/en/articles/13145338-anthropic-software-directory-terms> |

Labels: a submission is scanned automatically and by default listed as **Community**; Anthropic may escalate a useful one to **Verified** review, where a reviewer runs every tool. Nothing to do to opt in; be ready for the test-access email.

## Portal answers, step by step

The limits are from the submission page; the copy below fits them (checked by counting).

**1. Connection.** URL `https://mcp.storyos.dev/mcp`. Users connect to the same URL (do not choose "different URLs", which would only publish at Verified).

**2. Tools.** Synced from the server; every tool should show a title and a hint. If any are flagged, the deployment is older than PR #1719.

**3. Listing.**

- Name (max 100): `StoryOS`
- One-liner (max 200): `Read and update your StoryOS workspace from Claude: records, documents, comments, approvals and agents, with your own permissions.`
- Description (max 2,000):

  > StoryOS is a workspace where a team's work lives in databases, documents and agent runs. This connector lets Claude work inside your StoryOS workspace as you, with exactly the access your account has.
  >
  > Ask Claude to find and summarize records, create and update them, add comments, move work between statuses, read and edit documents, review pending approvals, and check what your agents have done. Claude can also build structure: propose a schema from a plain-language goal, create databases and fields, and apply a starter template such as a content calendar.
  >
  > Sign in with your StoryOS account and choose one workspace or all of them. Claude can only see and change what you can. Tools that only read are marked read-only, and tools that delete or overwrite are marked destructive, so Claude asks before it changes or removes anything. Rules set by your workspace admin, such as approvals for outward actions like email or posting, still apply to anything Claude triggers.
  >
  > Works on the cloud instance (storyos.dev) and on self-hosted StoryOS. You need a StoryOS account; there is a free plan.

- Categories (1 to 5): Productivity, Project management, Knowledge and documents. UNCONFIRMED: the portal's actual category list was not visible without logging in; pick the closest names it offers.
- Documentation URL: `https://docs.storyos.dev/mcp/oauth/`
- Privacy policy URL: `https://storyos.dev/legal/privacy/` (after the contents check in README)
- Support contact: to be decided (README gap 4)
- Icon: `apps/web/public/brand/mark.svg` (size rules UNCONFIRMED)
- URL slug: `storyos` (permanent once published; Ievgen's decision)

**4. Use cases.** Primary: (a) query and summarize workspace records; (b) create and update records and comments; (c) set up a workspace from a goal or template. Before connecting: a StoryOS account (free plan works) and a workspace. Reads and writes: **both**.

**5. Company.** Company name, website `https://storyos.dev`, primary contact for review updates: Ievgen to fill.

**6. Authentication.** Required. Method: OAuth 2.0 with dynamic client registration (no Anthropic-held client needed). Redirect handling follows the client's registration.

**7. Data handling.** Own first-party API. Personal health data: no. Sponsored content: no.

**8. Test and launch.** Tick the confirmation only after the Inspector run (README). Reviewer credentials by email only.

**9. Compliance.** Seven acknowledgments (directory guidelines, first-party APIs, financial transactions, AI media generation, prompt injection, conversation data collection, public documentation). StoryOS facts that bear on each: first-party API only; no money movement; no media generation; the server does not read conversation data beyond tool arguments (UNCONFIRMED by an audit; a person should confirm before ticking).

## Two-line submit checklist

1. PR #1719 deployed; reviewer workspace and account ready; Inspector table saved; privacy page checked.
2. Portal: connection, listing text above, OAuth, tick test confirmation and the seven acknowledgments, submit; then watch for the reviewer's email.
