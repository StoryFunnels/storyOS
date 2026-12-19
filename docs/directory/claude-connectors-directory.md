# Claude Connectors Directory: submission (ticket #1413)

Not submitted. Portal: <https://claude.ai/directory/manage>, Submit new, **MCP connector**. Who can submit (read 2026-12-10 at <https://claude.com/docs/directory/publish.md>): Pro, Max, Ultra, Team or Enterprise; free accounts cannot. On Pro, Max and Ultra you submit from your own account; on Team and Enterprise an Owner submits (an Enterprise Owner can grant the Directory permission through a custom role). The listing belongs to the organization you submit from. Anthropic's page also suggests submitting a plugin bundle alongside the connector so skills teach Claude to use it; not planned here.

Sources: [review criteria](https://claude.com/docs/connectors/building/review-criteria), [submission steps](https://claude.com/docs/connectors/building/submission). Escalations: `mcp-review@anthropic.com` (per the submission page).

## Requirements and where StoryOS stands

| Requirement (Claude's wording, paraphrased) | Status |
|---|---|
| Remote server reachable over `https://` | MET: `https://mcp.storyos.dev/mcp` |
| OAuth 2.0 if tools act on a user's account | MET: discovery + dynamic client registration; see the shared table in [README.md](README.md) |
| Every tool has a `title` and the applicable `readOnlyHint` or `destructiveHint`; the portal flags tools missing them | MET after PR #1719 is deployed |
| Read and write operations in separate tools (a tool mixing safe and unsafe HTTP methods is rejected) | MET by design. The scan for this ticket found no tool with a free-form method or path parameter |
| Freeform-query tools must name their target API in the description | NOT APPLICABLE: all 219 listed descriptions were read on 2026-12-10 and none takes a free-form query, method or path against another API |
| Tool names at most 64 characters | MET (longest is 38) |
| Descriptions narrow and accurate; must not tell Claude how to behave, call other products, or fetch instructions from outside | MET after PR #1719: every listed title and description was read and every parameter text scanned; `run_skill` was reworded to run only when the person asked, and a guard test now fails on instruction patterns. The long notes behind `get_started` were scanned by pattern, not read line by line |
| Tools return successful responses on valid input; errors are specific, not "Bad Request" | PARTLY OBSERVED: in the rig run 70 of 99 read tools succeeded and the other 29 refused with a message naming the missing argument or the missing item; 20 write tools were exercised ([tool-run-results.md](tool-run-results.md)). The remaining 100 write tools were not called |
| Responses reasonably sized | UNCONFIRMED: list and query tools paginate (the read calls used a limit of 5), but response sizes were not measured per tool. Anthropic's checklist gives no number to measure against |
| Calls own first-party API; domain matches service | MET |
| No money transfer, no AI image/video/audio generation | MET |
| Public documentation by publish date | MET: `https://docs.storyos.dev/mcp/oauth/` and the MCP guides |
| Privacy policy URL | GAP: the page exists and was read; it lacks retention, storage location, named subprocessors and a contact address (README, "Privacy policy and terms checked") |
| Support contact | `hello@storyos.dev` (decided) |
| Tested with MCP Inspector or as a custom connector, every tool | DONE on a rig with a scripted client, not the Inspector UI and not the hosted server ([tool-run-results.md](tool-run-results.md)); re-run on the hosted server before ticking the portal's confirmation |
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
  > Sign in with your StoryOS account and choose one workspace or all of them. Claude can only see and change what you can. Tools that only read are marked read-only, and tools that delete or overwrite are marked destructive, so Claude asks before it changes or removes anything. Rules set by your workspace admin, such as approvals for outward actions like email or posting, still apply to anything Claude triggers. The one tool that emails people outside your workspace, `request_signature` (asking someone to sign a record), is marked as reaching outside StoryOS; Claude can never sign, enter a code or decline for anyone.
  >
  > Works on the cloud instance (storyos.dev) and on self-hosted StoryOS. You need a StoryOS account; there is a free plan.

- Categories (1 to 5): Productivity, Project management, Knowledge and documents. UNCONFIRMED and cannot be confirmed without the portal: the category list is only shown to a logged-in submitter, and no public page lists it; pick the closest names it offers.
- Documentation URL: `https://docs.storyos.dev/mcp/oauth/`
- Privacy policy URL: `https://storyos.dev/legal/privacy/` (after the gaps in README are closed)
- Support contact: `hello@storyos.dev`
- Icon: `apps/web/public/icon-512.png` (512x512 PNG) or `apps/web/public/brand/mark.svg` (square SVG); the pages read state no icon size rule
- URL slug: `storyos` (permanent once published; Ievgen's decision)

**4. Use cases.** Primary: (a) query and summarize workspace records; (b) create and update records and comments; (c) set up a workspace from a goal or template. Before connecting: a StoryOS account (free plan works) and a workspace. Reads and writes: **both**.

**5. Company.** Company name, website `https://storyos.dev`, primary contact for review updates: Ievgen to fill.

**6. Authentication.** Required. Method: OAuth 2.0 with dynamic client registration (no Anthropic-held client needed). Redirect handling follows the client's registration.

**7. Data handling.** Own first-party API. Personal health data: no. Sponsored content: no.

**8. Test and launch.** Tick the confirmation only after the Inspector run (README). Reviewer credentials by email only. Don't run `remove_sample_data` on the demo workspace: it deletes the workspace's sample records for real. Tell the reviewer the API allows 300 requests a minute per credential (429 beyond it) and to pace calls.

**9. Compliance.** Seven acknowledgments (directory guidelines, first-party APIs, financial transactions, AI media generation, prompt injection, conversation data collection, public documentation). StoryOS facts that bear on each: first-party API only; no money movement; no media generation; the server does not read conversation data beyond tool arguments (UNCONFIRMED by an audit; a person should confirm before ticking).

## Two-line submit checklist

Ievgen's steps:

1. PR #1719 deployed; reviewer workspace and account created (his); every-tool run repeated on the hosted server; privacy and terms gaps decided.
2. Portal: connection, listing text above, OAuth, tick test confirmation and the seven acknowledgments, submit; then watch for the reviewer's email. Review time is not fixed (<https://claude.com/docs/directory/publish.md>); status shows in the portal.
