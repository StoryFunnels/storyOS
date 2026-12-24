/**
 * MCP ↔ API coverage (#397).
 *
 * The founder's principle: **"MCP should be able to do whatever API can."**
 * StoryOS is agent-first, so a capability that is not reachable over MCP
 * effectively does not exist for the product's main consumer.
 *
 * Four gaps surfaced in a single day, each found by a session getting stuck, and
 * nobody knew how many more there were. This file is the answer to "how big is
 * it": every REST operation is either **reached** by a tool (derived from the
 * source, so it cannot drift), **excluded** here with a reason, or **deferred**
 * here against a ticket. `coverage.test.ts` fails on anything that is none of
 * the three — so silence stops being a possible outcome.
 *
 * Note what this is NOT: an argument for one tool per endpoint. A good MCP tool
 * is often coarser than a REST call — `create_record` doing label resolution and
 * markdown parsing is worth more than a thin passthrough. The requirement is
 * that every CAPABILITY is reachable, not that the two surfaces mirror each
 * other operation for operation.
 */

export interface CoverageRule {
  /** Matched against `METHOD /path` — a prefix, or a regex for finer cuts. */
  match: string | RegExp;
  /** Why. A rule with a weak reason is a gap wearing a disguise. */
  reason: string;
}

/**
 * Deliberately unreachable over MCP.
 *
 * Every entry answers "why would an agent never need this, or why must it never
 * have it". "Nobody asked for it" is not a reason and does not appear here.
 */
export const EXCLUDED: CoverageRule[] = [
  {
    match: 'POST /api/v1/workspaces/{ws}/agents/{agent}/contract/sign',
    reason:
      "ticket #1517 - signing an agent's contract is a person's act in the app, the whole point of it: a contract is only worth something because the owner or an admin looked at what it says and agreed. The route refuses every token (personal, agent, connected AI, MCP session, Runner run credential) with 'needs a signed-in session', so a tool for it could only ever be refused. MCP reads the contract and its versions with get_agent_contract and prepares a draft with update_record or set_agent_personality; the person then signs in the app.",
  },
  {
    match: '/api/v1/workspaces/{ws}/recent/opened',
    reason:
      "ticket #1550 - the places a PERSON opened last (Home's \"recently used\"): a private browsing history of one signed-in person in their own browser, kept so their Home screen can put them back where they were. It is private from everyone else, admins included, and both routes refuse every token (personal, agent, connected AI, MCP session, Runner run credential) with 'needs a signed-in session', so a tool could only ever be refused. An agent has no browsing: what it did is in the audit and activity trail, and what matters to a person is get_my_work (assigned, waiting, due, recent = what they CHANGED, favorites).",
  },
  {
    match: '/api/v1/public/sign/',
    reason:
      "ticket #1439 - the signer's own surface. A person signs in their own browser with a link and a six-digit code mailed to them, and that is the whole point of the product: an electronic signature with an audit trail is only worth anything because a person did it. No tool may ever read the terms as the signer, confirm the code, sign or decline for them, so none is offered, and the routes sit under the anonymous public prefix that no workspace credential can reach in any case (the link and the mailed code are the credential, and a workspace agent never holds either). A sender's agent starts and reads a request with request_signature and list_sign_requests (ticket #1441), which call the sender routes and never these.",
  },
  {
    match: /\/workspaces\/\{ws\}\/sign-requests\/signer-data$/,
    reason:
      "ticket #1441 (a decision, for Otto to overrule) - an admin's data-subject export and erasure of ONE signer's data by email. The export returns another person's signature image, IP address and device, and a tool answer is transcript that lands in a model's context and the logs of whatever client runs it; the erasure is irreversible (open requests are revoked first, the data is gone) and is a legal act that belongs to a named person at a keyboard, not to a model. Both stay in the app/API for an admin. The sender's own tools (list_sign_requests, request_signature) are not affected.",
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/sign-requests/{id}/sealed',
    reason:
      "ticket #1441 - a binary PDF stream, and a tool answer is text. list_sign_requests with `id` carries the sealed copy's hash, size, filename and download_path, and the PDF is also attached to the record as an ordinary attachment, so an agent can tell a person it exists and where; a person downloads it signed in.",
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/databases/{db}/records/{rec}/sign-requests',
    reason:
      "ticket #1441 - the same rows list_sign_requests returns for `database` + `record` (it calls the workspace list with record_id, which also takes the status and signer_email filters this route lacks). A second tool for one list would cost description budget and add nothing.",
  },
  {
    match: 'GET /api/v1/records/{recordId}/locate',
    reason:
      "ticket #1394 - turns the bare record id in an emailed or Slack link into the workspace and database the web app opens. It answers a signed-in person's browser only: the route refuses every token (personal, agent, connected AI, Runner run credential) with the same 404 as an unknown id, so a tool for it could only ever be refused. An agent already addresses a record by workspace and database, and reads one by identifier with get_record.",
  },
  {
    match: 'POST /api/v1/workspaces/{ws}/databases/{db}/publishing/enable',
    reason:
      "ticket #456 - this decides which account the company posts from, and the route refuses any credential that is not a signed-in person (a token, a connected AI or a Runner run credential, even one acting for an admin), so a tool for it could only ever be refused. Reading the setup (get_publishing_setup) and pausing it (pause_publishing, the safe direction) are tools; turning it ON stays a person's click in the app. Same reasoning as approving an approval, which MCP also exposes no tool for.",
  },
  {
    match: 'POST /api/v1/workspaces/{ws}/databases/{db}/views/{view}/seen',
    reason:
      "ticket #1204 - this records that a PERSON opened a view, so the web can show 'changed by an agent since you last looked'. The route refuses any credential whose stored provenance is not human (403): an agent marking a view seen would clear the very gold its own writes cause. A tool could never succeed, so it would only invite an agent to try. What an agent CAN read is the other half: last_ai_change_at on every record it lists.",
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/databases/{db}/record-templates/{template}',
    reason:
      'ticket #1218 - reading one record template is already reachable: list_record_templates returns every template of the database in full (values and body), and a database holds a handful, so a by-id read would be the same data behind a second call.',
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/documents/{doc}/export/markdown',
    reason:
      "#262 — the capability (read a document as Markdown) is already reachable via get_document, which renders through the same @storyos/schemas/markdown converter this route's response is built from. This route exists for the FILE-DOWNLOAD convention the web UI needs (content-disposition, a single self-contained blob with the title as an H1) — not a second way for an agent to read the same text. Mirroring it as a tool would be exactly the false parity coverage.ts's own docstring warns against: 'the requirement is that every CAPABILITY is reachable, not that the two surfaces mirror each other operation for operation.'",
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/documents/{doc}/export/pdf',
    reason:
      "#262 — the response is a binary PDF, which an MCP client cannot use: a tool result is text, so a PDF handed back as base64 would only burn the model's context without ever reaching the person who wants the file. The CONTENT is already reachable as text via get_document. What an agent actually wants from a PDF is to DELIVER it — attach it to an email or a record — and that is an automation-action question (a send/attach step that renders the document itself), not a read tool; it is the follow-up the ticket's own 'automation attaching a PDF' use case names, and it is not built yet. Recorded here as the reason this route has no tool, not as a claim that the delivery need does not exist.",
  },
  {
    match: /(GET|POST) \/api\/v1\/oauth\/consent(\/workspace)?$/,
    reason:
      "#1030 — this is a PERSON approving or denying an AI client's connection (whether it reaches all their workspaces or one). An agent approving its own access is the exact thing consent exists to prevent, and the endpoint refuses anything but a signed-in person's session, so a tool could never succeed; it would only invite an agent to try. The web consent page is the one caller. POST /oauth/consent/workspace (ticket #1407) is that page's \"name your workspace\" step for a person with none; an AI connection reaches the same service through create_workspace instead.",
  },
  {
    match: 'GET /api/v1/capabilities',
    reason:
      "#885 — it advertises which OPTIONAL server capabilities are currently usable, so a web client can decline to offer a control that would only fail. Its one entry today is PDF export, which is itself EXCLUDED from MCP (a binary result an MCP client cannot use — see the export/pdf rule above), so an agent has nothing to do with the answer. This is a reason tied to what the endpoint reports TODAY, not a standing claim that agents never need it: the day an entry lands here for a capability MCP CAN use (an optional integration an agent would call), this rule must be removed and a tool added — the endpoint exists precisely so that capabilities gain an entry, not a route.",
  },
  {
    match: /(POST|PATCH|DELETE) .*\/integrations\/slack\/subscriptions(\/|$)/,
    reason:
      "ticket #1377 (Otto's ruling on the Slack plan: creating, changing or deleting a subscription is human-only; an agent may only list them) - a subscription decides WHERE A WORKSPACE'S RECORDS ARE SENT: the title, state and author of every new record, status change and comment go into a Slack channel whose membership StoryOS does not control. An agent that could create one could route data out of the product on its own, which is the line #441 draws for grants and #1131 for Runners. The API enforces it too: these routes need an admin-scoped token, which an agent's per-run credential never has. The read half IS a tool (list_slack_subscriptions, admin scope like its route): an agent an admin trusted with that can see what posts where, and whether a subscription has stopped because its creator lost access.",
  },
  {
    // Ticket #1428: TEAM membership and TEAM shares (.../teams/{team}/members, .../teams/{team}/grants) are carved out of this rule, see the
    // note at its end and the Teams rules below; personal grants, invites and workspace members stay human-only.
    match: /(POST|DELETE|PATCH) (?!.*\/teams\/\{team\}\/).*\/(grants|invites|members)(\/|$)/,
    reason:
      /*
       * #441 — the write half of membership and access. EXCLUDED, not deferred,
       * with the split recorded on the ticket before any code (which is what
       * #406 asked for on this area specifically).
       *
       * ADR-0010's reasoning, unchanged: a token's SCOPE is what it may do, and
       * the GRANT SET is what it may do it to. An agent that can edit the
       * second collapses the distinction — it can widen its own blast radius,
       * and no approval gate sees it happen.
       *
       * There is also no compensating benefit. Inviting a colleague and handing
       * out database access are things a person does a handful of times,
       * deliberately, and are already two clicks in-app. Rare case where the
       * capability gap costs almost nothing and closing it costs a lot.
       *
       * Inviting is worse than re-granting and would stay out even if this were
       * reopened: POST /invites is the only route here that sends mail to an
       * address of the agent's choosing, i.e. to someone not yet in the
       * workspace at all.
       *
       * Same line #442 draws for publishing a shared skill and #446 for
       * submitting a pack. Three areas, one rule: an agent may prepare, a
       * person decides.
       */
      "#441 — an agent that can grant access can widen its own blast radius: scope is what a token MAY do, grants are what it may do it TO, and letting one edit the other removes the distinction (ADR-0010). Reading membership IS reachable (list_members); changing it is a human act. Ticket #1428 reopened this for TEAMS only, on Ievgen's decision (ticket #1021): an admin-scoped token can create a team, change its members and share a space or database with it (update_team, share_with_team). Personal grants, invites and workspace members stay human-only here. The API still demands an admin and an admin-scoped token on every one of those routes, which an agent's per-run credential never holds.",
  },
  {
    match: 'PUT /api/v1/workspaces/{ws}/teams/{team}/members',
    reason:
      "ticket #1428 - replaces a team's whole member list. The capability is reachable: update_team adds and removes people one by one and reaches the same end state. A replace-whole write from an agent that read the list a moment ago would also remove anyone who joined in between, which is the overwrite risk the add/remove pair does not have.",
  },
  {
    match: 'PUT /api/v1/workspaces/{ws}/teams/{team}/access',
    reason:
      "ticket #1428 - the bulk save behind a team's access page in the web app: it makes the team hold exactly the list it is sent and so removes every share the sender did not name. share_with_team does the same one space or database at a time (list_teams shows what the team holds now), without ever dropping a share the caller never read.",
  },
  {
    match: 'PUT /api/v1/workspaces/{ws}/access/people/{user}',
    reason:
      "ticket #1428 - the bulk save behind a person's access page: their teams AND their personal grants, including a lower exception or No access. The teams half is reachable (update_team); the personal-grant half is the human-only line the grants rule below draws (ticket #441): a personal grant is what one person may reach, and an agent editing it widens its own blast radius without a gate seeing it. get_effective_access reads the result.",
  },
  {
    match: 'POST /api/v1/workspaces/{ws}/packs/submissions',
    reason:
      /*
       * #446 asked for a decision on whether marketplace submission belongs to
       * an agent at all. It does not, and this is the same line #442 drew for
       * shared skills: submitting a pack publishes this workspace's schema to
       * other people, for review, under the workspace's name. Publishing is a
       * decision ABOUT other people, and ADR-0010's reasoning applies unchanged
       * — an agent may prepare the thing and a person presses submit.
       *
       * The READ half is deliberately still reachable (list_pack_submissions):
       * seeing where your own submission stands is ordinary context. And
       * export_pack produces the manifest, so an agent can do all the work up
       * to the publishing act itself.
       */
      "#446 — submitting a pack to the marketplace publishes this workspace's schema under its name, for review by others. An agent may build the manifest (export_pack) and read its status (list_pack_submissions); pressing submit is a human act, the same line #442 draws for publishing a shared skill (ADR-0010).",
  },
  {
    match: /(POST|PATCH|DELETE) \/api\/v1\/workspaces\/\{ws\}\/databases\/\{db\}\/validation-rules(\/\{id\})?/,
    reason:
      "#231 — declaring, changing, disabling or deleting a validation rule is the platform's own restraint on EVERY writer, an agent included, and it has no bypass by design: if a rule is wrong it is changed, visibly, by an admin. An agent able to edit or delete the rule that constrains it would defeat it, the same self-widening line the action gates draw. The read half is reachable (list_validation_rules, get_validation_rule_violations): an agent can see what will refuse its writes and which stored records already break a rule, it just cannot change the rule.",
  },
  {
    match: /(POST|PATCH|DELETE) \/api\/v1\/workspaces\/\{ws\}\/action-gates(\/\{id\})?/,
    reason:
      "#542 Phase 2 — declaring, enabling/disabling or reconfiguring an action-class gate is the platform's own restraint on an agent (\"the platform stops the agent, not the prompt\"). An agent that could reach the write half could disable the very gate meant to constrain it — the same self-widening-blast-radius line #441 draws for grants. The read half is reachable (list_action_gates): an agent can see what applies to it, it just cannot change it.",
  },
  {
    match: /(POST|PATCH|DELETE) \/api\/v1\/workspaces\/\{ws\}\/agent-write-gates(\/\{id\})?/,
    reason:
      "#1104 — declaring, switching off or removing a gate on an agent's record writes is the platform's own restraint on that agent (\"the platform stops the agent, not the prompt\"). An agent that could reach the write half could lift the very gate meant to hold its writes for approval, so the API additionally refuses any token or connected AI for it (a person who is an admin only). The read half is reachable (list_agent_write_gates): an admin (with an admin-scoped token) sees any agent's gates, and an agent's owner sees that agent's (#1111) — but an agent-scoped token never takes the owner path, so an agent acting for an admin can see what applies to it and why a write answered pending_approval, while an agent acting for a member cannot.",
  },
  {
    match: /^(POST|PATCH|DELETE|GET) \/api\/v1\/workspaces\/\{ws\}\/runners(\/pairing-codes(\/\{id\})?|\/\{id\}(\/activate)?)$|^PUT \/api\/v1\/workspaces\/\{ws\}\/runner-assignments\/\{agent\}$/,
    reason:
      "#1131 / ADR-0021 §11 — pairing a Runner, turning it on (Done), switching its tool, removing it and sending an agent to it decide WHERE AN AGENT'S INSTRUCTIONS AND THE WORKSPACE'S DATA GO: onto one person's own computer and model account. A model, the agent itself included, must not be able to route its own prompts, pair a machine, or cut off its peers, so every one of these needs a signed-in person and the API refuses any token, connected AI or agent credential for them (the #441 and #859 shape). Polling a pairing code is part of the same ceremony (it is the dialog's own progress bar). The read half IS a tool (list_runners): an agent-first workspace can see what its agents are waiting on, it just cannot change it.",
  },
  {
    match: 'POST /api/v1/workspaces/{ws}/agents/{agent}/catch-up',
    reason:
      "ticket #1152 / ADR-0021 §11 — the one-click catch-up queues a wake for every record already waiting in an agent's trigger state, and each wake becomes a run on the agent OWNER's own computer and model subscription. Like the rest of the Runner family it is a signed-in person's decision (the API refuses any token, connected AI and the agent's own run credential, so an agent cannot start itself on a backlog), and it is the button's own act with a per-click cap. The read half IS reachable: get_agent_wake_summary carries each agent's `catch_up` count and list_agent_catch_up (ticket #1224) names the records, so an agent-first workspace can see what is waiting; it just cannot press the button.",
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/runner-assignments/{agent}',
    reason:
      "ticket #1130 / ADR-0021 §11 (f) — which Runner one agent runs on, for the agent's owner or an admin. Its read is INSIDE get_agent_wake_summary (each agent's `runner` and `can_run`, for everyone who can read the agent), and list_runners shows each of YOUR Runners' agents[]: the endpoint adds nothing a tool does not already return. Its write half (PUT) is excluded above for the reason given there.",
  },
  {
    match: /^POST \/api\/v1\/runner\/v1\//,
    reason:
      "#1131 / #1130 / ADR-0021 §2-3 — the Runner program's OWN protocol (pair with a code, heartbeat, claim a wake, renew its lease, complete it). The caller is the Runner binary on a person's computer, authenticated with a Runner token that no other route accepts, and a Runner token is refused everywhere else. A model has no business pairing a machine, claiming work as one or reporting a run's result: a claim hands out a lease and (from #1132) a credential, and completion writes the Run. Nothing a workspace agent could usefully invoke is here; the queue itself is READABLE (list_agent_wakes, get_agent_wake_summary).",
  },
  {
    match: /^POST \/api\/v1\/(hooks|billing\/webhook|providers\/\w+\/webhook|integrations\/(github\/webhook|slack\/events))/,
    reason:
      'Inbound receiver, unauthenticated by design and signature-verified. Something calls US here; there is nothing for an agent to invoke.',
  },
  {
    match: /^GET \/api\/v1\/(connections\/oauth\/callback|integrations\/github\/oauth\/callback)/,
    reason: 'OAuth redirect target. Only a browser mid-handshake can meaningfully call it.',
  },
  {
    match: '/api/v1/admin/',
    reason:
      'Platform-operator surface spanning every workspace on the instance. A workspace-scoped agent token has no business reaching across tenants, and the endpoints are gated on a platform admin rather than a workspace role.',
  },
  {
    match: /\/api\/v1\/(workspaces\/\{ws\}\/)?billing/,
    reason:
      'Money. Checkout sessions, credit top-ups, auto-reload and plan changes are decisions a person makes with a card, not something an assistant should be able to trigger on their behalf.',
  },
  {
    match: /^DELETE \/api\/v1\/me\/ai-connections/,
    reason:
      'Human-only by decision (product owner, ticket #1008). Disconnecting an AI client cuts off a person\'s access; an agent must not be able to revoke the human\'s other clients, and the endpoint itself refuses anything but a signed-in session. The read half is the list_ai_connections tool.',
  },
  {
    match: /^(GET|POST|DELETE) \/api\/v1\/me\/tokens/,
    reason:
      'PRIVILEGE ESCALATION. A tool that mints personal access tokens would let an agent issue itself a fresh credential outliving its run, and the whole point of ADR-0016 §2 is a short-lived token revoked when the turn ends.',
  },
  {
    match: /^GET \/api\/v1\/me$/,
    reason:
      'The authenticated identity. `get_started` already tells a tool-caller who it is acting as and what its scope allows, written for a model rather than for a session-management UI.',
  },
  {
    match: /^PATCH \/api\/v1\/me$/,
    reason:
      "Ticket #1400 — which workspace opens at the app root is a person's own setting, like the preferences under /users/. The endpoint refuses anything but a signed-in session, so a tool could never succeed.",
  },
  {
    match: '/api/v1/users/',
    reason:
      'Personal identity and preferences — avatars, per-user settings. Belongs to the human, not to work happening on their behalf.',
  },
  {
    match: '/api/v1/public/',
    reason:
      'Anonymous pre-auth surface (public form fill, pre-signup pack browsing, and the invite-link read GET /public/invites/details, ticket #1302: a person with no account yet reads who invited them before signing in; the invite token is the credential and a workspace agent never holds one). Reachable without a credential by design, so an authenticated tool adds nothing.',
  },
  {
    match: /^GET \/api\/v1\/attachments\/signed\/\{id\}$/,
    reason:
      'Ticket #51 — the signed, expiring image read that Meta fetches when an Instagram post is published. It is an unauthenticated byte stream whose only caller is Meta\'s servers, using a URL the publish itself mints (15 minutes, HMAC); there is no agent action in it and a tool could neither mint nor use the URL. An agent publishes with post_social (an automation action) and reads accounts with list_social_accounts.',
  },
  {
    // Only the binary halves. `GET .../attachments` is the METADATA listing and
    // `list_attachments` calls it — excluding that too was an overreach the
    // contradiction check below caught.
    match: /(\/files|\/avatar|\/attachments\/\{att\}\/(download|thumbnail)|export\/csv|export\/workspace\.zip)|^POST \/api\/v1\/workspaces\/\{ws\}\/databases\/\{db\}\/records\/\{rec\}\/attachments$/,
    reason:
      'Binary or streaming payloads. MCP carries JSON text; a tool that returned a file stream or took a multipart upload would either not work or would inline megabytes into a model context. `list_attachments`/`attach_file` cover the metadata and upload-by-reference cases that are actually useful.',
  },
  {
    match: /^POST \/api\/v1\/workspaces\/\{ws\}\/databases\/\{db\}\/import$/,
    reason: 'Multipart CSV upload — same binary reasoning. `create_records` covers bulk creation from data an agent already holds.',
  },
  {
    match: '/api/v1/workspaces/{ws}/tyron/',
    reason:
      'Tyron is an MCP CLIENT of this server (ADR-0016), not a resource it exposes. A tool for driving Tyron would let an agent drive an agent that drives these same tools.',
  },
  {
    match: /\/(approvals\/\{id\}\/(approve|reject)|runs\/\{run\}\/(approve|reject))$/,
    reason:
      'HUMAN-ONLY BY DESIGN. ADR-0010 gates risky actions behind an approval an inbox surfaces to a person. An agent able to approve its own staged action does not defeat the gate partially — it removes it.',
  },
  {
    match: '/gdpr/',
    reason:
      'Irreversible erasure of a person\'s data, and an export of everything held about them. Both are decisions with legal weight that a human takes deliberately.',
  },
  {
    match: /^PUT \/api\/v1\/workspaces\/\{ws\}\/integrations\/linear\/teams\/\{key\}\/ownership$/,
    reason:
      'HUMAN-ONLY BY DESIGN (ticket #1370). The cutover switch decides whether Linear or StoryOS owns a team\'s records: throwing it runs a final read of the team and stops the inbound sync for good, and handing it back lets the next sync overwrite what people edited here. An agent able to flip it could silence the sync, or revert people\'s work, on its own initiative. `get_linear_ownership` reads the state.',
  },
  {
    match: /^PUT \/api\/v1\/workspaces\/\{ws\}\/integrations\/linear\/teams\/\{key\}\/status-write-back$/,
    reason:
      'HUMAN-ONLY BY DESIGN (ticket #1390). This switch makes StoryOS write status changes to the issues of a team on the admin\'s own Linear account, under the stored Linear key. An agent able to turn it on could start changing a live Linear workspace on its own initiative, and could retry dead letters by toggling it. `get_linear_ownership` reads whether it is on and the outbox counts.',
  },
  {
    // Ticket #1478. Must sit BEFORE the generic /integrations rule below (its reason is about storing credentials; these routes store none).
    match: /^POST \/api\/v1\/workspaces\/\{ws\}\/integrations\/linear\/images\/(dry-run|copy)$/,
    reason:
      'HUMAN-ONLY BY DESIGN (ticket #1478, widened to files in ticket #1514: recordings, PDFs, documents). The copy fetches images and files from Linear under the admin\'s stored Linear key and rewrites the text of many records and comments in one call, as a one-off repair a person runs while the key still works. An agent able to start it could spend that key and rewrite a workspace\'s text on its own initiative; a run credential cannot reach it either (it needs admin scope). `get_linear_ownership` reads how many descriptions and comments still hold Linear-hosted images (`linear_hosted_images`, admin only; it counts files too), which is what an agent needs to tell a person to run it.',
  },
  {
    // Ticket #1470. Must sit BEFORE the generic /integrations rule below: that rule's reason is about storing credentials, and this route
    // stores none (the Stripe key lives on a connection, created through the connections surface, which is its own decision).
    match: /^POST \/api\/v1\/workspaces\/\{ws\}\/integrations\/stripe\/setup$/,
    reason:
      'A COMPOSITE CONVENIENCE over primitives that already have tools (ticket #1470). The guided setup creates seven databases, their fields, seven relations and seven sources in one call, for the web UI\'s one-click flow. An agent reaches the same result with create_database, add_field, create_relation and create_source (provider_source `stripe.<object>`), then sync_source. It is not credential handling: the restricted Stripe key is entered on the connections surface, which stays a human decision. The tool description budget has no room for a seven-database composite, and a second, hand-written route to the same schema would drift from the real tools.',
  },
  {
    // #1377 narrowed it (the shape #491 gave /connections): the Slack channel SUBSCRIPTIONS list is not a credential, it says which space or
    // database posts to which channel, and it is the tool list_slack_subscriptions. Its writes have their own rule above.
    match: /\/api\/v1\/workspaces\/\{ws\}\/integrations(\/(?!slack\/subscriptions(\/|$))|$)/,
    reason:
      'Credential-bearing third-party configuration (Slack tokens, GitHub installations, Linear keys) and provider-specific surfaces such as submitting PR reviews. Storing or rotating someone else\'s credential, and speaking on their behalf on another platform, are separate trust decisions from working inside StoryOS.',
  },
  /*
   * #491 — narrowed from the whole `/connections` surface to its credential
   * -bearing half. GET (list) moved to `list_connections`: `present()` on the
   * API side never returns a secret, so no read path here can leak one — the
   * same shape as `list_sources` already exposing what is connected. What
   * stays deferred is everything that STORES, ROTATES or TESTS someone's
   * credential, or hands one to a third party (the OAuth start redirect):
   * that trust decision is unchanged from before #491.
   */
  {
    match:
      /^(POST|DELETE|PATCH) \/api\/v1\/workspaces\/\{ws\}\/connections(\/\{id\}\/(test|resume|replace-key)|\/\{id\})?$|^GET \/api\/v1\/workspaces\/\{ws\}\/connections\/oauth\/\{provider\}\/start$/,
    reason:
      '#491 — connect (POST), disconnect (DELETE), re-test, resume-after-circuit-break, replace a connection\'s key in place (ticket #1472: the key travels only from a person\'s browser to the server, never through an assistant or its transcript, so there is deliberately no tool that accepts one), set an HTTP connection\'s allowed base URL (PATCH, #1035: an admin decides where a credential may go) and the OAuth start redirect all touch a stored credential or hand one to a third party. `list_connections` covers the read half; this is deliberately still refused.',
  },
  {
    match: /^GET (\/|\/healthz|\/api\/v1\/auth\/providers|\/api\/v1\/build-info)$/,
    reason:
      'Instance root, liveness probe, sign-in configuration, and build-info (#553 — "what commit is this deployment serving", reachable through /api/* since bare `/` is not — see docker/Caddyfile). Infrastructure, not workspace capability.',
  },
  {
    match: '/api/v1/referrals',
    reason: 'Growth/referral attribution tied to a human account.',
  },
  {
    match: 'GET /api/v1/workspaces/{ws}/databases/{db}/records/{rec}/versions/{version}',
    reason:
      "#39 — a single version's diff PREVIEW against the record's current values, built specifically for the web UI's confirm-before-restoring dialog. An agent has no equivalent need for a dry-run: get_history(kind:'versions') already lists every version id, get_history(kind:'fields') already gives readable before/after for the same data, and restore_version applies a restore directly — there is no \"show me before I confirm\" step in a tool call the way there is in a click. Mirroring this as a tool would be exactly the false parity coverage.ts's own docstring warns against.",
  },
  {
    match: '/api/v1/workspaces/{ws}/onboarding',
    reason: 'Derived state for the UI\'s Getting-Started checklist. `get_started` is the MCP equivalent and is written for a model rather than a widget.',
  },
];

/**
 * Should be reachable, is not yet, and is tracked.
 *
 * The honest third category. #397 says "every gap is either closed or given an
 * explicit exclusion reason", and pretending a real gap is a deliberate
 * exclusion would be the exact silence this file exists to prevent — so these
 * carry a ticket instead of a justification.
 */
/*
 * #406 areas 1, 2 and 3 were HERE and are now built — record lifecycle (trash,
 * restore, duplicate, move, batch delete/restore), listing in manual order, and
 * everything hanging off a record (history, activity, comments, watchers,
 * backlinks). Their rules are deleted rather than commented out: the dead-rule
 * check below fails a rule that stops matching anything, which is precisely how
 * this file avoids becoming a list of things that used to be true.
 */
export const DEFERRED: CoverageRule[] = [
  {
    match: 'POST /api/v1/workspaces/{ws}/databases/{db}/publishing/disable',
    reason:
      "ticket #1355 (a real gap, not a decision: pausing is the safe direction and an agent SHOULD be able to do it) - the tool was written and tested, then taken out because tool-description-budget.test.ts caps the listed descriptions at 60,000 characters and the registry is within ~100 characters of it. The cap is not raised to fit it; #1355 frees the headroom or ships the tool when the cap is reworked.",
  },
  {
    match: /\/time-off-feed\/|\/workspaces\/\{ws\}\/time-off\/feed/,
    reason:
      "ticket #1435 - a person's private calendar feed: its URL IS the credential (whoever holds it reads the team's time off), so every answer of the management routes carries a bearer secret that a tool would put into a model's transcript and the logs of whatever client runs it, and the feed itself is fetched by a calendar app (Google, Apple, Outlook), not called. The person turns it on, rotates or revokes it in Time off; an agent has nothing to do with it that a person cannot do in the app, and handing it the secret is the risk, not a missing feature.",
  },
  {
    // Ticket #1432 shipped the Time off terms API; the MCP tools are ticket #1434. A real gap, not a decision: an agent acting for an admin
    // SHOULD set a person's holiday calendar, allowance, working weekdays and carry-over, and name a leave type. The tool-description budget
    // (tool-description-budget.test.ts) is exactly full, so #1434 frees the headroom when it adds them. The bookings routes are already the
    // `time_off` tool's; a booking of the new kinds (sick, unpaid, custom, half_day) rides the same routes and is #1434's too.
    match: /\/workspaces\/\{ws\}\/time-off\/(terms|workspace-terms|extra-days|holiday-presets|leave-types)/,
    reason:
      "ticket #1434 (a real gap: the Time off terms API of ticket #1432 - a person's holiday country and single days, allowance, working weekdays and carry-over, the workspace default terms, one-off extra days, the holiday presets, and the admin-named leave types - has no MCP tool yet). The tools ship in #1434 with their descriptions; none is added here because the listed-description budget is exactly full.",
  },
  /*
   * Every entry below this one cites #406, and that is deliberate rather than lazy.
   *
   * The first draft of this file invented fourteen ticket numbers, one per
   * area — none of which existed. That is exactly the defect #390 documents: a
   * load-bearing rule pointing at unrelated ticket numbers is worse than no
   * rule, because the next reader trusts it. #406 is one real ticket whose body
   * carries the fourteen areas as sections; split it when an area is picked up.
   */
  /*
   * #406 area 5 (sources) was HERE and is now built — the provider catalog,
   * field discovery, create/reconfigure/delete, sync-now and the run log.
   * Deleted rather than commented out, for the reason the block above gives:
   * the dead-rule check fails a rule that stops matching, which is how this
   * file avoids becoming a list of things that used to be true.
   *
   * What did NOT move: connection credentials, still deferred below. A source
   * is created by REFERENCE to a stored connection, so no secret passes through
   * a tool argument — but an agent also has no way to look a connection id up,
   * which is #491 and is written into create_source's description rather than
   * left to be discovered by failure.
   */
  /*
   * #443 — area 10 (webhooks) shipped its READ and MANAGE half: list_webhooks,
   * list_webhook_deliveries, update_webhook, delete_webhook. Only CREATE is
   * still deferred, and the rule below is narrowed to exactly that rather than
   * deleted, so the coverage report cannot claim a parity this did not deliver.
   */
  {
    match: 'POST /api/v1/workspaces/{ws}/webhooks',
    reason:
      /*
       * Not the usual "not built yet". Creating a subscription MINTS a signing
       * secret and returns it in the response body — `whsec_…`, generated in
       * WebhooksService.create and, as its own comment says, "shown once at
       * create, never listed". An MCP tool result is transcript, so this is the
       * one endpoint in the area whose SUCCESS PATH leaks credential material.
       *
       * And it cannot be softened the obvious way: redacting the secret from the
       * result would create a webhook whose secret nobody can ever recover,
       * since no read path returns it. That is worse than not having the tool.
       *
       * Same landing as sources (#438) and connections: mint it in the app,
       * manage and debug it over MCP. The capability an agent actually reaches
       * for — "call my system when a record changes" — is NOT gated by this: a
       * `send_webhook` / `http_request` action on an automation rule is fully
       * reachable through create_automation.
       */
      "#443 — creating a subscription returns its live signing secret in the response body (shown once, never listed again), and a tool result is transcript. Redacting it is not an option: no read path can return it afterwards. Make the subscription in-app; list_webhooks / update_webhook / delete_webhook / list_webhook_deliveries manage and debug it. Outbound calls in general are reachable via create_automation's send_webhook action.",
  },
  {
    // Ticket #1353 — the single-rule read.
    match: /^GET \/api\/v1\/workspaces\/\{ws\}\/databases\/\{db\}\/automations\/\{id\}$/,
    reason:
      "#1353 — get_automation already reads one rule: it takes it from the same database's rule list, which carries the identical fields (including needs_new_owner and its reason), so the single-rule GET adds nothing an agent cannot already reach.",
  },
  {
    // #684 — narrowed from `(test|last-payload|regenerate-hook)`. Otto's
    // review (2026-09-10) caught that the bundled rule gave only ONE of the
    // three a real reason: `regenerate-hook` mints a token (the same
    // secret-in-a-transcript objection as POST /webhooks above), but `test`
    // and `last-payload` have no credential or safety objection at all —
    // bundling them meant an agent could BUILD a webhook_received rule via
    // MCP and never dry-run or debug it, a capability gap wearing a decision
    // as its disguise. Those two are now reached (test_automation,
    // get_automation_last_payload); only the token-minting one stays here.
    match: /\/automations\/\{id\}\/regenerate-hook/,
    reason:
      '#406 — rotates a webhook_received rule\'s token + secret, returned in the response body, shown once, never listed again (the same secret-in-a-transcript objection as POST /webhooks above). Do this in-app.',
  },
  {
    // #677 (Gap 2) — the list and restore halves of document version history
    // ARE reached (get_history kind:"document_versions", restore_document_
    // version). Only the diff-PREVIEW endpoint is deferred, narrowly.
    match: /\/document\/versions\/\{version\}$/,
    reason:
      '#677 — a block-level diff preview against the current document, built for a UI\'s "confirm before restoring" dialog. An agent has a cheaper path to the same decision: list versions (get_history kind:"document_versions" — cheap metadata, no full content), then restore, which is itself recorded as a new version and so is undoable — the same reasoning restore_version already applies to record snapshots, which also has no separate diff-preview tool. Revisit if an agent workflow ever needs "show me what changed" without committing to a restore.',
  },
];

/** `METHOD /path` for one operation. */
export const opKey = (method: string, path: string) => `${method.toUpperCase()} ${path}`;

export function findRule(key: string, rules: CoverageRule[]): CoverageRule | undefined {
  return rules.find((r) => (typeof r.match === 'string' ? key.includes(r.match) : r.match.test(key)));
}
