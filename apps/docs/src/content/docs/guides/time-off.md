---
title: Time off
description: A team calendar of who is away. Each member marks their own vacation, sick days and days off, sees everyone's, and gets days a year that carry over. An admin sets each person's holidays, allowance and working days. It also shows up as a read-only database beside Members.
sidebar:
  order: 7
---

**Time off** is a team calendar of who is away. Each member marks their own vacation and days off,
and everyone sees everyone's. By default there are no requests and no approvals: an admin marks their
own days the same way a member does. An admin can turn on [approvals](#approvals) so that days wait for a
person's approver. Time off is **off** until an admin of the workspace turns it on.

Admins and members are on the calendar. **Guests are not**: they see no Time off link, no calendar
and no Time off database.

## Turn it on

Only an **admin** can turn Time off on or off. There are three ways to do it:

- **Settings → General**: the **Time off** switch.
- **The one-time offer.** An admin of a workspace with at least one other member sees a small
  **Time off** card in the bottom-right corner once: **Turn on** or **Not now**. Any answer, including
  closing the card, is final for that admin in that workspace. It does not come back after a reload or
  on another device. An admin who is alone in the workspace is not offered it.
- **From a connected AI**: ask it to turn Time off on. It calls `update_workspace` with
  `time_off: true` (see [API and MCP](#api-and-mcp)).

Once it is on, **Time off** appears in the rail on the left for every admin and member, and the
[Time off database](#the-time-off-database) appears beside **Members**.

Turning it off hides the calendar and removes the database. The days everyone marked are kept, and
they are all back when an admin turns Time off on again.

## Mark your days

Open **Time off** in the rail. The calendar is one long strip of weeks: scroll to go across months.

![The Time off calendar for December: teammates' vacations as bars, a half day and a sick day, with public holidays hatched and a balance of 24 days left on the right](/images/time-off-calendar.png)

1. Click a day, then click another day to select the days in between.
2. The card beside the selection counts the **working days** in it (Monday to Friday).
3. Pick the **Type** in the card: **Vacation**, **Sick**, **Unpaid**, or a leave type an admin has named.
   On a single day you can also choose **Full day**, **Morning** or **Afternoon**.
4. Press **Mark as vacation** (the button names the type you picked), or **Day off** to make a swap (below).

For a vacation the card says how many days it **counts** out of your allowance. Sick, Unpaid and named
leave never count. Holidays on your calendar are drawn hatched on their days, with the name on hover, and are
not counted. The panel beside the calendar has a **Your terms** box: allowance, extra days, carried over,
taken and booked, holidays not counted and your working week. A member sees their own, read only.

Your marks are listed beside the calendar. Open one to **Change dates** or **Remove** it. After a
save you can press **Undo**. You can mark days that are already past, so days you took before the calendar
existed can go in too.

You only ever write your **own** days. Your teammates' days are on the same calendar, and listed under
yours as "Name · Vacation".

### The team timeline

Above the calendar, a **Month | Team** switch changes the view. **Team** shows one row per person and one
column per day, a month at a time: use **Previous month** and **Next month**. It opens at the first of the
month and centres on today only in the month that holds it. The choice is kept in the address (`?view=team`), so
a reload or a shared link opens the same view.

Each bar is one stretch of time off, and hovering it gives the person, the kind of leave and the dates.
A **hatched** bar is waiting for approval, a **half** bar is a half day, and a swap shows as **Day off** or
**Day worked**. Public holidays are marked on their days. The timeline is read only: marking days, **Undo**
and your balance stay in the month view. A **Left** column of days left appears only when you may see
everyone's balance (an admin); for a member the column is not there at all.

### What your teammates see

Everyone on the calendar sees **who is away, when and what kind of leave it is** (vacation, sick, unpaid, a named
type, a swap). What stays yours is the **balance**:

- **You and admins** see everything, including the balance.
- **A teammate sees a booking that is waiting for approval** as waiting, but not who approves it or the note you wrote.
- **A teammate never sees your balance**: not your days left, carried over, taken or booked. They do see
  your public holidays, so they can see when you are off for a national day.
- An approver sees the days left of the person asking, on the request (see [Approvals](#approvals)).

### Swaps

A **swap** is a day off that you work back on another day, such as taking Friday off and working the
Saturday after. Select the days off, press **Day off**, then pick the day you work instead for each one.
A swap never takes from your vacation days.

## Kinds of time off

| Kind | What it is | Counts against your days? |
|---|---|---|
| **Vacation** | A range of days | Yes: its working days, minus your holidays |
| **Sick** | A range of days | No: tracked and shown, never subtracted |
| **Unpaid** | A range of days | No |
| **Named by an admin** | Any extra type, such as "Study leave" | No |
| **Swap** (Day off) | Days off, each worked back on another day | No |

Sick, Unpaid and the named types are marked like a vacation and show on the calendar and in the
[Time off database](#the-time-off-database); they never change your balance. A **half day** can be
marked on any of them: a single day, morning or afternoon. A half-day vacation takes **0.5**.

## Your balance

Until an admin sets something for you, the rule is:

- Everyone gets **24 vacation days a year**.
- A vacation takes only its **working days**: Monday to Friday. Saturday and Sunday are not counted.
- **What you don't use carries over**, and keeps adding up from year to year. Your count starts in the
  year you joined the workspace, and never before 2026.
- Days planned for later in the year count as soon as they are marked.
- Taking more than you have is allowed. The balance goes below zero, and the next year starts lower.

The panel beside the calendar shows the days you have left, and "+N carried over from" last year when
that is not zero.

## Approvals

Approvals are **off** until an admin turns them on. With nothing set, time off counts as soon as it is added,
exactly as above.

**Turn them on:** an admin opens **Time off** in the rail, then the settings icon at the top
(**Time off settings**, admins only). There are two switches:

- **Bookings need approval**: new and changed time off waits for the person's approver.
- **Sick leave skips approval** (on by default): sick days are rarely asked for in advance.

![Time off settings: the default public holidays and annual allowance, and the two approval switches, Bookings need approval and Sick leave skips approval](/images/time-off-settings.png)

**Choose who approves whom:** on the person's **Time off** tab in **Settings → Members**, pick their
**Approver**. A person with no approver is not asked: their days count as soon as they are added. Admins can
approve anyone's time off, and **nobody approves their own**.

**What happens:**

1. With approvals on, a new vacation or other leave, or a change to the dates of an approved one, is
   **pending**. It shows as pending on the calendar, is counted as requested rather than used, and the approver
   gets an Inbox item and an email. Cancelling never needs approval.
2. The approver opens **Time off → Requests** (the button appears when there is something to see). **Waiting for
   you** lists each request with the person's **days left** and who else is off then. They press **Approve**, or
   **Decline** with an optional note.
3. The person gets one notification for the decision. A declined request disappears from the calendar; the
   person sees the approver's note under **My requests**, and can **Dismiss** it or **Request other dates**.
4. If a request is still waiting after **three working days**, the approver gets one reminder. If the approver
   has left the workspace, the request stays pending and the admins are asked.

![The Requests page: Priya's pending vacation with her days left before the request and her note, with Decline and Approve buttons](/images/time-off-requests.png)

**Decided.** On **Time off → Requests** an approver also has a **Decided** tab next to **Waiting**: the
requests they approved or declined, newest first, each with who asked, the days, the decision, who made it and
when, and both notes. An admin sees everyone's decisions. It shows decisions from the last 12 months, says
which dates it covers, and **Show more** loads older ones. Time off that was approved automatically, because
approvals were switched off, says so. A person's own **Approved** requests are listed under **My requests**
the same way. The history is read from the audit log, so it keeps a decision even after the booking is changed
or removed (it then says "Days since removed").

You can add a short note (up to 500 characters) when you ask. The approver sees it on the request; teammates do
not.

**Turning approvals off** while requests are waiting asks first: it approves all of them, and they count from
then on. Every decision is a line in the audit log. A person's notes and
decisions are in their data export and removed when they are erased.

## Terms: set by an admin, person by person

Deals differ between people and between countries, so an **admin** can set each person's **terms**,
their own included. Nobody else can: a member can read their own terms but not change them, and a
guest has no Time off at all.

**Where:** an admin opens **Settings → Members**, picks the person and opens their **Time off** tab (next to
**Access**). It shows the balance as the server counts it and the settings below: **Public holidays**, **Annual
allowance**, **Extra days**, **Working days** and **Carry over**. **Save** sends everything changed in one go. To
give someone the same deal as a colleague, **Copy settings from…** lets you choose a person and which parts to
copy; extra days are never copied.

![A person's Time off tab: the 2026 balance, public holidays for Ukraine, the annual allowance, extra days and working days](/images/time-off-person-terms.png)

| Term | What it does | Default |
|---|---|---|
| **Holiday calendar** | A country preset (**Ukraine**, **United States**, **Philippines**), plus single days the admin adds or removes for this person | None: no holidays |
| **Allowance** | Vacation days a year, in steps of half a day (0 to 366) | 24 |
| **Working days** | Which weekdays the person works, for part-time | Monday to Friday |
| **Carry-over** | Whether unused days carry into the next year | On |

**Holidays are never working days.** A vacation takes only the days that are one of the person's
working weekdays and not one of their holidays. A holiday that falls on a weekend changes nothing
(the day was not a working day anyway); for someone who works Saturdays, a Saturday holiday is not
counted either.

**With nothing set, nothing changes.** Every balance is exactly what it was before terms existed.

### The workspace default, and extra days

An admin can also set the terms **for the whole workspace**: the same four terms and the same holiday
calendar, used by everyone who has not set their own. The rule is one line: **a person's own value, else the
workspace's, else the built-in one** (24 days, Monday to Friday, carry-over on, no holidays). So a person who
sets only an allowance still gets the workspace's holidays, and a person who picks their own country gets that
country's calendar instead of the workspace's. For single days the person's word wins: a day they add is a
holiday for them, and a day they remove is not, whatever the workspace says. With nothing set anywhere,
every balance is what it was before.

**Extra days** are one-off days an admin gives (+2 for overtime) or takes (-1) for one person in one year, with
a note. They are added to that year's allowance, so they show in the balance and carry over like any unused
day (with carry-over off they stay in their year). Removing them takes them back out.

Only an admin sets any of this. Every change to the workspace default and every extra day is a line in the
audit log. When a person is erased, their extra days are deleted and the name and the note are blanked in
those lines.

### What changing terms does

**Terms apply to the whole history.** When an admin changes someone's allowance, holidays, working
days or carry-over, every year's balance is worked out again from the new terms, straight away. Nothing
is frozen per year: if you raise an allowance from 24 to 30, last year's leftover grows by six too.
Going back to the defaults brings back the old numbers.

With **carry-over off**, each year stands alone: you start every year at your allowance, and a year
spent past zero does not follow you into the next.

### The holiday presets

The preset days are **built into StoryOS**: nothing is fetched from anywhere when you book. They are
copied from a public holiday dataset and cover **2026 to 2028**. Outside those years a preset adds no
holidays, so add the days yourself or ask for the preset to be extended. Only nationwide days are
included, and some countries need a check:

- **Ukraine** follows the official calendar. It does not model the working-day transfers around
  holidays, and in wartime some of these days are worked. Remove any day your team works.
- **Philippines**: special non-working days are proclaimed a year ahead, so 2027 and 2028 are
  projections, and the Eid days are not included.
- **United States**: federal holidays, on the day employees are off (the observed day); not
  state-only days.

Whatever the preset gets wrong is fixed per person, by adding or removing a single day.

Every change to someone's terms, and every leave type an admin adds, renames or deletes, is a line in
the workspace's **audit log**: who made it, for whom, and what moved.

## The Time off database

While Time off is on, the workspace also has a **Time off** database in the space that holds
**Members** (usually **General**). It is how the rest of StoryOS sees who is away, and you open and
read it like any other database.

- **One record per vacation, sick or unpaid leave, or named leave**, titled "Name · Vacation" (or
  "Name · Sick", "Name · Unpaid", "Name · " and the type's name), with **Kind**, **Start**, **End** and
  **Working days**: the days that count after the person's working weekdays, holidays and half days.
- **One record per day off of a swap**, titled "Name · Day off", with **Start** and **End** on the day
  off and **Worked on** on the day worked instead.
- **Person** links each record to the person's row in **Members**. Open a **Person** to see their
  **Members** record: its **Time off** field lists their days.
- Three views: **All records** (a table, newest first), **Calendar**, which places each absence on its
  first day, and **Timeline**, which shows each one from Start to End.

**It is read-only, for admins too.** You can read it, filter it and comment on its records. The
calendar is the one place days are kept, and the database follows it: a change on the calendar shows
in the database within moments. Everything else is refused, with the answer "mark or change days on
the Time off page":

- creating, editing or deleting its records;
- changing its fields or its name;
- changing a person's **Time off** links on **Members**;
- relating another database to it, including by an import;
- writing into it through a public form;
- syncing it with Google Calendar.

This way the calendar and the database can never disagree.

The database holds the days of current admins and members only, the same people the calendar shows.
When someone leaves the workspace, their days leave the calendar and the database. Turning Time off
off removes the database and the **Time off** field on **Members**. Turning it on again rebuilds both
from the calendar.

## The who's-out message

An admin can have StoryOS post who is away, once each working morning. It is **off** until an admin turns it on.
At **08:00** in the workspace's time zone (UTC unless an admin sets another), on Monday to Friday and only when
someone is away, it sends one line, such as *Out today: Priya (vacation, back 21 Jun), Omar (sick, back 10 Jan)*.
It goes to Slack when Slack is connected, and otherwise, or when Slack does not take it, to every member's Inbox,
once. It shows the real kind of leave, the same as the calendar does, and never balances, notes or approvers.

**Where to turn it on:** open **Time off**, then its settings (admins only). The **Who's out** section has a switch,
**Say who is out each morning**, a **time zone**, and a **Where it posts** line that says Slack, with its channel,
when Slack is connected, and the Inbox otherwise, with a link to connect Slack. Changes save with the settings'
save bar.

## The calendar feed

A person can subscribe to the Time off calendar from their own calendar app. It lists the same people and days as
the Time off calendar: names, dates and the real kind of leave, approved days only, with your own holidays. It
never carries notes, balances or approvers.

**Where to turn it on:** open **Time off** and press **Subscribe** in the header (members and admins; guests have
no feed). The dialog is off until you press **Turn on**. Then it shows your private address with a **Copy**
button and short steps for Google Calendar, Apple Calendar and Outlook. **Rotate** and **Turn off** are in the same
dialog, each behind a confirmation.

**The address is a key.** Anyone who has it sees who is away, when and what kind of leave, for everyone on the
calendar, until you rotate it. Only you see it, in that dialog. **Rotating** gives a new address and the old one
stops working right away; **turning it off** does the same. A person who leaves the workspace loses theirs. The
address cannot be managed through the API with an API token or a connected AI, because it is a secret. On a
self-hosted instance, see
[the feed and your proxy logs](/self-hosting/configuration/#the-time-off-calendar-feed-and-your-proxy-logs).

## Personal data

A member's Time off is part of their data in the workspace: their days, their half days and leave
types, and the terms an admin set for them are in their [data export](/guides/removing-a-member/).
Erasing them removes their days and their terms, and their records from the Time off database with
those records' history. Their name is blanked in the audit-log lines about their terms.

## API and MCP

- **REST**: `GET /api/v1/workspaces/{ws}/time-off?year=&from=&to=` returns the people on the calendar
  (with `carried_over` and `days_left` as the server counts them) and the bookings in that window.
  `POST .../time-off/bookings`, `PUT .../time-off/bookings/{id}` and `DELETE .../time-off/bookings/{id}`
  mark, change and remove the caller's **own** days (`kind`: `vacation`, `swap`, `sick`, `unpaid` or
  `custom` with a `leave_type_id`; `half_day`: `am` or `pm` on a single day); anyone else's booking
  answers 404, for an admin too. While Time off is off, every route answers 404 `time_off_not_enabled`.
  The switch is `PATCH /api/v1/workspaces/{ws}` with `{ "time_off": true }` (admin).
- **Workspace default and extra days (REST)**: `GET .../time-off/workspace-terms` reads the workspace default
  (`{ terms, is_default }`; any member), `PATCH` takes the same body as a person's terms and `DELETE` puts it
  back (admin only). `POST .../time-off/extra-days/{user}` with `{ year, days, note? }` (days is a nonzero
  multiple of 0.5, negative takes days) and `DELETE .../time-off/extra-days/{user}/{id}` (admin only). A
  person's terms (`GET .../terms/{user}`) list their `extra_days`.
- **Terms (REST)**: `GET .../time-off/terms/{user or me}?year=` reads a person's terms and, with
  `year`, their holidays that year; a member reads only their own. `GET .../time-off/terms` lists
  everyone's, `PATCH .../time-off/terms/{user}` sets them (`country`, `allowance_days`,
  `working_weekdays` as ISO 1 to 7, `carry_over`, `added_holidays`, `removed_holidays`; `null` puts one
  back to its default) and `DELETE .../time-off/terms/{user}` resets them: **admins only**, 403 for a
  member or a guest. `GET .../time-off/holiday-presets` lists the built-in presets with their days.
  `GET`, `POST`, `PATCH` and `DELETE .../time-off/leave-types` list, add, rename and delete the named
  leave types (a type with bookings answers 409).
- **Approvals (REST)**: the workspace switches are `time_off_approvals`, `time_off_sick_exempt` and, when turning
  approvals off with requests waiting, `approve_pending_count` (409 `time_off_pending_confirm` until it matches),
  all on `PATCH /api/v1/workspaces/{ws}` (admin). A person's approver is `approver_id` in their terms.
  `GET .../time-off/requests` returns `{ mine, waiting_for_me }`; `POST .../time-off/requests/{booking}/approve`
  and `.../decline` take `{ note? }` (your own request answers 403 `time_off_own_request`).
  `GET .../time-off/requests/decided` lists past decisions, newest first, with the same filters, paginated by a cursor.
- **Who sees what (REST)**: on `GET .../time-off`, balances (`carried_over`, `days_left`, `used`, `booked`,
  `requested`) are present only on your own entry, and on every entry for an admin. A teammate's bookings carry
  their real `kind`, as the person's own do.
- **MCP**: setting terms and naming leave types has no MCP tool yet. The `time_off` tool lists who is away (by default the next four weeks, with everyone's days
  left where you may see them), and marks, changes or removes your own days. `time_off_requests` lists your
  requests and those waiting for you, reads past decisions with `action: decided` (`view` `mine`, or `approver` for the ones
  you made; `status`, `from`, `to`, `limit`, `cursor`), and approves or declines (approver or admin). An admin turns Time off on or off with
  `update_workspace` and `time_off: true` or `false`. See [MCP tools](/mcp/tools/).
- The Time off database answers the ordinary database and record routes and MCP read tools
  (`list_databases`, `query_records`) like any database, and refuses every write.
