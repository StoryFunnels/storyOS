---
title: Automations & buttons
description: Run actions when records change or on a schedule — set fields, create records, send email, call an API — with a click or a trigger.
sidebar:
  order: 6
---

Rules that run actions when records change or on a schedule. Open them from a database's
`⋯` menu → **Buttons & automations**.

## The one thing to know first

**Buttons and rules run the same actions.** There is a single action set in StoryOS, and
every action in it is available to a button *and* to a scheduled or triggered rule. If you
have seen an action offered on a button, a rule can do it too — including sending email and
calling any HTTP API, unattended, with nobody clicking anything.

## The full action list

Eleven actions, all available to buttons and rules alike.

| Action | What it does |
|---|---|
| **Set fields on this record** | Writes values onto the record that triggered the rule. |
| **Create a record** | Creates one record in any database, optionally linked back through a relation — or [matches an existing one on a unique key instead of duplicating it](#creating-or-upserting-a-record). |
| **Create many records** | Creates 0–200 records from one template. The count can be a number or a `{Field}` token read at run time; `{index}` (1-based) differentiates them — "Day {index}". |
| **Add a comment** | Posts a comment on the record. |
| **Notify a person** | An in-app notification to a person field's value, `@me`, or a [specific workspace member](#notifying-a-specific-member). |
| **Update linked records** | Sets fields on every record linked through a chosen relation. |
| **Send a Slack message** | Posts to a channel, or the workspace's default channel. |
| **Send a webhook** | POSTs to a URL you name, with the standard record payload or your own body. |
| **Send an email** | A templated 1:1 email through a Resend or SMTP connection. See below. |
| **Call an API** | Any method, any URL, optional auth, and it can read the response back onto fields. See below. |
| **Attach a PDF** | Makes a PDF of this record, or of the one record it links to, and attaches it to a file field on this record. It uses the access of the person who created the rule. See [Attaching a PDF](#attaching-a-pdf). |
| **Run an agent** | Launches an agent from the Agents database against the triggering record. With **On a schedule**, this is how an agent works overnight: it runs once for each record the rule's filter selects. See below. |

Every action supports the `@me` / `@today` / `@now` tokens and `{Field Name}` interpolation.
A rule carries between 1 and 10 actions.

**What a "field to set" can be.** For both **Set fields on this record** and **Update linked records** the picker offers the record's **title** (a plain text box) and **relation** fields (a record search, to choose which records to link), as well as ordinary fields. Lookups, rollups, buttons, rich text and the automatic fields (created at, updated at, created by) are not offered, because they can't be set by hand.

### Setting a select, workflow or multi-select field by its label

In **Set fields on this record**, **Create a record**, **Create many records** and **Update linked records**, a value for a select, workflow or multi-select field can be the option's **label** (`Done`) or its id. A label is matched ignoring case, so `in review` finds `In review`. For a multi-select field, give a list of labels or ids; each entry is matched on its own. This is what you want when a rule is written over [MCP](#building-a-rule-over-mcp) or the API, where an agent knows the label and not the option's id.

A value that is neither an option id nor the label of an option fails the run. The message names the field, what was given and every valid label, for example `"Status" has no option "Shipped". Valid options: New, In review, Done.` The failing action writes nothing. Actions that ran before it in the same rule are not undone, and in **Create many records** the records already created for earlier items stay.

A token is expanded first and the result is then matched, so a token such as `{payload.status}` can supply a label. In **Update linked records** only a token that is the whole value is expanded (such as `{payload.status}` or `@me`); a `{Field Name}` placeholder inside text is not, so it is looked up as written.

### Running an agent on a schedule

Choose **Run an agent** under **Then**, pick the agent, and add an optional instruction for the run. Pair it with **On a
schedule** and the agent works while nobody is signed in. Two things to know:

- **It runs once for each matching record.** A scheduled rule acts on every record its filter selects (up to 500 each
  time), so add a filter, or a sort and limit, to narrow it. The editor warns you when a scheduled rule has none.
- **The rule's author must be the agent's owner or a workspace admin.** A **Run an agent** action, from a rule or a
  button, runs with the agent owner's authority, so StoryOS checks each time it runs that the person who wrote the rule
  (or pressed the button) is the owner or an active workspace admin. Otherwise the run is refused. A rule whose author
  has since been demoted or removed stops running the agent.
- **What runs overnight depends on the agent's AI mode.** A **Non-AI** agent runs by itself. An agent set to
  **Your own AI** does its work when a **Runner** (a program on its owner's computer that drives the owner's own AI
  tool) picks up its job. When the rule fires for a record, StoryOS queues a job for that agent and record. Until a
  Runner is assigned and turned on, the job waits and its Run stays **Queued**; a job nobody picks up within 7 days is
  canceled. See [Agents on your own AI](/concepts/agent-runs/#agents-on-your-own-ai). **StoryOS AI** runs on credits.
  The editor says which one applies when you choose the agent.

A step the agent proposes that needs a person's approval still stops and waits for them. Every run appears in
**Automation runs** and in the Runs database, with the trigger **Automation**.

> **Three different things are called "webhook" here.** *Send a webhook* (above) and *webhook
> received* (below) are per-rule, one action or trigger in a chain of many. A **webhook
> subscription** — Settings → Webhooks, its own signing secret and delivery log — is a separate,
> workspace-wide feature with no rule involved. See the [webhooks guide](/guides/webhooks/).

### Schedule settings

A schedule trigger takes `every` (`minutes`, `hour`, `day` or `week`), and with `every: "minutes"` a
`minutes` value from **10** to 1440; below 10 is refused with a `422`, not rounded up. It can also carry
`weekdays`, a `between` window and a `timezone`, and a rule's response carries `schedule.runs_per_day`, an
estimate for a typical day. When a scheduled rule runs an agent on **Your own AI**, a firing wakes the agent
**once, with no record**, instead of once per matching record. The settings, the window and the wake rule are
in [the Runner guide](/guides/runner/#schedules).

### Who a rule runs for, and where it may write

A rule's approver must be an active member of the workspace (a `422` otherwise). A rule whose actions
create records in, or update linked records in, another database needs at least `contributor` access on
that database to be saved. See [access and roles](/concepts/access-and-roles/) for the exact wording.

**A rule runs as its owner, and checks that person's access every time it runs.** The owner is the person
who created the rule. Before each action StoryOS looks the owner up again, so a change to their access
takes effect on the next run, not only when the rule is next edited. What each action needs from the owner:

| Action | The owner must still be able to |
|---|---|
| Set fields on this record | edit the record that fired the rule |
| Add a comment | comment on that record |
| Notify someone | read that record |
| Create a record, Create many records | add records to the database the action writes into |
| Update linked records | edit each linked record |
| Send email, Call an API, Slack message, Webhook, Post to social, Run an agent | manage automations on the rule's database (the access that saved the rule) |
| Attach a PDF | read the record it draws and edit the record the file goes onto |

If the owner can no longer do that, the action is **refused**: nothing is written or sent, the actions
after it do not run, and the run is marked **Failed**. Its message starts with a code and names the
person and the kind of record, never a title, for example `automation_owner_no_access: Maya Chen can no
longer edit this record, so set_values did not run.` `automation_owner_missing` means the owner has left
the workspace or the rule has no owner. A refusal counts as a failure, so a rule that can never succeed
switches itself off after ten in a row. An email, API call or post that was already queued is checked again
when it is sent, and is not retried if the owner has lost access.

**No action runs on a system database** (Members, the Agents pack), whichever action it is, whether the rule runs
on one or an action writes into one. It is refused with `automation_system_database`.

**A rule that needs a new owner says so as soon as its owner loses access.** Its settings show **Needs a new owner** with
the reason: **no owner**, **left the workspace**, or **no longer has access** (still a member, but demoted or
removed from the database). The flag is read from the owner's access right now, not from the last run, so it shows
on a rule that has not fired since the change and on a rule that is switched off, and it clears by itself if the
owner's access comes back. The workspace's admins also get an in-app notice at the first refused run, naming the
person and the kind of record, never a title, and another if the rule then switches itself off. In the API every
rule carries `needsNewOwner` (true or false) and `needsNewOwnerReason` (`missing`, `left`, `lacks_access` or null);
`ownerMissing` stays true for the first two reasons, and `GET .../automations/{id}` returns one rule with the same
fields. In `get_automation` and `list_automations` they read `needs_new_owner`, `needs_new_owner_reason` and
`owner_missing`. This is a change for rules that were saved before it existed: a rule whose creator was since
demoted or removed used to keep running with that person's old access, and is now refused.

## Taking a rule over

**Taking a rule over makes you its owner**, so every action runs with your access from the next run. It is the
fix for a rule that needs a new owner, and it works on any rule you are allowed to build. In the API it is
`POST /workspaces/{ws}/databases/{db}/automations/{id}/take-over` (no body), and the MCP tool is
`take_over_automation`; both return the rule, with `createdBy` set to you and the flag cleared. In the app, open
**Buttons & automations** from the database's menu: a rule that needs a new owner says so under its name, with the
reason, and a **Take over** button beside it if you can build automations on that database. If the take-over is
refused, the reason is shown under the button.

You need what **creating** that rule would need: build automations on the rule's database (creator or admin), add
records to every other database it writes into, and pass the run-time check for each of its actions as yourself.
A guest, or a member with less access than the rule needs, is refused with `403` and the owner stays as it was. A
rule that runs on or writes into a system database cannot be taken over, because no rule can run there. A rule
that sends email or posts publicly with approval switched off can only be taken over by a workspace admin typing
it themselves, not by an agent acting for one. An agent run credential cannot take a rule over at all.

Taking over changes nothing else. **A rule that switched itself off stays off**, with its failure count, and you
turn it back on once you are happy to own it, which also resets the count. Nobody is notified. The change is
recorded in the audit log as `automation.taken_over`, with who took it over and from whom; filter the log by the
rule's id to see its history. Taking over a rule you already own does nothing.

A **button** runs as the person who pressed it, with the access they have at that moment; pressing never
needed the access to build automations.


## Computing a number

Setting a **number** field, a token expression is **evaluated, not substituted**. So
`{Remaining} - 1` writes `4` when Remaining is 5 — it does not write the text `"4 - 1"` and then
fail validation.

| Goal | Set |
|---|---|
| Count down | *Remaining* = `{Remaining} - 1` |
| Count up | *Times Contacted* = `{Times Contacted} + 1` |
| Derive a total | *Total* = `{Unit Price} * {Quantity}` |

- **Same expression language as [formula fields](/concepts/formulas/)** — same parser, same
  operators, same rules about what an empty value does.
- **Only number targets compute.** A text field still does literal substitution, so
  `{Name} - 1` on a text field writes exactly what it always wrote.

## Anatomy of a rule

**When** (trigger) → **Only if** (condition) → **Then** (actions)

- Triggers: *record created* · *record changes* (optionally scoped to one field — "when State
  changes") · *record linked or unlinked* through a relation · *schedule* (hourly / daily /
  weekly at HH:mm, server time, or every N minutes) · *webhook received* (an inbound URL the outside world POSTs to).
- Condition: any filter the [views](/concepts/views/) support; for scheduled rules the condition
  **is the selection** — the rule runs over every matching record, or the top/bottom N of them
  when the rule also carries a sort (below).
- Actions: the eleven above. Each action can also carry its **own** condition, checked against
  the record just before that action runs — so a rule can validate first and only then fire an
  email or an API call. A failed per-action condition skips that one action and the rest still run.
- **Turning a disabled rule back on re-checks it.** Its stored actions are validated again, so a rule
  whose email or API connection was deleted while it sat switched off is refused when you enable it,
  instead of being switched on and failing later in the run log.

## Notifying a specific member

**Notify a person** can name one workspace member directly — useful when the record has no person
field, such as a public careers-form submission that should alert a particular hiring lead. In the
rule editor the recipient picker lists the workspace's members; over the API and MCP the target is
`@member:<user id>` (ids come from `list_members`).

- **Checked when you save.** The id must belong to an **active** member of this workspace; a
  non-member, or someone who has since been removed, is rejected with a clear message rather than
  silently accepted.
- **A webhook-triggered rule can still only notify `@me`** — it has no triggering record to resolve
  a person from, and the specific-member target doesn't change that.
- Rules already using `@me` or a person field work exactly as before.

## Seeing a rule as a diagram

Every rule row has a **Diagram** toggle, next to Runs and Delete — it expands the exact anatomy
above (trigger → condition → actions) as a read-only flow diagram, in order, so you can see what a
rule does without reading a form top to bottom.

- **Read-only, by design.** Nothing in the diagram drags, connects, or deletes — it's a projection
  of the rule's existing configuration, not a second place to edit it. **Edit in form** underneath
  jumps to the same rule editor every rule already has.
- **A per-action condition renders as a branch** on that action — a dashed "Only if …" callout
  under the step it gates — the same way the rule-level condition renders above the first action.
- **A "Create records" action shows a fan-out icon**, since it can produce more than one record per
  run, unlike every other action.
- **A trigger or action type the diagram doesn't recognize still renders honestly** — its raw type
  name, with a small *"(diagram can't draw this one yet)"* note — rather than failing to open. A
  rule the diagram can't fully draw is still a rule you can read and still one you can edit.
- A `record_linked` trigger names its relation field and, when set, whether it fired on **link**,
  **unlink**, or either.

## Editing a rule's actions on a canvas

When you edit a rule, its actions can be shown as a **List** (each action's full settings, as
always) or as a **Canvas** — the same trigger → condition → actions picture as the diagram above,
but editable. A **List / Canvas** switch sits above the actions.

- **Reorder** by dragging an action by its handle; the order you leave them in is the order they
  run.
- **Add action** at the bottom opens the same grouped list of action types the List view offers,
  with the same starting defaults.
- **Remove** is on each action (the trash icon).
- **Edit settings** on an action switches you back to the List, focused on that action — the
  canvas moves and adds steps; the List is still where an action's fields are filled in.
- **It's one rule, not two.** Both views edit the same list of actions, so switching never loses
  anything and a rule you open and save without changes is identical whichever view you last
  looked at.
- **The trigger box names the schedule.** For an **On a schedule** rule it reads, for example,
  "Every day at 09:00 (server time)", "Every hour (server time)" or "Every 30 minutes, 09:00-17:00, Mon-Fri
  (Europe/Kyiv)". It gives the interval, the weekday or weekdays, the active window and the time zone, and
  it says "server time" when the rule has no time zone. A weekly rule reads "Every week on Mon at 09:00".
  A rule with no interval reads "On a schedule". It is a label only; the editor's trigger settings are
  where you change the schedule.
- **Deliberately simple.** A rule is a straight line of actions with, at most, one optional
  condition on each — there are no loops, no parallel branches and no rejoining paths.

## Creating or upserting a record

A **Create a record** action can be configured to **match an existing record on a [unique
field](/concepts/databases-and-fields/#preventing-duplicate-values) instead of always inserting** —
the same match-or-create logic the `upsert_record` MCP tool exposes, so a rule that runs on a
schedule against a CRM export, say, doesn't create a fresh duplicate every time it sees an email
address it's already recorded. A match either **updates** the existing record with the rule's
values, or (configured to **skip**) leaves it untouched — useful when the rule should only fill in
records that don't exist yet, never overwrite ones that do.

**This is API/MCP-only today** — there's no toggle for it in the rule editor's own UI yet, so
configuring it means setting `upsert: { key_field_id, on_match }` on the action directly through
`create_automation`/`update_automation`.

## Acting on a leaderboard, not every match

A **scheduled** rule can carry a **sort** (up to 3 keys, the same sort spec a
[view](/concepts/views/) uses) and a **limit** (capped at 200), turning "every record where
State = Published" into "the top 5 of them, by engagement." A sort with no limit still orders the
selection; a limit with no sort just caps it — neither implies the other. The rule editor's
**Select** row carries both: the same sort picker views use, and a record-count field that states
the 200 ceiling right next to it — "records (up to 200) — leave blank for no cap" — so the limit
you're not allowed to exceed is visible before you save, not discovered as a rejected save.

**Every other trigger rejects both fields outright.** "Top five" means nothing for a rule firing on
one just-created or just-changed record, so a non-scheduled rule's editor shows a short explanation
in place of the sort/limit controls instead of a silently absent one — and `sort`/`limit` are
refused on save regardless, whether they arrive alongside the trigger or get patched onto a rule
whose trigger already isn't `schedule`.

- **Ties break on record id, ascending** — the same deterministic tail an ordinary paginated query
  already uses. A record with no value on the sort field sorts **last**, regardless of ascending or
  descending.
- **A renamed, retyped, or deleted sort field fails loudly.** That tick's run is logged as an
  **error** naming the field — never a silent reorder and never a silent no-op — and nothing runs
  for that rule until the sort is fixed.
- **A sort without an explicit limit still caps at 500** (the same ceiling an unsorted scheduled
  rule already had) — 200 is the ceiling on a limit *you set*, not the default when you leave it
  unset.
- **Each selected record's rank is on its run row** (`selection_rank`, via `get_runs` or the
  workspace-wide runs endpoint) — "why did it pick these five" reads directly off the log, not a
  re-derivation from the rule's current sort.

## Sending email

An email action needs a **connection** — StoryOS never sends as an address you have not proved
you own. Set one up at **Settings → Integrations → Email** (Resend or SMTP), including a from-address;
for Resend, on a domain Resend has verified for that key. The connection's own from-address is
what the mail sends as. You cannot type a `from` on the action.

Fields: `to` and `cc` (comma-separated, templated), `reply_to`, `subject`, and a markdown body.
All of them interpolate `{Field Name}` and `{payload.…}` tokens.

**Approval is on by default, and the default is decided at run time.** When you have not set the
approval flag either way, StoryOS renders the recipients and checks them: if every resolved
address belongs to a member of this workspace, the email sends immediately; if even one address
is external, the send waits for a human approval. Setting the flag explicitly wins — but
only a workspace admin can save an email action with approval turned *off*. Any member can turn
it on. One exception: when the change that fired the rule was made by an agent running on a Runner,
the email is held even with approval off, unless every recipient is a member
([below](#when-an-agents-write-fires-a-rule)).

What goes wrong, and what you will see:

- Connection missing or deleted → the rule refuses to save: *"send_email references an unknown connection"*.
- Connection is not Resend or SMTP → refused, naming the provider you actually picked.
- Connection has no from-address yet → refused, telling you to reconnect it with one.
- Non-admin turning approval off → *"Only a workspace admin can turn off approval for a send_email action."*

## Calling an API

Method (`GET`/`POST`/`PUT`/`PATCH`/`DELETE`), a templated URL, optional headers, optional body.
The URL is a template, so `https://api.example.com/orders/{payload.id}` is legal — which means
the host is only checked when the request is actually sent, not when you save the rule.

**Auth belongs on a connection, not in the action.** Create an `http` connection (bearer token,
basic auth, or a set of headers) and reference it. Its credentials are merged into the request
at send time only; they are never written into the stored rule and never appear in a run log.

**Capture** reads values out of a 2xx JSON response and writes them onto the record. Each capture
row is a dot/array path (a leading `$.` is stripped, so jq-style paths work) and a target field.
Up to 10 rows.

What goes wrong, and what you will see:

- **Any status ≥ 400 fails the action**, with the status and a body snippet in the run log.
  5xx and 429 are retried with backoff; 4xx is not.
- A blocked host (StoryOS refuses to call private/internal addresses) fails **without** retrying —
  it is a refusal, not a blip.
- The response body is capped at 1 MB, and the logged result or error at 8 KB.
- If capture cannot parse the response as JSON, the *request still counts as successful* and the
  run records a separate `capture_error` — the call happened, the fields did not update.

## Attaching a PDF

**Attach a PDF** makes a PDF and puts it in a file field on the record that triggered the rule. A
later **Send an email** in the same rule can attach that field, so the email carries the PDF without
anyone downloading it first.

| Setting | What it does |
|---|---|
| **Make a PDF of** | **This record**, or the record linked through one relation field. The relation must hold exactly one record: none, or several, fails the run instead of picking one for you. |
| **Attach it to** | A file field on this database. |
| **File name** | Merge fields and `{date}` (today, UTC) work. The default is `{title} · {date}`. The name is made safe: no slashes or `..`, at most 120 characters, and it always ends in `.pdf`. |
| **If a file with that name is already there** | **Skip** (the default), **Replace**, or **Add another**. Skip is why a second firing of the same rule does not attach the file twice. |

The PDF shows the record's title, its fields in the order the record page shows them (a field hidden
on the record page stays out, and so do empty fields), then its description. Comments and activity are
not included. Images in the description are read from your workspace's own files; a link to a picture
elsewhere appears as a placeholder.

**Whose access it uses.** The rule's **owner**: the person who created it, not whoever switched it on.
Every time the rule runs, StoryOS checks that this person can still read the record being drawn and
can edit the record the file goes onto. If not, no PDF is made, nothing is attached, and the run fails
with a sentence such as "No PDF was made: Maya Chen cannot read the linked record, so it was not
rendered." The sentence names the person and the kind of record, never its contents. A rule whose
owner has left the workspace, or has no owner, makes nothing. Records in a system database (Members,
Agents) are never drawn. A button press uses whoever pressed it.

Every other action now checks its owner the same way on each run, see [Who a rule runs for](#who-a-rule-runs-for-and-where-it-may-write); attaching a PDF also needs the record it draws to be readable.

**When it fails, the rest of the rule stops.** The failed action is recorded on the run and the
actions after it do not run, so an email that was meant to carry the PDF is never sent without it.
These are the reasons, each in a sentence on the run:

- The server has no PDF renderer, or it is not answering. A rule with this action also **cannot be
  switched on** in that state; you can still save it switched off. See
  [PDF export](/self-hosting/pdf-export/).
- Rendering took too long, or the renderer could not render the record.
- The PDF is larger than a file on a record may be.
- Too many PDFs are waiting. Each workspace queues up to 25 renders, one is made at a time, and the
  26th is refused with "Too many PDFs are waiting (25); this one was not made", never dropped quietly.

Nothing is half-attached on any of these. A replaced file is removed only after its replacement is in
place. This action cannot be held for approval and cannot be used in a rule that starts from a
webhook, because it needs the triggering record.

**Watch for rules that fire on any update.** Attaching a file is itself an update to the record. A rule
that fires on *every* field change and uses **Add another** attaches again each time it re-fires, up to
the loop guard. Watch one field instead, or leave the setting on **Skip**.

## When an agent's write fires a rule

When an [agent running on a Runner](/concepts/agent-runs/#agents-on-your-own-ai) changes a record
and that change fires a rule, the rule's actions that reach **outside StoryOS** are held for a
person's approval, **whatever the action's "require approval" setting says**. The held actions are
**send email**, **send a Slack message**, **send a webhook**, **call an API** and **post to social**.
Nothing leaves until someone approves.

- **Email to members only is the exception**, and it is not held by default: if every rendered
  recipient (to and cc) is a member of the workspace, it sends as configured. A recipient taken from a
  field counts as what the field holds now, which the agent may have just written.
- **The agent's own [approval policy](/concepts/approval-gates/#when-an-agents-write-fires-an-outward-action)**
  can hold more: a policy that lists `email` also holds an email to members.
- **The Inbox card names its cause**: *Caused by agent "Sales assistant" (run 42, on Ievgen's MacBook): …*.
  The approver is the approver set on the rule, otherwise the rule's creator.
- **Approving sends it.** Approving a held webhook or Slack message sends what was frozen when it
  was held, and approving a held email or API call queues it from that same frozen snapshot.
- **Not covered:** a change made through an ordinary personal access token, or by an agent that
  StoryOS itself runs, behaves as before: the rule's own setting decides.

Destinations an admin fixed in advance are not held. They run as configured and are **logged with
the agent**; see [what the logs show](/concepts/approval-gates/#destinations-an-admin-fixed-in-advance).

## What a webhook-triggered rule cannot do

A rule triggered by **webhook received** has no triggering record, so it can only run actions that
do not need one: *create a record*, *create many records*, *send a Slack message*, *send a webhook*,
and *notify a person* (`@me` only). Saving any other action on such a rule is refused, and the error
lists what is allowed. **Email and API calls are not available on a webhook-triggered rule** — have
the webhook create a record, and let a record-created rule do the outbound work.

## Triggering a rule from another tool

Pick **A webhook is received** as the trigger, save the rule once, and it gets its own URL and
secret. Paste the URL into whatever should trigger it — Typeform's *Connect → Webhooks*, or a
Zapier/Make "Webhooks" action. Both the URL and the secret have a **Copy** button, and
**Regenerate** mints a new pair (the old one stops working immediately).

`{payload.…}` tokens read the delivered body in any action field: `{payload.email}`, or
`{payload.answers.0.value}` for something nested. The panel shows the **last received payload** to
find the path you need.

Signing is optional: sign requests with the secret (`X-StoryOS-Signature: sha256=…` plus
`X-StoryOS-Timestamp`) and StoryOS verifies them. Unsigned requests are still accepted, which is
what lets a no-code tool call the endpoint with nothing but a URL.

## Recipes

| Goal | Rule |
|---|---|
| Escalate urgent tickets | When **State** changes · only if State is *Urgent* · add comment "⚠️ {Title} needs eyes" |
| Auto-stamp start dates | When **State** changes · only if State is *In Progress* · set *Started* = `@today` |
| Close stale Done work | Every day at 03:00 · only if State is *Done* · set *Archived* ✓ |
| Kickoff checklist on new client | When a record is created (Clients) · create a record in Tasks "Kickoff {Title}" linked back |
| Email the client when work ships | When **State** changes · only if State is *Delivered* · send an email to `{Client Email}` |
| Enrich a new lead | When a record is created · call an API `GET https://api.example.com/lookup/{Domain}` · capture `company.size` onto *Headcount* |
| One task per sprint day | When a Sprint is created · create many records, count `{Length In Days}`, title "Day {index}" |
| Auto-assign triage | When a record is created · set *Assignee* = `@me` |

## Semantics worth knowing

- **Attribution**: runs act as the rule's creator; activity shows their name on the changes.
- **Loop guard**: an automation's own writes can trigger other rules **at most one more hop**
  (depth 2). Deeper cascades are skipped and logged — a rule can never ping-pong forever. One
  narrow exception lets a countdown finish; see below.
- **External actions are queued, not inline.** Email, API calls and agent runs are handed to a
  durable job runner rather than run during the record's save, so a slow or flaky endpoint retries
  with backoff instead of stalling the write or firing twice on a retry.
- **Auto-disable**: 10 consecutive failures switch a rule off (banner in the panel); editing the
  actions or re-enabling resets the streak.
- **Run log**: every execution (ok / error / skipped / skipped_quota) with duration is kept for 90
  days, queryable across the whole workspace at `/w/:ws/runs`.
- **Dry run**: `POST …/automations/:id/test { record_id }` answers "would this run?" without writing.
- **CSV imports do not fire automations** (mass-import safety).
- Scheduled rules process up to 500 matching records per tick and note truncation in the server log.

## Building a rule over MCP

`list_automations`, `get_automation`, `create_automation`, `update_automation`, `delete_automation`
let an agent author a complete rule end to end — trigger, condition, and all 1–10 actions — not
only trigger it or read its run history. All five are **admin-scoped only**: a read- or
write-scoped token never sees them, matching the same restriction the app's own rule editor sits
behind. `delete_automation` requires an explicit `confirm`.

These tools call the **same validation the in-app rule editor uses**, so there's no second,
looser path to an inconsistent rule — an unresolvable field or connection reference comes back as
a structured error, never a 500.

## When a rule stops itself

A rule whose actions change a record can trigger a rule again. StoryOS bounds that, and the run log
tells you which bound you hit.

### The ordinary limit: depth 2

An automation's own writes get **one more hop** and no further. Anything deeper is skipped and
logged, so a pair of rules cannot ping-pong forever and a rule cannot re-trigger itself endlessly.

In the run log this reads:

> `depth 2 — loop guard (rule "Escalate", watching field …); a self-trigger continues past depth 2
> only while its watched number strictly decreases`

The message names the rule and the field it watches, because "something stopped" without saying
what is the version of this that costs you an afternoon.

### The exception: a countdown is allowed to finish

Depth 2 would break the most ordinary counting rule there is. *"When Remaining changes, set
Remaining = {Remaining} - 1"* over a list of twenty items is a rule re-triggering itself nineteen
times — and it is going somewhere, not looping.

So a self-trigger is allowed to continue **while its watched number is strictly decreasing**. Four
conditions, all required:

1. The trigger is **record changes** — not created, not linked, not scheduled.
2. It **watches a specific field**. A rule that fires on *any* change has no single number whose
   descent could mean anything, so it gets the flat limit.
3. That field's value is a **number**, before and after.
4. The new value is **strictly less** than the old one.

**Equal does not count.** A chain writing the same value over and over has stopped making progress
and is still firing, which is the thing the guard exists to stop. Nor does a value that goes up, or
a change to a non-number field — those fall back to depth 2.

Each step is judged on its own, so a chain continues exactly as long as every step of it decreases.

### The ceiling on the exception: 25

Even a converging chain stops at **depth 25**:

> `depth 25 — converging, but hit the absolute ceiling of 25`

**25 is a working number, not a measured one** — enough for a countdown over a sprint's worth of
items, far below anything that would strain an instance. A job that needs hundreds of steps wants
**create many records** or a scheduled rule over a filter, not a self-triggering countdown.
