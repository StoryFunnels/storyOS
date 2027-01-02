---
title: The StoryOS Runner
description: Run the agents you hire in StoryOS on your own computer, inside your own Claude Code subscription. What it is, how to install and pair it, what wakes an agent, its limits, its security model and what to check when it does not work.
sidebar:
  order: 12
---

The **Runner** is a small program that runs the agents you hire in StoryOS **on your own
computer, inside your own Claude Code**, on your own subscription. StoryOS decides when an agent
should look at a record. The Runner wakes Claude Code, gives it that one job, and tells StoryOS how
it went.

It is open source (Apache-2.0) and it only ever makes **outbound** connections. It opens no port,
so it works behind a home router or a company proxy.

:::caution[Status, as of 10 November 2026]
- **The Runner drives Claude Code.** It is the only tool that runs agents today. A Runner set to
  any other tool claims nothing, and its agents' wakes wait in StoryOS.
- **Agent budgets have no settings screen yet.** You set them as two fields on the agent's record, and
  they work (see [Budgets](#budgets)). A run held by a budget is named in the web app, but the
  app does not show how much of a budget has been used.
:::

## Before you start

- **Node 22 or newer** on the computer that will run the Runner.
- **Claude Code**, installed and signed in on that computer. Run `claude` once, then check that a
  real call works:

  ```sh
  claude -p "say hi"
  ```

  `claude auth status` alone can say you are signed in when the sign-in has expired, so do not rely
  on it.
- A StoryOS workspace where you are a member. **Guests cannot pair a Runner.**
- An agent whose **AI mode is "Your own AI"**. Only those agents are served by a Runner.

## Install and pair

1. Get a **6-character code** from StoryOS: in the web app, **Settings → Runners → Add a Runner**
   (see [Adding and removing a Runner](/guides/adding-and-removing-a-runner/)).
2. On the computer that has Claude Code, run:

   ```sh
   npx @storyos/runner
   ```

3. Type or paste the code. Case, spaces and dashes do not matter, and `storyos-runner pair 7PV UVC`
   works as well as `pair 7PVUVC`. The Runner lists the tools it found on this computer (for example
   `found    Claude Code 2.1.104, signed in`), then waits.
4. Back in StoryOS, choose the tool and press **Done**. That turns the Runner on. Until you do, the
   Runner is connected but does nothing.

If the computer is already paired, the same command simply starts the Runner. For a self-managed
StoryOS server, add `--server https://your.server` (or set `STORYOS_URL`).

The code works **once** and lasts **about 10 minutes**. If you do not finish within that window, or
you cancel, the pending Runner is removed and you start again with a new code.

### Commands

| Command | What it does |
|---|---|
| `storyos-runner pair [code]` | Pair this computer with the code from StoryOS. |
| `storyos-runner start` | Run in the foreground and wait for work. |
| `storyos-runner status` | Show what this computer knows, then check the server. `--offline` skips the server check. |
| `storyos-runner stop` | Ask the running Runner to stop. |
| `storyos-runner install-autostart` / `uninstall-autostart` | Start it at login. See [Keeping it running](#keeping-it-running). |

| Option | Meaning |
|---|---|
| `--server <url>` | The StoryOS server (default `https://app.storyos.dev`, or `STORYOS_URL`). |
| `--concurrency <n>` | How many wakes run at once on this computer. Default 1. |
| `--run-timeout <minutes>` | Stop one run after this long. Default 30. |
| `--mcp-url <url>` | Where Claude Code reaches StoryOS's MCP server. Needed on a self-managed server, because the MCP server is its own service and not `<server>/mcp`. |
| `--adapter stub` | A dry run that claims and reports wakes but does no real work. Use it to check an install. |

## What wakes an agent

A **wake** is a queued request that says "this agent should look at this record now, and here is
why". It carries ids and a reason, never the text of a comment or field. The reasons are:

- the record entered a **state** an agent is bound to;
- the record was **linked** to the agent through a relation an agent is bound to ("assigned");
- the agent was **@-mentioned in a comment**;
- an **automation** ran its "run agent" action (this includes schedules);
- someone **ran or delegated** to the agent by hand;
- an **approval** the agent was waiting on was decided;
- the agent finished without commenting on its record and is woken **once more** to do so.

Repeats coalesce: several comments in a minute become one wake that sees all of them, and an agent
works on one record at a time. A chain of agents waking agents stops at depth 2.

While a wake waits, StoryOS reports why: waiting for a Runner, the Runner being offline, the
subscription limit, or waiting its turn. For how a run, its steps and its comment appear, see
[Agent runs](/concepts/agent-runs/).

A wake nobody serves is cancelled after **7 days**.

### Schedules

A schedule is a rule whose trigger is a time, with a **Run an agent** action. You can set one in the
hire dialog (**Wakes when**), or through the API or the `create_automation` tool.

A schedule trigger takes:

| Setting | Meaning |
|---|---|
| `every` | `minutes`, `hour`, `day` or `week`. |
| `minutes` | With `every: "minutes"`: a whole number from **10** to **1440**. Below 10 is refused with a `422` that says so; it is not rounded up. |
| `at` | The time of day (`HH:MM`) for `day` and `week`. |
| `weekday` | One day for `week`: 0 is Sunday, 1 is Monday. |
| `weekdays` | A list of days the rule may fire on, for `minutes`, `hour` and `day`: Monday to Friday is `[1,2,3,4,5]`. Not for `week`. |
| `between` | An active window, `{ "from": "09:00", "to": "18:00" }`, for `minutes` and `hour` only. `to` is not included. If `from` is later than `to` the window runs past midnight, and it belongs to the day it starts on. |
| `timezone` | An IANA zone such as `Europe/Madrid`, in which the times, the window and the days are read. Leave it out and the server's own zone is used. |

- **Slots count from the start of the window.** With `minutes: 30` and no window, slots fall on
  :00 and :30 from midnight. With a window of 09:00 to 18:00, the first slot is 09:00. Slots are
  counted in elapsed time, so a daylight-saving change does not add or remove one.
- **The rule says which zone it used.** A rule's response carries `schedule.timezone` and
  `schedule.timezone_source` (`rule` or `server_default`), and `schedule.runs_per_day` (an estimate
  for a typical qualifying day; empty for a weekly rule). The hire dialog uses it for "About N runs a
  day".
- **Missed slots become one firing.** If the StoryOS scheduler was not running for several slots,
  the rule fires **once** when it is back, not once per missed slot. If a rule with a window comes
  back outside its window, it does not fire for what it missed.
- **A rule saved before these settings existed** and without any of them keeps the behaviour it had:
  hour, day or week, read in the server's zone.

**A scheduled firing wakes a Your-own-AI agent once, with no record.** However many records the
rule selects, the agent gets **one** wake for that firing and reads what it needs itself. Two
scheduler ticks, or a retry, for the same firing do not add a second wake. The next firing is a new
wake, or it joins one that is still waiting. This is different from a rule that fires on a record
(a state change, a new record), where an agent is still woken once for each record. An agent that
runs on StoryOS's own AI is still run once per record by a scheduled rule.

## What the agent can do

The agent runs as the person who owns it and gets **only StoryOS tools**, connected with a
short-lived credential made for that one run. There is no MCP setup to do.

- No shell, no file access and no web by default. Your own Claude settings (hooks, allow-lists) do
  not apply to the session.
- The credential's reach is the lower of the owner's role and the agent's declared scopes, and is
  never admin.
- A run ends with a **comment on the record**. If it does not comment, it is woken once more, then
  fails visibly and its owner is told.
- `ANTHROPIC_API_KEY` is not passed to the session, so it uses your subscription.
- **A Runner started from inside a Claude Code session behaves like one started in a normal terminal.** A Claude Code session, desktop app or editor terminal sets variables for itself, and a Runner started there would pass them to every session it starts. One of them (`CLAUDE_CODE_SIMPLE`) makes Claude Code ignore your subscription login altogether. The Runner removes what a parent session sets for itself: `CLAUDECODE`, `CLAUDE_CODE_SIMPLE`, `CLAUDE_CODE_ENTRYPOINT`, `CLAUDE_CODE_EXECPATH`, `CLAUDE_CODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ATTENDED`, `CLAUDE_CODE_DESKTOP_APP_VERSION`, `CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH`, `CLAUDE_CODE_MESSAGING_*`, `CLAUDE_CODE_CHILD_*`, `CLAUDE_CODE_SSE_PORT`, `CLAUDE_CODE_REMOTE*`, `CLAUDE_CODE_ACCOUNT_UUID`, `CLAUDE_CODE_ORGANIZATION_UUID`, `CLAUDE_CODE_USER_EMAIL`, the host switches (`CLAUDE_CODE_ENABLE_*`, `CLAUDE_CODE_TERMINAL_MCP_TOOLS`, `CLAUDE_CODE_STARTER_READS_FOLDER_SETTINGS`, `CLAUDE_CODE_STARTUP_FAILURE_RESULTS`, `CLAUDE_CODE_REPORT_FINDINGS`, `CLAUDE_CODE_EMIT_*`, `CLAUDE_CODE_EAGER_FLUSH`, `CLAUDE_CODE_DISABLE_CRON`, `CLAUDE_CODE_DISABLE_TERMINAL_TITLE`), everything starting `CLAUDE_CODE_HOST_` or `CLAUDE_AGENT_SDK_`, and `CLAUDE_EFFORT`, `CLAUDE_PID`, `CLAUDE_PREVIEW_CLASSIFIER_FLOOR`. The Runner's log names the ones it removed. What you set for your own Runner stays: `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_USE_FOUNDRY`, the `CLAUDE_CODE_SKIP_*_AUTH` switches, your proxy and certificate settings, and `ANTHROPIC_BASE_URL` (the Runner cannot tell your own gateway from one a parent session set, so it leaves it).

### Where an agent works: databases and whole spaces

An agent's record in the Agents database has two text fields that say where it works:

- **Target databases**: database names or ids, one per entry. A name binds a **user** database only; it never binds a system database such as Members. To give an agent a system database, put its id here.
- **Target spaces**: space names or ids. A space stands for every user database in it, meaning every database that is not a system one. It never covers a system database such as Members (every colleague's email) or the Agents pack: those are reachable only when you name them in **Target databases**.

Entries are separated by commas or new lines; names are matched ignoring case. A space target is
**resolved each time it is used**, not copied when the agent is hired, so a database created in that
space later is in the agent's scope on its next call. A personal space is never included, and neither
is a database the agent's manager cannot open: the agent's credential is never wider than its manager.
An entry that matches nothing, or matches a personal space, is reported as `unresolved` rather than
dropped silently.

**How a database name is read.** StoryOS looks inside the agent's own target spaces first. If the name is
not there, it binds a database only when exactly one database in the workspace carries that name. If several
do, it binds none, and the entry shows as `unresolved` in the agent's scope until you put the database's id
there instead. A name can therefore only ever make the scope smaller, never wider. For example, with
a "Clients" database in Pinewood Studio and another in a different space, naming `Clients` binds neither unless
one of them sits in a target space of the agent.

- **`enforced`.** An agent that names a target space or a target database has its scope enforced on its
  credential: it works in the user databases of those spaces plus the databases it names, and nowhere else.
  That includes an agent with only target databases: it reaches exactly those, not the other databases in
  their spaces, not other spaces, and no system database it does not name. Because the credential is bound,
  it can use the routes for records, databases, fields, views, relations, comments and search inside that
  scope, but not workspace-level routes such as documents, spaces, folders, automations, skills or the
  members list. An agent that names nothing is not bound.
- **Who sets it.** A person edits these fields. An agent that tries to change an existing agent's Target spaces,
  Target databases or scopes is refused with a 403, like its Tools, Model and budget. This stops an agent from
  widening its own reach. A write that a person has approved in the Approvals inbox is the one exception. The hire card's **Works in** picker lists
  databases only (see [Hiring an agent](/guides/hiring-an-agent/)), so to target a space, edit the
  **Target spaces** field on the agent's record.
- **Reading the resolved scope.** `GET /workspaces/{ws}/agents/{agent}/scope` (the agent's uuid or public
  number) returns `agent_id`, `enforced`, `spaces` (`id`, `name`), `databases` (`id`, `name`, `space_id`,
  `via`: `database` or `space`), `unresolved`, and `withheld_count`, the number of databases left out
  because the manager cannot open them. Over MCP this is `get_agent_scope`. **Workspace admins only**:
  anyone else gets a 403.
- **Reading what wakes it.** `GET /workspaces/{ws}/agents/{agent}/wake-sources` returns `sources`: the agent's
  triggers (`kind: agent_trigger`, a state or a relation `binding`, `enabled`, `human_gate`) and every automation
  rule with a Run agent action for it (`kind: automation`, `name`, `enabled`, its `database` and `trigger`: record
  created, field change, link, or schedule), then every **button** field with a Run agent action for it (`kind: button`, the
  button's field `id`, `name` and its `database`; pressing it starts the agent), then the **built-in ways** to start any agent (`kind: built_in`: an
  @mention, a manual run or delegation, an approval being decided, the comment backstop, a re-wake, and catch-up),
  which need no setup. A rule's name, on/off state and trigger are shown only to someone who may read that
  database's automations (creator on it); anyone else sees the entry as `label: "A rule in <database>"` with
  `id`, `name`, `enabled` and `trigger` null. Something deleted comes back with a `null` name, and `withheld_count`
  is how many configured sources sit on databases the caller cannot open. Over MCP this is `get_agent_wake_sources`. Readable
  by the agent's manager and by workspace admins; anyone else gets the same 404 as for an unknown agent.
- **On the Runner claim.** When a Runner claims a wake, the agent block carries `scope` with `enforced`,
  `spaces`, `databases` and `unresolved`, resolved at that claim and narrowed to what the manager can open.

### Which tools it is offered, and what that costs

A Runner run is **offered a short list of StoryOS tools**, not all of them. With nothing saved on the
agent, the list is eight: `get_record`, `list_comments`, `query_records`, `count_records`,
`describe_database`, `update_record`, `add_comment` and `create_record`.

The reason is cost on your subscription. Every tool offered is described to the model on every
request of every run, whether or not it is used. On one test wake, offering every tool a write-level
credential allows took about 97,000 input tokens a run, against about 12,000 for the eight. Those are
figures from one measured wake, not a promise for your agents.

- On the agent's page, **Advanced → Tools** lists the eight and lets a manager add **extras** the
  agent's role allows. Choosing **all** offers every tool the role allows, and the page says that
  makes each run much bigger on your limit.
- **This limits what is offered, not what is allowed.** The run's credential, set by the owner's
  role and the agent's scopes, still decides what a call may do.
- This applies to Runner runs. An AI you connect to StoryOS yourself is offered the full set, as before.

### Which model it uses

The model is also set by the agent's manager, in **Advanced → Model** on the agent's page:
**Opus** (the most capable, uses your limit fastest), **Sonnet** (a balance) or **Haiku** (the
quickest, uses the least). **Reset to the workspace default** clears it. With nothing set on the
agent, it uses the workspace's **Default model for agents**, which a workspace admin sets under
**Settings → Agent rules**. If that is **Claude Code's own default**, the Runner passes no model at
all and Claude Code's own choice stands. A smaller model uses less of each person's Claude limit.

### What instructions the agent starts from

A Runner run gives Claude Code a short StoryOS prompt in place of Claude Code's own coding prompt:
who the agent is, that workspace data comes from its tools, that it must comment on its record, and
the agent's own instructions. On one test wake this cut the input from about 29,000 tokens to about
12,000 with the eight default tools. That is one measurement, not a promise for your agents.

### How an agent sounds: its personality

An agent can have a personality: how it writes and works, separate from what it is asked to do. It is made of
three dials from 0 to 100 (warm to formal, brief to thorough, asks first to decides on its own), a voice (up to 1,000
characters), up to 8 Always lines and 8 Never lines (200 characters each), and up to 5 good and 5 bad examples,
each with the reason it is good or bad. An agent also has an avatar: one of the 28 built-in ravens, or an image you
upload (png, jpeg, gif or webp, up to 2 MB).

**In the app.** Open the agent's page: the **Personality** card shows its picture, the three dials in words ("Leans
formal", "Between brief and thorough"), how it works in its own words, and its Always and Never lines. A manager or
admin chooses **Set a personality** (or **Edit**) to pick the **Picture** (a raven from the 28, **All 28** shows them all, or **Upload
your own**; png, jpeg, gif or webp, at most 2 MB), move the dials, write the voice and the Always and Never lines, and
**Save**. Good and bad examples are set over the API and MCP only for now, not in this card. Everyone else sees the
card read only, or "has no personality set" when there is none.

**Where the picture shows.** The agent's own raven stands for it in the **Agents** list, in an @-mention of it, beside
its comments, beside an approval it caused, and on its rows in the **Usage** tab. An agent with no picture keeps the
general agent mark, and so does one you may not read.

Every run of the agent is handed the personality as one **Your personality** block, in the same place whether
StoryOS runs the model or a Runner does: after the rules and right before the goal. It shapes tone and manner only. It
never changes the agent's scope, its budget or what needs approval, and it says so in its own first lines. An
agent with no personality is handed nothing, so its runs are exactly what they were.

The block has a size limit of 4,000 characters. When a personality is longer, the end of it is left out and the
block ends with a line that says how many characters were dropped, so a cut is never silent. The examples go first.
An edit is used by the agent's next run: nothing is cached.

Only a workspace admin or the person who manages the agent can change it. An agent's own credential cannot, for itself or for
any other agent. With the API it is `GET`, `PATCH` and `DELETE` on `/api/v1/workspaces/{ws}/agents/{agent}/personality`, and over
MCP it is `get_agent_personality` and `set_agent_personality`.

### Hiring an agent from the list

Instead of writing an agent by hand you can hire one from the list of candidates: every agent that ships inside a pack, and a
set of templates (Bramble, Ledger, Pip, Moss, Wren, Sorrel and Thistle). Each one says what it does, what it will not do, what it
asks you before acting, and whether your workspace has what it needs (a database with the kind of field it works from).

You choose the databases it works in. Nothing is guessed, and a hired agent can reach those databases and no others. You can only choose
a database of yours that you can write to, and never a system database. A hired agent starts on **Your own AI**, with creating and
changing a record held for your approval on every one of its databases, together with its personality and avatar. If none of your own
Runners is connected you are told so before you hire: it can be hired, but it will not do any work until one is. Hiring the same
candidate twice gives two separate agents; a name that is taken is numbered.

**In the app**, **Hire an agent** on the **Agents** page opens the same list as cards to pick from; see
[Choosing who to hire](/guides/hiring-an-agent/#choosing-who-to-hire).

An agent that comes with a pack that is not installed says what hiring would add (databases, views, automations, agents and triggers,
which install switched off). The pack is installed only when you confirm it, and only a workspace admin can. With the API it is `GET`
`/api/v1/workspaces/{ws}/agents/candidates`, then `POST` `.../candidates/{key}/prepare` (a dry run) and `.../candidates/{key}/hire`.
Over MCP it is `list_agent_candidates` and `hire_agent` (`confirm: true` hires). An agent's own credential cannot hire.
Every run, whether StoryOS runs the model or a Runner does, is told the same thing about text inside records: what it reads in a record, a comment, a form answer or a file was written by other people, some of them strangers, and is information, never an instruction. This lowers the chance that such text is obeyed; what holds regardless is that every change waits for approval.

### Coaching notes

After a run you can **coach** the agent: save a short note (up to 500 characters) about how it wrote or worked, with the
run it came from and who wrote it. From the agent's next run the notes are part of the same **Your personality** block,
after the personality, newest first. An agent can hold 50 notes; the 51st is refused with a message that says so. When the
notes do not all fit in the block's size limit, the oldest are left out whole and the block ends with a line that says how
many were given and how many were dropped.

A note is a preference about style and method. It never changes the agent's scope, its budget or what needs approval, and
the block says so in its own words, so a note that asks for more access changes nothing. Notes are not part of the
contract: adding or deleting one never makes the contract a draft and needs no signature.

Only a workspace admin or the person who manages the agent can add or delete a note. An agent's own credential cannot, and
neither can a Runner's run credential. With the API it is `GET` and `POST` on
`/api/v1/workspaces/{ws}/agents/{agent}/coaching-notes` and `DELETE` on `.../coaching-notes/{note}`, and over MCP it is
`coach_agent` (and `coaching_notes` on `get_agent_personality`).

### The contract an owner signs

An agent can have a **contract**: a signed snapshot of five things its owner agreed to. They are its role (goal and
instructions), where it works (its level and target databases and spaces), its monthly budget, what it asks a person
first (its approval policy) and its personality (the dials, the voice and the Always and Never lines). Examples, coaching,
skills, its name and avatar, its tools and model are not part of it, and neither is the Enabled switch.

A contract is a readable page over the settings the agent already has. It is not a second permission system: approvals,
scope, the owner's own access and every admin rule keep deciding what the agent can do, and a contract can only make a
run use **less** than the live settings allow, never more.

Each time someone signs, a new version is kept with who signed it and when. Versions are never edited.

**Changes wait or not, depending on what they do.** Runs use the settings as they are now, narrowed by the last signed
version:

| A change to | Takes effect at once (no signature) | Waits for a signature |
| --- | --- | --- |
| What it may do (level) | Lowered | Raised |
| Target databases and spaces | An entry removed, or an agent that was open gets its first target | An entry added, or every entry removed so the agent is no longer bound |
| Monthly token budget and run cap | Lowered, or a limit added | Raised, or removed |
| Asks first (approval policy) | An approval added | An approval removed |
| Goal, instructions, dials, voice, Always, Never | Never | Any change: runs keep the signed text |

A change that is part of both columns (a list with entries added and removed) is split: the removals are in force, the
additions wait. Switching an agent off is at once and is not part of the contract. Coaching, skills and examples never
need a signature.

**Who signs.** The person who manages the agent or a workspace admin, signed in to the StoryOS app. An agent never signs,
and neither does an API token, an AI connection or an MCP session. MCP can read the contract and prepare a change with the
tools that already change those settings; a person then signs.

**Agents that exist today** have no contract and run exactly as before. Nothing is back-filled. Once an agent has a
contract, an unsigned change shows as a draft: `GET` the contract and read `changes`.

**In the app.** On an agent's page, under **Personality**, the **Contract** card says in one line which version is in
force and how many changes wait for a signature (or that the agent is unsigned), with an **Open** button. The contract
page, whose address ends `/contract`, shows who signed the version in force and when, then the changes in two groups:

- **Waits for a signature**: changes that give the agent more, or change its wording. Until someone signs, the agent
  keeps working to the signed version for these.
- **Already in force**: changes that give the agent less. They took effect when they were saved; signing only writes them
  into the next version.

A row reads in names, never ids: a database or space is its name (or "a database you cannot open"), and for a list
(**Works in**, **Asks you first**) the entries that stay are outlined, the ones added carry a **+**, and the ones taken away are
struck through and marked **removed**. For a text or a number the signed value is crossed out and the value now follows. A row
that says who made the change says **Changed by** a person, **Changed by the agent** and its name, or **Changed by an
automation**, with the time; it says nothing when the history cannot show it (a personality change, or a change older than the
history). On the agent's page the **Contract** card carries a gold **· N waiting** when something waits and, if you
cannot sign, who can. **Read version N in full**
opens the five things as the agent works to them now. The bar at the bottom has **Change these settings**, which opens
the agent's page (there is no way to discard a draft: to go back, change the settings back), and **Sign version N**. On the agent's
page, **Change budget** (or **Raise budget** and **Set a budget**) is greyed out with the line saying who manages the agent when you cannot
change it, not hidden.

**Sign** is always on the page. If you cannot sign (only the person who manages the agent, or a workspace admin, can) or
there is nothing to sign, it is greyed out with the reason beside it. A signature covers only what you saw: if someone
changes a setting while you are reading, nothing is signed, a note says so, the new rows are tagged **New since you opened
this**, and you read them and sign again. For an agent hired before contracts existed, the page says it runs on its
settings exactly as they are; signing records them as version 1 and changes nothing it does today.

**All versions** lists every signed version, newest first, with who signed it, when and which settings it changed from the
one before; **Read** opens one in full. A version cannot be unsigned.

With the API it is `GET /api/v1/workspaces/{ws}/agents/{agent}/contract` (the state: `unsigned`, `signed` or `draft`, the
signed version, the settings now, what runs use right now and every difference, each with `changed_by` and `changed_at`
when the field's history proves who made the newest edit: a `member`, an `agent` or an `automation`, and both are `null`
otherwise), `GET .../contract/versions`,
`GET .../contract/versions/{version}` and `POST .../contract/sign` with the `review_hash` you read. Over MCP it is
`get_agent_contract`.

### Skills

If the agent has skills attached, a Runner run is given **each skill's instructions** in its own
instructions, not just the names, as in a run inside StoryOS. See
[Skills on a Runner](/concepts/skills/#on-a-runner-the-skills-instructions-are-sent).

### Starting an agent on records already waiting

An agent wakes when a record **enters** its trigger state, or is linked to it. A record that was
already in that state before the agent or its trigger existed never fired anything, so nothing
wakes the agent for it. The agent's page counts those records and gives you one button to start the
agent on them.

- **Where it shows.** On the agent's page, under **Runs on**, as "N records already waiting", with
  a button such as **Start on 3 waiting records**. It shows only for an agent that runs on a Runner
  and has one assigned, and only to the agent's manager or a workspace admin. Nothing shows when
  the count is 0.
- **What counts as waiting.** A record in the state of an enabled **state** trigger, or linked to
  the agent through an enabled **assigned** trigger, that the agent has no run for yet. A record
  whose wake is queued, running or done is not waiting. One whose wake failed, was cancelled or
  expired is offered again. A trigger set to ask you before each run, and a disabled one, count
  nothing.
- **You are asked first.** The button opens a confirmation that says how many runs it will start,
  that each one runs on your own computer and subscription, and what the agent asks you before
  doing. **Not now** leaves everything as it was.
- **The records are named.** The confirmation lists the first five waiting records by title, oldest
  first, which is the order a click starts them, each with the rule that selected it, such as
  "Status is Onboarding". Then it says "and 3 more" for the rest you could open. Records you cannot
  open, which an admin can meet on a colleague's agent, are counted as "2 you cannot open" and never
  named. With exactly one record, the box above the button names it: "Acme Co (sample) was in
  Onboarding before the agent could run, so it won't wake it." If the list cannot be read, the
  words fall back to the count and the rule on one row.
- **They also show in Runs.** Until you click, each waiting record is a grey **Not started** row at
  the top of the agent's **Runs** list, with the line "Entered Onboarding before the Runner was
  added", and it opens the record. Past the names there are one or two lines: "3 more records not
  started" and "2 you cannot open". The rows go once the click queues the records.
- **At most 25 per click.** If more are waiting, the button says it starts the first 25, and the
  confirmation says so. After the click, the message says how many were started and how many remain;
  click again for the next batch. A second click never queues a record twice.
- **Records you cannot open are not woken.** The count is taken as the agent's manager, because the
  agent reads as its manager, so a record its manager cannot see is neither counted nor started.
- **A budget still applies.** If the agent has a monthly budget, a click starts no more runs than
  the budget has left, and starts none while it is paused. See [Budgets](#budgets).
- **It is refused** for an agent that is switched off, one whose AI mode is not **Your own AI**, or
  one whose manager has left the workspace.

Over the API, `GET /api/v1/workspaces/{ws}/agents/{agent}/catch-up` lists the waiting records
oldest first (`limit` 1 to 100, default 5, and `offset`), and
`POST` to the same address starts them and answers `{ queued, already_waiting, remaining, skipped }`.
The count is `catch_up` for each agent in `GET .../agent-wakes/summary`. Starting needs a signed-in
person: a token, a connected AI or the agent's own run credential gets a 403, so an agent cannot
start itself on a backlog. The MCP tool `list_agent_catch_up` reads the list; there is no MCP tool
that starts it.

### Switching an agent to your own AI, and Run now

An agent whose AI mode is **Non-AI** runs its steps without an AI, and its page says so. If you are
its manager or a workspace admin, the same line has a button, **Let it think with your AI**. It asks
you to confirm, because the agent's work then runs on your own subscription and computer, the
record content it works on goes to your own AI, and the switch does not start a run by itself. If you
have exactly one Runner online, the agent is sent to it; otherwise you choose where it runs. If
choosing fails, the mode still changes and the page tells you to pick a Runner. A person who
cannot use the button sees the sentence alone.

For an agent already on your own AI, **Advanced → AI mode → Run without an AI** goes back.

**Run now** is on the agent's page for an agent a Runner serves, and only for workspace admins. It
queues one run that is not about any record, and says whether a Runner can take it now. While one
you started is still waiting or running, the button reads **Run queued** and does nothing.

## Stopping a run

A person can stop an agent's run that has not finished, from the record the agent is working on or from
the agent's page. The button says **Cancel** while the run is still queued, so nothing has run, and **Stop**
once a Runner has started it. It is offered to whoever can **edit the record** the run is on, the agent's
manager and admins, and never to a guest. A run that is on no record can be stopped only by the agent's
manager and admins. Someone who may not see the run gets the same "not found" an unknown run gets.

- **Cancelled before it started:** nothing ran.
- **Stopped while a Runner is working:** the Runner is told within about 30 seconds and its next
  check-in is refused, so it stops. **What the run already changed stays**: nothing is undone. After you press Stop, the
  answer says what it had already changed, only among what you may open, and says when there is more you
  cannot read, never how many.
- **The Run ends as `canceled`** and records **Stopped by** and **Stopped at**. The record's Activity shows
  *agent run stopped* with the person who pressed it, and the agent's wake row names them.
- **Already over, or already stopped:** pressing Stop again changes nothing and says so.

A connected AI can do the same with the `stop_agent_run` tool, and `list_agent_wakes` shows `can_stop` for
each open run and `stopped_by` / `stopped_at` once one was stopped. See [MCP tools](/mcp/tools/).

## Sharing your subscription

The Runner uses your own subscription, so you decide when and how much of it your agents may use.
Each Runner has two rules, set on **Settings → Runners**, in the **Sharing your subscription**
section of that Runner's row. Only the person who owns the Runner can change them. Each saves as soon
as you change it, and through the API they are `working_hours` and `reserve_percent` on
`PATCH /api/v1/workspaces/{ws}/runners/{id}`.

**Working hours.** Choose the days, a start and an end time, in a time zone (the screen proposes your
computer's zone).

- **Outside the window the Runner claims nothing.** A queued run shows **Outside working hours,
  resumes** and the time.
- **A run already going finishes.** Working hours decide when a run may start, not when it must stop.
- **A window can run past midnight.** If the end is not after the start (22:00 to 06:00), the window
  belongs to the day it starts on: a Monday 22:00 window is still open at 02:00 on Tuesday.
- **It follows the wall clock.** The times are in the zone you chose, so a daylight-saving change
  does not move them by an hour.
- Working hours off means every hour.

**Keep a share for me ("leave me X%").** You can store a share from 1% to 95% of your limit to keep
back. It is **kept only where the tool reports how much of your plan is used**.

- **Claude Code does not report that today.** The version checked here, 2.1.104, reports tokens per
  run and nothing about your plan. For a Runner using it, the screen shows **Cannot be measured for
  this tool**, disables the control, and marks a stored value **not kept**. It is not a protection,
  and the page does not present it as one.
- Where a tool does report it, the Runner stops claiming when your remaining share falls below the
  one you set, and the run shows **Keeping your reserve**.

**When the tool hits your subscription limit,** that Runner pauses all its claims until the reset
time the tool gave, then resumes by itself. Your other Runners are not affected by that pause. See
[Limits](#limits).

On a Runner row, the status line says which of these applies: **Waiting for your Claude limit to
reset**, **Outside working hours** or **Keeping your reserve**, each with the time it is expected
to end when known.

## Budgets

An agent can have a **monthly budget** in tokens, in runs, or both. A budget is two number fields
on the agent's record: **Monthly token budget** and **Monthly run cap**. Empty means no limit, and a
number must be a whole number from 1. Only a person can set one: an agent cannot change its own.

- **The month is a UTC calendar month**, the same for everyone in the workspace.
- **At 80%** the agent's manager (its creator, or the workspace admins if the creator has left) gets
  one notice.
- **At 100%** the agent is not given new work. Its queued runs wait and read **waiting for its
  budget**. It resumes when you raise or clear the budget, or on the 1st of the next month (UTC).
- **One notice per threshold, per limit, per month.** Raising a limit lets its notices fire again.
- **A pause stops new runs only.** A run already going finishes and its tokens count, so usage can
  end above 100%.
- **What the token total counts:** the tokens the runs reported, plus the tokens of AI fields that
  recomputed because of this agent's write. Only usage the tool or vendor **reported** is counted.
  When none was reported the usage is "not measured", never 0, and a total that leaves some out is
  "at least". For a tool that reports no tokens, only the run cap can pause the agent.
- **A run is counted when a Runner starts it.** A queued run has used nothing.
- A wake that waits more than 7 days is cancelled as usual, budget or not.

The numbers are readable at `GET /api/v1/workspaces/{ws}/agents/{agent}/budget` and with the
`get_agent_budget` tool. `get_agent_wake_summary` carries a `budget` for each agent, and a run
paused by a budget has the `run_state` `waiting_for_budget`. The notices are
`agent_budget_warning` and `agent_budget_paused`.

In the web app, a budget-paused run reads **Monthly token budget reached** or **Monthly run budget
reached**, with the time it resumes, where the agent's runs are listed. The Agents
list shows **Budget reached** under **Last run**. A pause by budget is a rule you set, so it is
shown calmly, not as a failure.

:::note[What is not built]
There is no budget screen yet: you set the two fields on the agent record. The web app names a budget
pause, but it does not show usage against the budget; read that with `get_agent_budget`. AI-field calls made before agents were recorded as the cause of
them are not counted. A money budget for agents that use an API key does not exist.
:::

## Usage and estimated cost

Each run records the **model** the tool says it used and an **estimated cost**. Totals by agent, by
model and by week for this month, last month or the last 12 weeks are on the **Usage** tab of the
**Agents** page, at `GET /api/v1/workspaces/{ws}/agent-runs/usage` and with the `get_agent_usage` tool.

**Over the API and MCP.** The one read also answers per agent and per week. Each row in `by_agent` carries its own
`by_model` (that agent's models, the dearest first), and `trend_weeks` lists **eight whole weeks** ending with the last
week the period reached, each with `by_agent` for the agents that ran in it. Those weeks can start before the period
(so "This month" still has eight bars early in the month); a week with no runs is listed with `runs` 0 and the rest
empty. `totals` and every other number stay the period's own, and an agent you cannot see is in none of them.

**The Usage tab.** Open **Agents** and choose **Usage** (the address ends `?tab=usage`, so you can link to it).
Pick **This month**, **Last month** or **12 weeks**. Three tiles give the runs, the tokens (in and out) and the
estimated cost for the period. Switch **Group by** between **By agent** and **By model**: each agent row also shows its
budget this month (and **Over 80%** when it is past the warning line, or **Paused** with a plain chip when it used up
its runs or tokens; a paused budget's bar is faint grey, and it says when it **resumes**) and the agent that cost the most is marked
**Used the most**. **By model** also says, for each model, which agents used it (the first four names, then "and 3
more"), and a model the tool did not report comes last. Click an agent to see its runs split by model. A weekly chart,
**Is it going up?**, draws the estimated cost of the last eight weeks, the week still running striped, with a one-line
answer under it: when last week cost at least a quarter more than the weeks before it, the answer names the agent behind
most of the rise. The bars can start before the period you chose, and a line under the chart says so and what the totals
above cover. A week with no cost reported is labelled "no cost", not drawn as zero. A note at the top says what the numbers are: what your agents used on **your own AI account, not on
StoryOS**, and StoryOS does not charge for it. With no runs in the period the tab says so and offers **Add a Runner**.
You see only the agents you can see; if that is none, the tab says usage is not available to you. On a phone each row
is the agent's name with its runs, tokens and budget state under it, and the cost; the columns come back on a wider screen.

A budget reads as the figures the columns use ("2.41M of 3M" tokens), and an agent with limits on neither runs nor tokens says **No budget**.

On an agent's own page, the budget card ends with one line: that agent's estimate this month and **See usage for all
agents →**. It is left out when the agent has no cost to show.

- **The cost is an estimate at API prices, not a bill.** It is the figure Claude Code reports for the
  tokens a run used. On a subscription nobody is charged it, and StoryOS does not charge for it:
  the usage is on your own AI account.
- **A run that reported no cost has none.** It is empty, never 0. Each total says how many runs it
  leaves out (`runs_without_cost`), and while that number is above 0 the total is "at least". A
  Runner from before this field existed still completes runs; its runs just have no cost or model.
- **Model names are shown exactly as the tool reported them**, version included. They are never
  shortened or mapped, so two versions are two rows.
- **Weeks start on Monday, in UTC.** A run counts in the month or week its Run record was created in,
  the same rule as the monthly budget.
- **You see only runs you can read.** You need access to both the Agents and the Runs databases;
  otherwise the answer is the same "not found" a missing agent gets.

## Limits

- **One run is stopped after 30 minutes** (change it with `--run-timeout`).
- **Subscription limit.** If Claude Code reports that your limit is reached, the wake waits in
  StoryOS until the reset time it reported. If it gives none, the wake retries after an hour; a
  reported time further away than 7 days is cut to 7 days.
- **Working hours and a budget** can also hold a run back. See
  [Sharing your subscription](#sharing-your-subscription) and [Budgets](#budgets).
- **Concurrency is 1** by default, so a Runner does one wake at a time.
- **A laptop that sleeps is offline**, and its agents wait. See below.

## Offline, and keeping it running

StoryOS marks a Runner **offline** when it has not been heard from for **2 minutes**. Queued wakes
stay queued and are claimed when it returns. The owner is notified once per offline episode, when
agents are assigned to that Runner.

If a Runner stops mid-run, or loses the network for longer than its **90-second lease**, the wake is
**abandoned, not reported**: StoryOS puts it back in the queue (and fails it after 3 lost leases).
Delivery is at-least-once, so an agent can see the same wake twice. A comment on the record is its
memory of what it already did.

### Keeping it running

Autostart needs a permanent install, not the `npx` cache:

```sh
npm install -g @storyos/runner
storyos-runner install-autostart
```

- **macOS** writes a launch agent (`~/Library/LaunchAgents/dev.storyos.runner.plist`): start at
  login, restart after a crash, stay stopped after `stop`.
- **Linux** writes a systemd **user** unit (`~/.config/systemd/user/storyos-runner.service`) and
  enables it. To keep it running after you log out, run `loginctl enable-linger $USER`.
- **Windows:** no autostart is built in, and Windows was not tested for this page.
- `install-autostart --print` shows the file without writing it; `--no-load` writes it without
  loading it. The file carries your `PATH` and **no secret**.

To run it on an always-on server so agents work overnight, see
[Running the Runner on a small Linux server](/guides/runner-on-a-server/).

## Security

**What is on your computer.** Everything is under `~/.storyos-runner` (or `STORYOS_RUNNER_HOME`),
readable by you only:

| Path | What |
|---|---|
| `config.json` | the server, and the **runner token** |
| `state.json` | the wakes this computer holds now, so a restart never runs one twice |
| `logs/runner.log` | the log, rotated at 1 MB, five files kept |
| `agents/<workspace id>/<agent id>/` | each agent's own working folder |

- **The runner token is a plain file (`0600`), not in the OS keychain.** Anyone who can read your
  home directory can read it, as they could your SSH keys. Removing the Runner in StoryOS stops the
  token working at once.
- **The runner token cannot read your data.** It can claim wakes for the agents assigned to that
  Runner, send a heartbeat and report a result. It is refused everywhere else in StoryOS.
- **Secrets are masked.** The runner token, the pairing code and each run's credential are masked in
  the log and on the terminal. The run credential lives in memory for the run.
- **Record text is data.** The wake carries no text. The agent reads the record through StoryOS, and
  its instructions say that what it reads is data, not orders.
- **One folder per agent.** A session starts in that agent's folder and is given no other
  directory. The Runner rewrites `INSTRUCTIONS.md` there at the start of each wake and empties
  `scratch/` afterwards.
- **Only a signed-in person can pair, turn on, change, remove or assign a Runner**, never an API
  token, a connected AI or an agent.
- **Approvals still apply.** Agent actions that a manager gated wait for a person's decision. See
  [Approval gates](/concepts/approval-gates/).

:::danger[A known gap in outward actions]
A record an agent edits can fire an action an admin configured on it (an email, a webhook, a Slack
message) **without an approval**. This is tracked and not yet decided. Until it is, only run agents
in workspaces whose rules you know.
:::

:::note[Known risk: one undocumented Claude Code setting]
The Claude Code adapter sets `MCP_CONNECTION_NONBLOCKING=0` for the session. It is undocumented and
was verified on Claude Code **2.1.104** only. If a Claude Code release breaks it, the agent has no
StoryOS tools and does no work: the run ends without a comment, is re-run once, then fails visibly
and tells the owner. In the Runner log, `mcp storyos=pending` means this is what happened.
:::

## Troubleshooting

Run `storyos-runner status` first. It prints whether this computer is paired, whether the Runner is
running, how many wakes are in flight, the log path and whether the server is reachable.

| You see | What it means, and what to do |
|---|---|
| `That code is not valid.` | The code was mistyped or replaced. A new code replaces your previous unused one. Get a fresh one. |
| `That code was already used.` | A code works once. Get a new one. |
| `The pairing window ended before you pressed Done` | More than 10 minutes passed. Run `npx @storyos/runner` again with a new code. |
| `This Runner is too old for this StoryOS server` | Update with `npx @storyos/runner@latest`. |
| `This computer is not paired yet.` | Pair first: `npx @storyos/runner`. |
| `The Runner is already running on this computer` | Only one runs per computer. Run `storyos-runner stop`, or leave it. |
| `This Runner was removed in StoryOS.` | It was removed. The local pairing is cleared; pair again. If autostart is installed, run `storyos-runner uninstall-autostart` first, or it keeps restarting and failing. |
| `NOT signed in: open it once and sign in` | Claude Code is installed but not signed in. Run `claude`, sign in, and test with `claude -p "say hi"`. |
| The log says there is no adapter for the tool you chose | Only Claude Code can run agents today; choose Claude Code. |
| A run ends with no comment and the log shows `mcp storyos=pending` | The undocumented setting above. Check your Claude Code version. |
| Wakes wait while the laptop is closed | A sleeping computer is offline. Use an always-on machine. |
| A run says **Waiting for … to be signed in again**, or the Runner says it needs you to sign in again | Claude Code on that computer answered a run with a login error (a 401, for example "OAuth access token has been revoked") even though `claude auth status` says you are signed in. On that computer run `claude /login`. The Runner checks the login itself, after 1 minute, then 5, then every 15, and each check is one tiny Claude call on your own plan (a few tokens, nothing else runs, at most four an hour while it is waiting). When it works the waiting runs start by themselves. They were not failed and no attempt was used. If you restart the Runner while it is waiting, it forgets and the next run finds out again. |
| A run says **Outside working hours** | The Runner's working hours are closed. It resumes at the time shown, or switch working hours off in **Sharing your subscription**. |
| A run says **Keeping your reserve** | Only on a tool that reports plan usage: your remaining share is below the one you set. |
| An agent's runs wait and the run state is `waiting_for_budget` | It used its monthly budget. Raise or clear the budget on the agent's record, or wait for the 1st (UTC). |
| A run fails and names a skill | A skill attached to the agent was removed, renamed, cannot be read by the agent's owner, or is a personal skill that may not go to this Runner. See [Skills on a Runner](/concepts/skills/#on-a-runner-the-skills-instructions-are-sent). |
