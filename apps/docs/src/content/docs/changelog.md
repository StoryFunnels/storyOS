---
title: Changelog
description: What changed in StoryOS, week by week, newest first, with a link to the page that explains each change.
---

What changed in StoryOS, week by week, newest first. Each line links to the docs page that explains
the change, and each docs change that documents a shipped change adds its line here. The date is the
day the change reached the product.

## Week of 21 December 2026

- **23 Dec** — An agent can have a **contract** over the API and MCP: a signed snapshot of its role, where it works, its budget, what it asks first and its personality, with every version kept and who signed it. A change that gives the agent more waits until the owner or an admin signs it; a change that gives it less takes effect at once. Agents that exist today run as before. [How a contract works](/guides/runner/#the-contract-an-owner-signs) · [MCP tools](/mcp/tools/)
- **23 Dec** — An agent can have a **personality** and an avatar over the API and MCP: three dials, a voice, Always and Never lines and good and bad examples, handed to every run (a Runner's or StoryOS's own) as one block in the same place. Only the agent's manager or an admin can change it, never an agent. [How an agent sounds](/guides/runner/#how-an-agent-sounds-its-personality) · [MCP tools](/mcp/tools/)
- **23 Dec** — **Stop** a running agent: **Cancel** while it is queued, **Stop** once a Runner has started it, from the record or the agent's page, for anyone who can edit the record, the agent's manager and admins. What it already changed stays. A connected AI can do the same with `stop_agent_run`. [Stopping a run](/guides/runner/#stopping-a-run)
- **23 Dec** — Each agent run records the model and an estimated cost, and a connected AI or the API can read totals by agent, model and week. No screen for it yet. [Usage and estimated cost](/guides/runner/#usage-and-estimated-cost)
- **23 Dec** — **Time off** has a **Team** timeline beside the month calendar: a row per person and a column per day, read only. [The team timeline](/guides/time-off/#the-team-timeline)
- **23 Dec** — **Time off**: approvers get a **Decided** tab of the requests they approved or declined, and people see their own **Approved** requests. A connected AI reads it with `time_off_requests` `action: decided`. [Decided](/guides/time-off/#approvals)
- **23 Dec** — **GitHub** says **Working** only when the sync is. **Sync status** shows the last event, the last sync, the pull requests written and, for each repository, why it was skipped or failed. A refused issues call no longer stops a repository's pull requests. [Sync status](/guides/github/#sync-status)
- **23 Dec** — A **Linear** import copies the images in descriptions, comments and project documents into StoryOS as it goes, and the cut-over screen tells an admin how many descriptions and comments still hold images that live in Linear. [Copying Linear-hosted images](/guides/migrate-from-linear/#copying-linear-hosted-images-into-storyos)
- **23 Dec** — MCP: `get_record` can return the description and newest comments in the same call, `query_records` can return only the fields you name, long relation lists are cut with their exact total, and `count_records_grouped` names its groups and can group by when a record was created or updated. [MCP tools](/mcp/tools/)
- **23 Dec** — A mention written through a connected AI reaches the person's **Waiting** list. [Mentions and notifications](/concepts/mentions-and-notifications/)
- **23 Dec** — The audit log keeps one entry for a person's editing sitting on a description instead of one per autosave. [Record history](/concepts/record-history/)
- **23 Dec** — **Stripe** is a source: connect with a read-only restricted key, choose what to bring in, and customers, subscriptions, invoices, payments and refunds arrive as linked databases that refresh on a schedule you can change in the Sources dialog. Customers can be matched onto the ones you already have, and an admin can **Replace key** without losing the sources. [Stripe](/guides/stripe/) · [Replace the key](/guides/stripe/#replace-the-key)
- **23 Dec** — Copying the link to a document in your **Personal** space now says only you can open it and offers to move it to a shared space first. A link someone can't open suggests asking the sender. [Sending a link to a personal document](/concepts/personal-space/#sending-a-link-to-a-personal-document)
- **23 Dec** — When one GitHub App installation is connected in several workspaces, an event for a repository only a later workspace watches now reaches that workspace too. [Several workspaces](/guides/github/#one-github-app-installation-in-several-workspaces)
- **23 Dec** — An admin can copy the images still held in Linear into StoryOS with an API call, before the team leaves Linear. No button yet. [Copying Linear-hosted images](/guides/migrate-from-linear/#copying-linear-hosted-images-into-storyos)
- **23 Dec** — Filtering by identifier (`ISSUE-5921`) now finds every record of a database with an identifier prefix, including the ones created in StoryOS after a Linear cut-over, in the app, over the API and over MCP. [Filter by identifier](/concepts/record-identifiers/#filter-by-identifier)
- **21 Dec** — **Teams** can be created, renamed and deleted in **Settings → Teams**, with no API call. Deleting asks first and says how many people lose access and to how many spaces. [Teams](/guides/teams/#make-and-manage-a-team)
- **21 Dec** — Time off: teammates see each other's real kind of leave, a sick day as sick, instead of "Away". Balances, approvers and notes stay private. [Time off](/guides/time-off/#what-your-teammates-see)
- **21 Dec** — Time off: press **Subscribe** in the Time off header for a private calendar address (Google Calendar, Apple Calendar, Outlook), and an admin can switch on a morning **Who's out** message in Time off settings. [Calendar feed](/guides/time-off/#the-calendar-feed)
- **21 Dec** — **Sign requests** in the app: from a record's ⋯ menu choose **Request signatures…**, name the signers, and they get a link and an emailed code, sign in their browser, and everyone gets a sealed PDF. [Ask someone to sign](/guides/sign-requests/)
- **21 Dec** — A connected AI can ask people to sign a record, remind them, revoke the request and read who has signed, but it can never sign for anyone. [Sign requests](/concepts/sign-requests/#asking-for-a-signature-from-an-ai) · [MCP tools](/mcp/tools/)

## Week of 14 December 2026

- **17 Dec** — **Teams**: an admin shares a restricted space or database with a team at a level, instead of person by person. A person gets the highest of what they have, their teams' levels and their own; an exception can lower it or remove it, a space made by a team member goes to that member's teams at Can edit, and there is an access matrix, a page per person, invites with teams and MCP tools. [Teams](/guides/teams/)
- **17 Dec** — Time off is set person by person: an admin opens **Settings → Members**, a person's **Time off** tab, and sets their holidays (Ukraine, United States or Philippines presets, plus single days), allowance, working days, carry-over and extra days, or sets a workspace default; the calendar card gains a leave **Type** and **Full day / Morning / Afternoon**, and holidays are drawn hatched and not counted. [Terms](/guides/time-off/#terms-set-by-an-admin-person-by-person)

## Week of 7 December 2026

- **10 Dec** — Time off is part of the workspace: while it is on, a read-only **Time off** database beside **Members** holds one record per vacation and per day off, each linked to the person's **Members** record, with Table, Calendar and Timeline views. An admin is offered Time off once, and a connected AI can switch it on with `update_workspace` `time_off`. [The Time off database](/guides/time-off/#the-time-off-database)
- **8 Dec** — **Time off**, a team calendar of who is away: each member marks their own vacation and days off, 24 days a year that carry over, no approvals. An admin turns it on in **Settings → General**. [Time off](/guides/time-off/)

## Week of 9 November 2026

- **9 Dec** — A Linear issue whose number is already held by another record (made in StoryOS, or in the trash) is left out of the import and listed with the record that holds its number on the Last run line, instead of stopping the whole team's sync. The list is kept between runs, and the issue's comments and attachments are left out with it. The holder is never changed. [Numbers and identifiers](/guides/migrate-from-linear/#numbers-and-identifiers)
- **5 Dec** — Signing up from an invitation now creates a verified account, so the person joins the workspace straight away. If an account is not verified yet, the Join screen says to verify the email and offers a button to send a new verification email, instead of a generic error. [What the person you invite sees](/settings/workspace/#what-the-person-you-invite-sees)
- **3 Dec** — In **Buttons & automations**, a rule that needs a new owner shows the flag and its reason, with a **Take over** button for people who can build automations on that database. A switched-off rule stays off after you take it over. [Taking a rule over](/concepts/automations/#taking-a-rule-over)
- **30 Nov** — The Linear **Import** button no longer fails after 100 seconds on a big import: it starts the run, shows its progress and result, and keeps following it if you reload. [How to run it](/guides/migrate-from-linear/#how-to-run-it)
- **28 Nov** — A Linear import lets you choose the scope (open issues plus those closed in the last 90 days by default, or everything) and whether to import each issue's change history, which is now off by default. [What an import brings over](/guides/migrate-from-linear/#what-an-import-brings-over)
- **27 Nov** — Retention is longer. The audit log keeps record events Free 30 days, Pro 1 year, Business 3 years and Enterprise forever, deleted by a daily job and not before 27 December 2026. Record version history (restore) has plan limits of Free 14 days, Pro 270 days, Business 2 years and Enterprise 5 years, and Free now captures history (it had none before). Versions older than the limit are hidden, can no longer be restored and are deleted by a daily job, also not before 27 December 2026. [How long it's kept](/concepts/record-history/#how-long-its-kept)
- **27 Nov** — The Linear import keeps Linear's own **dates** (created, updated, started, completed, due) and **state history**, matches **assignees and comment authors to members by email**, numbers a fresh import with Linear's own issue numbers, and imports **private teams** into restricted spaces. [People](/guides/migrate-from-linear/#people), [Private teams](/guides/migrate-from-linear/#private-teams)
- **27 Nov** — A pull request now links by **identifier** (branch `feat/issue-5201`, or `ISSUE-5201` in its title or description), and each repository has its **own link database**, so a `story-3` branch on one repository can never move a record in another's. [Branch names and pull request linking](/guides/github/#branch-names-and-pull-request-linking)
- **26 Nov** — A database can carry an **identifier prefix** such as `ISSUE`, so record 5201 is also `ISSUE-5201`: shown in the record header, on every record payload (`identifier`), openable at `/w/{workspace}/i/ISSUE-5201`, `GET .../records/by-identifier/{identifier}` and MCP `get_record` with `identifier`, set by an admin only. An import can write a record at the number its source gave it. [Record identifiers](/concepts/record-identifiers/)
- **27 Oct** — A scheduled Linear sync reads only the issues and comments Linear changed since the last success, with a full read at least once a day. [Keeping it in sync](/guides/migrate-from-linear/#keeping-it-in-sync)
- **24 Oct** — Connecting the GitHub App only links an installation the connecting GitHub account can reach, and the link GitHub returns to works once, for the person who started it. [Connecting](/guides/github/#connecting)
- **24 Oct** — Preview on the Linear page answers at once while a sync is running, and asks you to try again when it finishes, instead of waiting behind it. [How to run it](/guides/migrate-from-linear/#how-to-run-it)
- **26 Nov** — Plan & billing on StoryOS Cloud says admins get one notification and email at 80% of the month's automation runs. [Plan & billing](/settings/workspace/#plan--billing)
- **26 Nov** — You can take over an automation rule: `POST .../automations/{id}/take-over` and the MCP tool `take_over_automation` make you its owner, with the access it would take to create the rule, and clear its "needs a new owner" flag. That flag now reads the owner's access right now instead of the last run, so it shows on a switched-off rule and on one that has not fired since the owner lost access. The take-over is recorded in the audit log as `automation.taken_over`. [Taking a rule over](/concepts/automations/#taking-a-rule-over)
- **26 Nov** — Every automation action now checks its rule owner's access each time it runs, not only when the rule is saved. If the owner left, was demoted or lost the database, the action is refused with a message naming the person (never a record title), and a rule that needs a new owner is flagged with the reason, with a notice to the workspace's admins at its first refused run. No automation action runs on a system database. [Who a rule runs for](/concepts/automations/#who-a-rule-runs-for-and-where-it-may-write)
- **26 Nov** — The audit log keeps record events for a time set by the plan (Free 7 days, Pro 30, Business 30, Enterprise 90); a self-hosted instance keeps everything unless `ACTIVITY_EVENTS_RETENTION_DAYS` is set, and the audit log list returns `retention_days`. [How long the audit log keeps record events](/concepts/record-history/#how-long-the-audit-log-keeps-record-events)
- **26 Nov** — The web app serves an enforced Content-Security-Policy with a fresh script nonce on every page; `CSP_MODE=report-only` turns it back into reporting, and violations go to `/csp-report`. [Security headers](/self-hosting/configuration/#security-headers)
- **26 Nov** — **New** on a filtered view fills in what the filter requires so the record lands inside it, the API create takes `view_id` and returns `view_match`, MCP `create_record` takes `view`, and the web app shows a toast when the record still lands outside. [New on a filtered view](/concepts/views/#new-on-a-filtered-view)
- **26 Nov** — A sum, average, minimum or maximum rollup draws its number in the format of the field it aggregates, such as currency or percent, unless the rollup sets its own. [A rollup shows the format of the field it sums](/concepts/lookups-and-rollups/#a-rollup-shows-the-format-of-the-field-it-sums)
- **26 Nov** — An automation rule can **Attach a PDF**: it makes a PDF of the record, or of the one record it links to, using the rule owner's access checked on every run, and attaches it to a file field. Without a PDF renderer the rule cannot be switched on. [Attaching a PDF](/concepts/automations/#attaching-a-pdf)
- **25 Nov** — An agent's **Target databases** entry binds a user database by name only when exactly one database carries it (the agent's own target spaces first); a system database such as Members needs its id, and an ambiguous name shows as unresolved. [How a database name is read](/guides/runner/#where-an-agent-works-databases-and-whole-spaces)
- **25 Nov** — An agent trigger can carry a condition, so a record that does not match wakes nothing and the skip is listed; the Lead Follow-up pack uses it for Do Not Contact. [Trigger conditions](/concepts/agent-runs/#trigger-conditions)
- **25 Nov** — An agent can no longer change an existing agent's Target databases or scopes, as it already could not change Target spaces, Tools, Model or budget. [Where an agent works](/guides/runner/#where-an-agent-works-databases-and-whole-spaces)
- **25 Nov** — An admin no longer sees or restores a member's deleted personal space in Settings → Trash. [Deleting a database, view or space](/concepts/workspaces-spaces-databases/#deleting-a-database-view-or-space)
- **25 Nov** — A guest who asks the API for a personal access token is refused with a 403, matching the app. [Authentication](/api/authentication/)
- **25 Nov** — The API container runs as the `node` user and fixes the ownership of an older attachments volume on first start. [Attachments](/self-hosting/attachments/)

- **25 Nov** — Settings shows **N connected** beside **Runners**, in the warning colour when a Runner is offline or at its limit. [See your Runners](/guides/adding-and-removing-a-runner/#see-your-runners)
- **25 Nov** — The catch-up confirmation names the first five waiting records, and the agent's **Runs** list shows each waiting record as a **Not started** row. [Starting an agent on records already waiting](/guides/runner/#starting-an-agent-on-records-already-waiting)
- **25 Nov** — The delete-field confirmation counts a relation by its links, says nothing is lost for a formula, lookup or rollup, and says "at least" when some records are hidden from you. [Field lifecycle](/concepts/databases-and-fields/#field-lifecycle)
- **25 Nov** — A built-in Shop OS pack: customers, products, orders and order lines, an order board by status, an Unpaid Orders view, and a drafter agent that installs switched off. [The Shop OS pack](/guides/shop-os-pack/)
- **15 Nov** — The record page's Activity, Comments and About sit under the fields on a window narrower than 900px, Activity reads as "set", "cleared" and "changed" sentences, and a half-typed comment is kept per record. [The record page](/concepts/databases-and-fields/#the-record-page)
- **15 Nov** — My Work gathers finished rows under a closed **Done · N** group, writes the space on two databases that share a name, and says **Not recorded** when it has no record of who assigned you. [My Work: what is waiting on you](/concepts/mentions-and-notifications/#my-work-what-is-waiting-on-you)
- **13 Nov** — An approval that an automation rule asked for names the rule, in the approvals list and in My Work, and the API carries `rule_id`, `rule_name` and `rule_label`. [How the Inbox names a rule's request](/concepts/approval-gates/#how-the-inbox-names-a-rules-request)
- **15 Nov** — Display holds the **Columns** list with **Show all** and **Hide all**, row height reads **Compact**, **Default** or **Tall**, and the title column is always on. [Hiding columns](/concepts/views/#hiding-columns)
- **15 Nov** — Home always shows **Review** (approvals waiting), shows **Automation runs** once there is an agent, and opens with a greeting and today's date. [The workspace home](/concepts/workspaces-spaces-databases/#the-workspace-home)
- **13 Nov** — **New space**, **From template** and **New group** are in one **+** menu beside **Spaces**; agent runs, triggers and Members leave the sidebar tree. [The rail and the panel](/concepts/organising-the-sidebar/#the-rail-and-the-panel)
- **13 Nov** — An agent's page says what wakes it and where it works, for admins. [What the agent's page says](/guides/hiring-an-agent/#what-the-agents-page-says)
- **15 Nov** — A provider the server operator must set up says **Set up by the server operator**, and API tokens and Webhooks keep their how-to text in a closed section at the bottom. [Settings: Connections](/settings/connections/)
- **23 Nov** — A new record starts at the first option of a state field when that field is a select whose every option has a state category, as the built-in packs declare theirs, so a pack's tasks, pages, deals, leads and issues no longer start with an empty State or Status. [Default values](/concepts/databases-and-fields/#default-values)
- **23 Nov** — Adding a card, a row or a record from a view makes a record with no title and puts the cursor in it, instead of saving the word "Untitled" as the title. [The record page](/concepts/databases-and-fields/#the-record-page)
- **11 Nov** — **New** on a database gets an arrow that lists its record templates; choosing one makes the record from it, a record's menu has **Save as template**, and **Manage templates...** renames or deletes them. [Record templates](/concepts/databases-and-fields/#record-templates)
- **16 Nov** — A long field name wraps in full on the record page, and where it is still shortened, in table headers, menus and pickers, pointing at it shows the whole name. [The record page](/concepts/databases-and-fields/#the-record-page)
- **13 Nov** — Every `records/:rec/...` API route takes a record's public number as well as its uuid, looked up inside the database in the path. [API conventions](/api/conventions/#resource-layout)
- **13 Nov** — The self-hosting quickstart sets `CONNECTIONS_MASTER_KEY` and defaults `API_URL` and `WEB_URL` to `http://localhost`, so first sign-up works on port 80. [Self-hosting overview](/self-hosting/overview/#quickstart)
- **15 Nov** — `get_field_usage` counts relation fields by their links instead of reporting 0, and says when the count is incomplete for you. [MCP tools](/mcp/tools/)
- **16 Nov** — A rollup filter on linked records no longer breaks listing the database; a filter the database cannot run is refused when you save the rollup. [A rollup filter is checked when you save it](/concepts/lookups-and-rollups/#a-rollup-filter-is-checked-when-you-save-it)
- **23 Nov** — A personal access token bound to a space opens that space's user databases only. A system database such as Members is covered only when the token's `database_ids` lists it. [Binding a token to specific spaces or databases](/api/authentication/#binding-a-token-to-specific-spaces-or-databases)
- **18 Nov** — The Runners list says how many of your Runners are connected, offline and at their limit, from one definition of connected. [Adding and removing a Runner](/guides/adding-and-removing-a-runner/#see-your-runners)
- **12 Nov** — The wake queue and its counts say `limited` when some wakes are left out because you cannot read their records, so an empty list is not read as nothing having started the agent. [Where a wake stands](/concepts/agent-runs/#where-a-wake-stands)
- **15 Nov** — The audit log names the person and says what happened in words, with the record's number, title and database; its filters sit under **Filter**, and each row can copy its record ID. [Data & security, and You](/settings/data-and-you/)
- **15 Nov** — Agent rules leads with **Recent agent actions**, in the audit log's words, and keeps the read-only enforcement view in a closed **How agent rules are enforced** section. [AI](/settings/ai/)
- **11 Nov** — The MCP tool list is lighter for clients that cap tools: long grammars moved out of tool descriptions into `get_started` sections, and maintainer tools are only on the internal profile. [MCP tools](/mcp/tools/#how-an-agent-reads-it)
- **13 Nov** — The gold mark on a record, `last_ai_change_at`, now means an agent or an MCP connection changed it. An automation or a person in the web app no longer sets it, and old values were recomputed. [When an AI last changed a record](/api/conventions/#when-an-ai-last-changed-a-record)
- **11 Nov** — A pack install onto a database you adopted stops with a message naming the field when a relation's name is taken by a field of another type, the preview warns first, and installing again after an uninstall works. [A relation whose field name is already taken](/mcp/tools/#a-relation-whose-field-name-is-already-taken)
- **12 Nov** — A pack agent follows its skills by link, so renaming a skill no longer breaks the agent or a pack update. [Skills follow the skill, not its name](/guides/pack-manifest/#skills-follow-the-skill-not-its-name)
- **16 Nov** — A schedule trigger on the automation canvas names its interval, weekday or weekdays, active window and time zone, instead of "Every undefined". [Editing a rule's actions on a canvas](/concepts/automations/#editing-a-rules-actions-on-a-canvas)
- **15 Nov** — A revoked invite link opens a "This invite was revoked" screen that says who to ask for a new link, for 30 days after the revoke. [Settings: Workspace](/settings/workspace/#what-the-person-you-invite-sees)
- **11 Nov** — Dry-run a formula before saving it, over the API and MCP: it returns the result type and sample values, or errors with the position and the nearest valid name. [Formulas](/concepts/formulas/#check-a-formula-before-you-save-it)
- **10 Nov** — A run held by an agent's monthly budget is named in the web app instead of showing as something else. [The StoryOS Runner](/guides/runner/#budgets)
- **15 Nov** — An invitation link opens a Join screen that shows who invited you and to which workspace, and joining never creates a new workspace. [Settings: Workspace](/settings/workspace/)
- **15 Nov** — The API reference documents reading an invite link, joining with `invite_token` on workspace create, and the refusal codes. [Joining by invite link](/api/conventions/#joining-by-invite-link)
- **10 Nov** — The install review has a **Wake it automatically** switch for a pack agent's trigger, and each database row names its fields. [Agent triggers install switched off](/guides/pack-manifest/#agent-triggers-install-switched-off)
- **10 Nov** — Signup opens on **What are you working on?** with Team Board, Dev Tracker and Team Wiki first. [Creating a workspace](/guides/creating-a-workspace/)
- **10 Nov** — An install that reuses another pack's databases reports them as linked, not created here. [Packs that build on other packs](/guides/pack-manifest/#packs-that-build-on-other-packs)
- **10 Nov** — A connected provider page leads with its card, and GitHub lists untracked repositories with a Track button. [Connecting GitHub](/guides/github/)
- **10 Nov** — Notifications says which events also arrive by email and to which address, Email me my work is a setting there, the Inbox offers it once, and every email opens with a Quill header and fits a phone screen. [Mentions and notifications](/concepts/mentions-and-notifications/#what-goes-by-email-and-where-it-arrives)
- **13 Nov** — An agent given a whole space reaches that space's user databases only, never a system database such as Members. [Where an agent works](/guides/runner/#where-an-agent-works-databases-and-whole-spaces)
- **12 Nov** — Deleting one record moves it to Trash and offers Undo for 10 seconds, in the table and in the record panel. [Workspaces, spaces and databases](/concepts/workspaces-spaces-databases/#deleting-a-database-view-or-space)
- **10 Nov** — Settings has a home page and five groups, and the old settings addresses lead to the new pages. [Settings](/settings/overview/)
- **10 Nov** — My Work lists what is waiting on you, and you can have it emailed as a digest at a time you choose. [Mentions and notifications](/concepts/mentions-and-notifications/)
- **10 Nov** — A guest is always free, whatever access they hold. [Access and roles](/concepts/access-and-roles/)
- **10 Nov** — Hire an agent: set up a whole agent on one card under AI › Agents. [Hiring an agent](/guides/hiring-an-agent/)
- **10 Nov** — The Deal Desk pack has its own guide. [The Deal Desk pack](/guides/deal-desk-pack/)
- **10 Nov** — A Runner can be limited to working hours and can keep a share of the tool's usage limit in reserve. [Agent runs](/concepts/agent-runs/)

## Week of 2 November 2026

- **5 Nov** — An agent's page offers one button to start it on records already waiting in its trigger state, and a Non-AI agent can be switched to your own AI from its page. [The StoryOS Runner](/guides/runner/#starting-an-agent-on-records-already-waiting)
- **4 Nov** — An agent's manager can choose its model on the agent's page, a workspace default model exists, and Runner runs start from a short StoryOS prompt. [The StoryOS Runner](/guides/runner/#which-model-it-uses)
- **4 Nov** — The Runner pairing code is shown as one block with Copy, and the Runner accepts it with or without spaces. [Adding and removing a Runner](/guides/adding-and-removing-a-runner/)
- **5 Nov** — The sidebar has a Hidden section for the spaces and databases you hid and for system spaces. [Organising the sidebar](/concepts/organising-the-sidebar/)
- **3 Nov** — A guide to the StoryOS Runner, the program that lets an agent use your own AI. [The StoryOS Runner](/guides/runner/)
- **3 Nov** — What wakes an agent on your own AI, and what its run record shows. [Agent runs](/concepts/agent-runs/)
- **3 Nov** — Guides for the Team Wiki and Dev Tracker packs. [The Team Wiki pack](/guides/team-wiki-pack/) · [The Dev Tracker pack](/guides/dev-tracker-pack/)
- **5 Nov** — A formula can be shown as currency. [Formulas](/concepts/formulas/)

## Week of 26 October 2026

- **27 Oct** — The Linear migration is a mirror you can run again, not a one-off import. [Migrate from Linear](/guides/migrate-from-linear/)
- **27 Oct** — The audit log records structural events and can be filtered by type. [Record history](/concepts/record-history/)
- **27 Oct** — The Personal section has a Personal page. [Personal space](/concepts/personal-space/)
- **28 Oct** — A list shows each record's state glyph, and clicking a column header sorts it. [Views](/concepts/views/)
- **29 Oct** — A new space opens its own page, with a card for every ready-made pack that installs into that space. [Workspaces, spaces and databases](/concepts/workspaces-spaces-databases/)
- **30 Oct** — The Team Board pack has its own guide. [The Team Board pack](/guides/team-board-pack/)

## Week of 19 October 2026

- **19 Oct** — A document can be exported as a PDF, once the optional renderer is running. [Exporting a document to PDF](/api/conventions/#exporting-a-document-to-pdf) · [PDF export](/self-hosting/pdf-export/)
- **19 Oct** — The webhook list shows each webhook's owner and why a webhook is paused. [Webhooks](/guides/webhooks/)
- **24 Oct** — An automation can run an agent on a schedule. [Automations](/concepts/automations/#running-an-agent-on-a-schedule)
- **24 Oct** — Connect your AI offers Other, for any MCP client, with a choice of OAuth or a token. [OAuth connector](/mcp/oauth/)

## Week of 12 October 2026

- **15 Oct** — A guide to running your work with an agent team. [Run your work with an agent team](/guides/agent-team/)
- **15 Oct** — A guide to connecting GitHub, including the "ignoring deliveries" notice. [Connecting GitHub](/guides/github/)
