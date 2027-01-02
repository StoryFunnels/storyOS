---
title: Views
description: Look at one database's records as a table, board, or calendar — each with its own saved filters and sorts.
sidebar:
  order: 5
---

A **view** is a saved way of looking at a database's records. One dataset, many views — each with
its own filters, sorts, and visible fields. Every database keeps at least one view.

## View types

- **Table** — virtualized (fast on large databases), inline cell editing, multi-select for batch
  edits, and per-column widths. The default.
- **Board (kanban)** — group by a `select` field and drag cards between columns. Column order
  follows the option order; dragging within a column reorders records.
- **Calendar** — place records by a date field and drag to reschedule, in **Month**, **Week**, or
  **Day** mode — see [below](#calendar-day-week-and-month-modes).
- **Timeline** — a Gantt-style bar per record along a date axis, with drag-to-reschedule and an
  optional planned-vs-actual overlay — see [below](#timeline-planned-vs-actual-dates).
- **List** — compact rows, optionally grouped by a select or status field. A row reads like a
  tracker's: the record's state glyph, then the card's select and status fields and the first text
  field among the card fields (an identifier such as a key) before the title, and every other card
  field in fixed slots after it. Click a column header to sort by it (again to reverse); a header
  click replaces the view's sort with that one field, so keep secondary keys in the Sort panel's
  **Then by**. Lists load
  in pages, with a **Load more** link at the bottom — see
  [how lists and boards load](#how-lists-and-boards-load).

## Creating a view

Picking a **type** is the whole action — there's no name to type or confirm first. The view is
created immediately with an auto-generated name (**Table**, **Table 2**, … — collision-avoided
against the database's existing view names) and sensible starting config for whatever that type
needs: a board groups by the database's `workflow` field when it has one, calendar and timeline
default to the first date field. Rename it, or change its group-by or date field, afterward through
the view's own existing controls — the same ones you'd use on a view that's been around for months.

A type that can't work yet — **Board** with no select/user/relation field to group by, **Calendar**
or **Timeline** with no date field — shows disabled with the specific reason, rather than being
hidden or silently creating a broken view.

### New on a filtered view

**New** on a view with a filter makes a record that belongs in that view. The fields the filter
requires are filled in under anything you supply. Take a Dev Tracker view whose State is **In
Progress** or **In Review**: a new issue starts in **In Progress**, the first allowed state in the
workflow's order, instead of in Triage where the view would hide it.

- **Only unambiguous conditions are filled.** A choice, a person (**Me** is you), a relation, a
  checkbox, a number and a text condition that says *is*. A date range, *contains*, *greater than*,
  a condition on a computed field, and an *or* across different fields give no single value.
- **If the record still lands outside the view**, a toast says **Created #12 — not shown in this
  view** with an **Open** link, so the record does not seem to vanish. If the app cannot tell, it
  shows nothing.
- The check uses your own view, including a personal filter you have set on a shared view. A view
  you cannot see is ignored.
- The same works over the [API and MCP](/api/conventions/#creating-a-record-from-a-view).

## Putting views in order

The view switcher ("a view's name · N views") opens a searchable list in two groups, **Pinned** and **All views**.
Each row has a grip on the left; drag it to put the views in order.

- **In All views** the drag sets the order **everyone** sees, in the tab strip and in the sidebar. A line under the
  list says so: "Drag to reorder for everyone." Only someone who can edit the database can do it; others get no grip
  there. The default view is ordered like any other (the sidebar leaves it out, so the switcher is the only place
  it can be moved). A drag made while a search is showing only some views keeps the hidden ones where they were.
- **In Pinned** the drag orders only your own tabs, as dragging the tabs does. The star on a row adds a view to
  your tabs.

On a touch screen the grip is a finger-sized target.

## Filters & sorts

Each view stores a **filter tree** and a list of **sorts**. The filter model is shared verbatim
with the [records query API](/api/querying/), so a view you build in the UI expresses exactly the
same query you'd send from code or an agent:

```json
{
  "filters": { "and": [ { "field": "state", "op": "eq", "value": "<in-progress-option-id>" } ] },
  "sorts": [ { "field": "due", "direction": "asc" } ]
}
```

References to deleted fields are dropped defensively at read time, so a view never breaks when
schema changes.

### Choosing the order and grouping

**Display** holds the one-choice controls: **Group by** lists only the fields that can group this
view, and **Ordering** sets the primary sort from a menu with a direction flip beside it. The
**Sort** button is a picker of the same fields — choose one to sort by it, choose it again to
reverse — and **Then by** adds secondary keys. A list shows the **Group** button at all times, so
grouping is one click away.

### Building a filter

- **Nested And/Or groups** — a condition can itself be a group, so "State is Urgent AND (Owner is
  me OR Owner is unset)" is one filter, not a workaround. Nesting goes 3 levels deep; past that,
  **Turn into group** on a condition's own menu disables itself with the reason rather than letting
  you build something the server would reject.

  ![The filter builder showing a top-level OR with a nested AND group inside it](/images/nested-filter-builder.png)
- **Global and Personal render together, in one panel** — a **Global** section (part of the saved
  view, same for everyone) and a **Personal** section (yours only, narrowing what Global already
  shows — ANDed in at query time, never a way to see past what Global excludes), both visible at
  once rather than switched between. The effective filter is always readable without toggling
  anything.
- **A dynamic "Me"** value on any user field (including `created_by`/`updated_by`) — pick **Me**
  instead of naming yourself, and the same shared view resolves to "assigned to whoever is
  looking" for every person who opens it, per-viewer, at the backend.
- **Relative dates** — on a date field, **before** and **after** take either an exact date or a
  number of days or weeks **ago** or **from now**, picked in the same row. The filter keeps meaning
  "that many days from today" as time passes, and reads in words: "Last reviewed more than 90 days
  ago", not the stored `$date:-90d` (see [Querying](/api/querying/)). Only days and weeks are
  offered, up to 9,999 days; an amount of zero or a blank one is flagged rather than saved.
  **on** and **is not** take a single day, never a relative one.
- **Rich value pickers** — select/multi-select/user fields get searchable, removable chips instead
  of a raw list; dates get the same calendar picker as everywhere else in the app, with **Today**
  and **Clear**.

**Not built:** per-database tabs for filtering across several databases at once. A view models
exactly one database, and the filter format has no shape for "this condition applies only when
browsing database B" — it isn't a missing UI control, it's an unmodelled case.

### A condition's own menu, and staying visible on the toolbar

Each condition's **⋯** menu carries **Duplicate**, **Pin to toolbar** (or *Unpin*, once pinned),
**Edit name and icon**, and **Turn into group** — plus **Remove**, set apart below a divider.

- **Disabling a condition is its own persistent icon on the row**, not a menu item — a disabled
  condition that looked identical to an enabled one used to be silently misleading (you'd read a
  filter that wasn't the one actually applied), so its state has to be visible at a glance, not
  merely reachable by opening a menu.
- **A filter with one or two conditions shows them as chips on the toolbar itself**, automatically
  — small enough to read and tweak without opening the panel at all. Past that size, only
  conditions someone explicitly **pinned** show as toolbar chips; the rest live in the panel.

### Operators

Coverage is decided per field type and kept uniform — no type missing an operator its neighbour
has for no reason. Text (and url/email) fields get **does not contain**, alongside **contains**:
an unset field counts as "doesn't contain X" rather than being silently excluded, the same way an
empty field already counts toward `is_empty`. The full type-by-type list is the [operator × type
matrix](/api/conventions/#operator--type-matrix) — the same table the raw API and MCP tools use,
so what the panel offers and what a `filter` you write by hand can express never disagree.

**Filtering by state category.** On a **Status** (workflow) or **select** field, the operator list also has
**is in category** and **is not in category**. The value is picked from five fixed categories, not from the
field's own options: **Backlog**, **Not started**, **In progress**, **Done** and **Canceled**. A condition
reads, for example, *Status is done or canceled* or *Status is not done*, in the category words rather than
option names. A multi-select has no categories, so it does not offer these. A stored category name the web app does not
know is shown as written rather than dropped, and is removed the first time you edit that condition's values.

The point is what happens when someone adds a state later. A filter naming the **Done** option misses a new
*Shipped* state; a filter on the **Done** category counts it as soon as it is given that category, with no
edit to the filter. **is not in category** is the exact complement, so an issue with no value, or an option
with no category, passes it. It is offered wherever a condition is written with this builder: a view's
filter, a record page's collection, an automation's condition, a button's action condition, and the filter
of a [rollup](/concepts/databases-and-fields/) field. The Team Board pack's **Open tasks** count is one. See
[Querying records](/api/querying/) for the stored form.

**A condition with no value yet is not applied.** A new condition that still needs a value, such as a date
operator set to an exact date, is marked **not applied yet** with a dashed outline, and the list is not
filtered by it until you give it one. A new date condition starts as **within next 7 days**, and that value
is stored, so what the chip shows is what the filter does. Operators that carry no value, such as **is
empty**, are applied as soon as you choose them, and a value of `0` or *off* counts as a value.

## One shared view, each person's own records

A filter on a person field can say **Me** instead of naming someone. Me is not stored as a person:
it is resolved for whoever is looking, when the records are fetched. So one shared view with
**Assignee is Me** shows you your records, and shows a teammate theirs. There is nothing to
duplicate per person.

### Making one: the "Assigned to me" tile

**New view** opens with a full-width tile above the view types. It is named after the first person
field in the database, in plain words: **Assigned to me** for an *Assignee* field, **Owned by me**
for *Owner*, **Me as Account manager** for a field name it has no phrase for. Open **New view** and click the
tile: that creates a view with:

- a **board** grouped by the database's workflow field, or a **table** when nothing can group it;
- filtered to that field being Me, and, when the database has a workflow field, to records that
  are not in a finished state (Done or Canceled);
- the Me condition is pinned to the toolbar, so the chip reading **Assigned to me** stays visible
  as the explanation, and the view is pinned to the tab strip for the person who made it.

Right after you create it, a line above the view says each teammate sees their own records, with
a **Got it** button. It shows once, to the creator, and does not come back after you dismiss it.

If the database already has a view filtered to that field being Me alone, the tile opens that view
instead of creating "Assigned to me 2". With no person field in the database the tile is disabled
and reads **Needs a person field**.

You can also build the same thing by hand: add a condition on a person field and pick **Me
(current user)** as the value. A condition that is Me on its own reads in the same words as the
tile on its chip; Me plus other people stays a list.

The template databases' **My Tasks** views (the Agency, Dev and Creators templates) are built this way: *Assignee is Me* and
*State is none of Done, Canceled*, so everyone who opens **My Tasks** sees their own open work.

**Me works on person fields.** That means a **Person** field, and the system **Created by** and
**Updated by** fields. It is not offered on a relation to the Members database: an assignee stored
as a relation is a different kind of field, and Me does not apply to it.

### A Me view cannot be shared publicly

A public link has no signed-in visitor, so there is no "me" to resolve and the page would show
nothing. StoryOS refuses it rather than publish a page that looks broken (the signed-in owner
would see their own link working, and not notice):

- **Publishing a view that filters by Me** is refused. In the app, **Share…** on such a view
  explains that the view can't have a public link and offers **Publish a copy with only your
  records**. That makes a copy where Me is replaced by you and publishes only the copy; the shared
  view your team uses is left unchanged. Through the API the publish is refused with `422` and
  says: *This view filters by "Me" (the "Assignee" field). A public link has no signed-in visitor,
  so "Me" matches nobody and the page would show nothing. Remove that condition, or filter by a
  specific person, then publish.*
- **Adding a Me condition to a view that is already public** is refused with `422`, and the view
  and its link keep working unchanged: *This view is published. Its "Assignee" filter uses "Me",
  which matches nobody on a public link, so saving it would empty the public page. Unpublish the
  view first, or filter by a specific person.*

The check covers the view's filter at any depth (inside **and**/**or** groups) and the filters on
a dashboard's tiles and widgets. A text filter whose value happens to be the word "me" is an
ordinary value and is not affected.

## State glyphs, percent chips and loading in lists and boards

A **state** here means a workflow field, or a select whose options each carry a state category
(backlog, unstarted, started, completed, canceled). A list or board that is grouped by such a field
draws the state, not just a coloured dot.

- **A group header shows the state's glyph.** On a list, and on a board column, the glyph stands
  before the group's name: a dashed ring for backlog, an empty ring for unstarted, a ring with a pie
  for started, a filled disc with a tick for completed and with a cross for canceled. It takes the
  option's colour. An option with no state category keeps the plain coloured dot, and on a board an
  option that has its own icon shows that icon instead.
- **A list row shows its own state before the title.** The row's state is the database's workflow
  field, or failing that its first select with state categories. That field is not repeated among
  the row's chips; to change it, open the record.
- **A percent shows as a chip with the state's glyph beside the figure.** A number field formatted
  as a percent, or a formula whose result is a percent, reads as the figure with the glyph drawn
  next to it, filled to that percent while the state is *started*. Down a list the glyphs line up
  in a column. A row with a percent chip does not draw the state glyph a second time before its
  title. If the row has no state of its own, a grouped list uses the glyph of the group it is in.
- **A finished group starts folded.** When you open a grouped list, groups whose state is
  completed or canceled are collapsed, since the list is for what is still moving. The state comes
  from the option's category and, when the option has none, from its name. Open one with its caret.
  Changing what the list is grouped by folds the finished groups of the new grouping the same way.

### How lists and boards load

Lists and boards load their records in pages, not all at once.

- **A grouped list or board keeps loading pages as it opens**, so each group fills in without you
  asking. On a very large database it stops before the end rather than loading without limit
  (at most 20 pages are loaded this way).
- **A Load more link appears at the bottom while records remain unloaded** — on a list, grouped or
  not, and under a board. It fetches the next page, and shows *Loading…* while it does.
- **Until everything has loaded, a group's count says so.** A list group header reads, for example,
  *"63 loaded"* instead of *"63"*, so a partial count is never read as the total. A board
  column's header shows a count taken across the whole database when that count is available, as
  described under
  [counts, slots and footers](#counts-slots-and-footers-in-board-list-calendar-and-feed).

## Sorting by a choice field

A **select**, **workflow** or **multi-select** field sorts by the order of its options, the order you
set in **Edit field**. It is not alphabetical, and it is not arbitrary.

- **The sort labels name the first and last option.** A Priority field with options Low, Medium, High,
  Urgent reads **Low → Urgent** ascending and **Urgent → Low** descending, and a workflow reads
  **Backlog → Done**. A choice field never says "A → Z". With fewer than two options there is nothing
  to name, so it reads **Option order** and **Reverse option order**.
- **A multi-select sorts by its first value.** The rank of the first option stored on the record
  decides where it lands. Records with no value come last by default.
- **The board uses the same order.** Its columns, when set to **Field order**, follow the same option
  order as the sort, so changing the order moves both together.
- **Options are numbered in Edit field and can be dragged.** Each option shows its position, with a
  drag handle, and a line under the list says what the order means, for example *"Sorts Low → Urgent."*
  The numbers appear only in that editor, never on records. Dragging an option changes the order for
  every view that sorts or groups by the field.
- **A view that sorts by a choice field may reorder once.** Before this was fixed, such a sort
  followed an internal id and looked random. A saved view sorted by a choice field, especially one
  whose options had tied positions, reorders to follow the option order. That is the fix, not a loss.

## Record ordering

Manual order (table default and within-column kanban order) is stored as a fractional index per
record — reordering touches only the moved record. Sorted views ignore manual order and use the
sort instead.

## Opening and renaming a record in a table

- **Click the title text** to open the record. On a wide screen it opens in the
  [split panel](/concepts/split-screen/) beside the table; ⌘/Ctrl-click or middle-click opens it in
  a new tab. Board, gallery, list, feed and timeline views open a record the same way — click it.
- **Use the Open button.** Hovering a row, or moving the cursor onto its title cell, shows an **Open**
  button at the right end of the cell. It opens the record the same way as clicking the title. On a
  touch screen the button is always shown, as an icon without the label.
- **Click the empty part of the title cell** to select it without opening anything.
- **Rename** with a double-click on the empty part of the title cell, or select the cell and press
  **Enter**. A single click never starts a rename.
- From the keyboard, **e** opens the record under the cursor (see
  [Keyboard shortcuts](/guides/keyboard-shortcuts/)).

## The row number, the ID, and the default columns

A table has two different numbers on the left, and they mean different things:

- **The row number** (in the narrow gutter at the far left) counts the rows **in this view, as
  currently filtered and sorted** — row 1 is whatever is on top. It changes when you filter or
  re-sort; it is not an identity. The gutter header shows the **total number of records** in the
  view, and stays on screen as you scroll.
- **The ID** is the record's **permanent number** — "issue 759", the number people say out loud and
  cite in other records. It does not change when you filter or sort. In a table it's an ordinary
  **ID** column: frozen at the left, visible by default, and hideable from the **Columns** list in
  **Display** like any other column.

On a **list or feed** view the ID isn't a column; **Display** (or the Cards picker) carries a
**Row gutter** section with a **Show ID in the row gutter** switch instead. Board, calendar and
gallery don't draw it, so they have no such control.

**A new table starts with a short, useful set of columns** rather than every field: the ID, the
title, and up to four others — status/select, person and relation fields first, then whatever else
comes first. Rich text is never a table column (it isn't offered in **Columns** at all), and the
system dates (created / last edited) are offered but off by default. This only applies to a *new*
view; an existing view keeps exactly the columns it had.

**Row height** is in **Display** on a table and is saved on the view: **Compact** (28), **Default**
(32) or **Tall** (40).

## Nesting rows under their parent

A **table** can show a hierarchy in place. When a database has a **self-referencing one-to-many
relation** — Tasks with a *Parent* task, Epics holding Stories — the table toolbar's **Nest by**
picker offers it; choose it and rows with children get an expand caret, and expanding one reveals its
children indented beneath it, in the same table, without leaving the page. **Flat** turns it back off
and restores the ordinary table exactly.

- **Only the "parent" side is offered** — the single-valued reference, identified by its structure,
  never by its name. A database can have more than one self-relation, and each shows up on its own.
- **Any depth.** Children can have children; the caret appears only on a row that actually has some.
- **Children load when you open a parent**, not all at once, so a large tree opens quickly. For the
  same reason **Expand all** opens every row *currently known* to have children — click again to open
  the level that just appeared.
- **Your view's filter and sort apply at every level** — to the top-level rows and to each parent's
  children. Top-level rows are the ones with no parent, so a child only appears under a parent that
  itself passes the filter.
- **Which rows are expanded is remembered for the browser session**, per view — it survives a reload
  but isn't saved on the view for other people.
- Selection and arrow-key navigation move through the nested rows as one list.

## Hiding columns

The **Columns** list in **Display** turns a column off — including **Created at** and **Updated
at**. It opens with **N of M** (how many are showing) and **Show all** and **Hide all**. The title
is the one column that is always on: it is not in the list, and its header menu has no **Hide
field**, because nothing else could bring it back.

The choice is part of the view, so it survives a reload and everyone looking at that view sees the
same columns. Want them for yourself only? Make your own view.

## Filtering, sorting and hiding from the column header

A table column's own header menu carries filter and sort — not only the toolbar. Sort cycles
ascending → descending → clear on repeated clicks. Drag the column header itself to reorder
columns.

**A filtered column shows a glyph on its own header**, always visible rather than only on hover,
because an active filter is state you need to see at a glance, not something to discover by
hunting. Its menu carries **Clear filter on this field**, and **Hide field** — which writes the
same hidden-fields list the **Columns** list in **Display** owns, so hiding a column from the header and
from the toolbar can never disagree about which columns are actually hidden.

## Field order: the grid and the record panel

A record's properties panel starts out following the **database order** — drag a column in the
grid and the panel follows.

**Dragging on a record.** On a record, a field in the Details, Links or Computed groups has a grip; drag it to move the
field within its group. Only someone who can edit the database's fields sees the grip, and System fields have none. It
writes the same database order the **Display** menu changes, so everyone sees the new order, in the grid too.

You can also arrange the panel on its own, for when the order that reads well on a record is not
the order that reads well as a table. Once you do, the panel stops following the grid, and it
**says so**: a line appears reading *"Arranged for records, so it no longer follows the database
order"*, with a **Follow the database order** link that puts it back.

## Board columns

A board's columns come from whatever it is grouped by, and two settings control them
independently of how the cards inside are sorted.

### Column order

- **Natural** — the grouping source's own order. For a select or a workflow that is the option
  order, which somebody chose deliberately, so it is usually what you want. For a person or a
  relation it is whatever order the API returned, which carries no intent at all.
- **Alphabetical**
- **By count**

**Rearranging a board never rewrites the grouping field's options.** Column order belongs to the
*view*, so your board cannot quietly change a schema that every other view reads.

### Hiding empty columns

**Hide empty groups** drops columns with no cards. A board scrolls sideways, so empty columns push
the real work off-screen.

**The "no value" column has its own separate switch**, and that is on purpose. *"No Epic"* is a
different question from *"an epic with no issues"* — the ungrouped column is usually the triage
pile, which makes it the most important one on the board. Sweeping it away along with the empty
real groups would be the obvious implementation and the wrong one.

### Hiding chosen columns

A board grouped by a **select** or **workflow** field can also hide individual columns, by name, whether
or not they have cards: for example the Triage, Backlog and Done columns of a board that only shows work in
progress. This is separate from **Hide empty groups**, which hides by emptiness.

- It is a setting of the *view*, `hidden_option_ids`, so it changes nothing about the field's options or
  other views of the same data.
- The view's filter still decides which records are in the view; the setting only says which columns are
  not drawn.
- A person, relation or date grouping has no options, so it cannot hide columns this way. An option that
  is deleted drops out of the list, and so do options of a field the board is no longer grouped by.
- A pack's board can ship with columns hidden (see [Writing a pack manifest](/guides/pack-manifest/#hiding-a-boards-columns-hidden_option_ids)),
  and over MCP `create_view` / `update_view` take `hidden_columns`.
- **In the web app,** a board does not draw the columns its view hides. Two ways to hide one yourself:
  a column's **⋯** menu has **Hide column**, and the view's `hidden_option_ids` can be set from a pack,
  the API or MCP. **Hide column** is offered only to someone who can edit the view, only on a board grouped
  by a select or workflow field, and never on the "No value" column.
- **Show a column again** from the board's **Display** menu. Under **Grouping**, a **Hidden columns** list
  names each hidden column with a **Show** button. The list is not there while nothing is hidden. Someone
  who cannot edit the view sees the list without the buttons.
- **Hiding is a display rule.** A card in a hidden column does not fall into "No value", and no record is
  removed or changed. An option that no longer exists is not listed, and it drops out of the saved list the
  next time the setting is saved.
- **If every column is hidden,** the board says so beside the "No value" column, with a link that opens
  **Display**. A board with only some columns hidden, such as Dev Tracker's Active, shows no notice.

## Board columns from a date field

Group a board by a **date** field instead of a select, and its columns become periods — week,
month, quarter, or year, your choice. Dragging a card into a different column **changes the
record's date** to land back in that column — the difference between a static report and a
roadmap you can actually reschedule by dragging.

![A board grouped by due date, with weekly columns holding real cards](/images/board-by-due-date.png)

- **Columns come from your data, not a fixed calendar range.** Two records three years apart don't
  produce three years of empty monthly columns between them.
- **Dragging a card writes a date that re-buckets into the column you dropped it in** — a card
  never jumps to a different column the instant you release it.
- **Everything is computed in UTC**, so two people in different timezones see the same card in the
  same column.

## Board columns from a number field

A number field can group a board too, once it has **bins** — configure them from the field's Edit
dialog (its `⋯` menu on the header). Each bin gets a label and an upper edge; bins are contiguous
**by construction**, not by validation — editing one bin's edge is what sets the next bin's floor,
so there's no separate field to get out of sync and no gap or overlap to reject. The first bin is
always open at the bottom, the last always open at the top.

- **Until bins are configured, the field can't be picked as a group-by** — the picker disables it
  with "configure bins on this field first, from its ⋯ menu" rather than silently omitting it.
- **Columns render in bin order**, by their label, not the raw numbers.
- **Dropping a card into a bin's column writes that bin's own floor** — the same rule a date-grouped
  board already uses for its bucket's first day, so a card lands back in the column you dropped it
  in rather than bouncing to a neighbor.
- **A record with no value, or a value outside every bin, gets its own placeholder column** — the
  same "no value" shape every other group-by uses, not a second mechanism.

## Board columns from text or a lookup

A `text` or `lookup` field can group a board — one column per distinct value actually present in
your records, not a column for every value that could theoretically exist. Grouping by a `rollup`
or `formula` field isn't offered yet.

**These groupings are read-only: cards can't be dragged to a different column at all.** The drag
never starts — it's not that a drop is attempted and silently fails to save. There's nothing to
configure for this; it follows automatically from the field type, because a lookup or a formula's
value isn't something you'd write by moving a card, and this project treats a computed value the
same way whether it's grouping a board or rendering a cell.

## Changing what a board or list is grouped by

A board or list view's own tab menu (**⋯ → Change grouping…**) lets you switch its group-by field
after the fact — you're no longer stuck deleting and recreating the view to regroup it. The picker
offers the same fields, in the same disabled-with-a-specific-reason shape, as choosing a group-by
when you first create the view.

- **Everything else about the view is preserved** — column order, hidden-empty settings, card
  customization, filters. Regrouping changes one setting, not the whole view.
- **Switching to or from a date field handles the [week/month/quarter/year
  granularity](#board-columns-from-a-date-field) correctly**: choosing a date field offers it fresh,
  and switching away from one clears the old granularity rather than leaving it to resurface if you
  switch back to a date field later.
- **A list's grouping is optional; a board's isn't** — a board always needs something to make
  columns from, so Save stays disabled until you pick one.

## Counts, slots and footers in board, list, calendar and feed

- **A board column's header shows the real total**, counted across the whole database, not just
  the cards loaded so far.
- **A board grouped by a field that can't be dragged says so.** Group by a text or lookup field and
  a small banner names the field and explains why cards can't be moved between columns, instead of
  the drag handle just not working.
- **A list gives each configured field its own slot.** Every row shows the fields in the same order
  and the same position, and an empty value leaves its slot empty rather than shifting the later
  fields left, so the fields line up down the list like columns. The title keeps a minimum width, so
  a row with many fields can't squeeze it to nothing.
- **A calendar lists undated records under the month grid** as chips with a count, so you can see what has no date without leaving the calendar. It appears only when the
  calendar is built on an editable date field and something is undated. Otherwise you see the plain
  *"N undated records"* link to the table.
- **A feed's footer shows the date it is actually sorted by.** Sort a feed by **Due** and the footer
  reads *"Due 14 Mar"*; sort by **Updated** and it reads *"Updated 3 Mar"*. When it's sorted by
  creation date the footer is unlabelled, as before. While the feed is sorted by a real date field,
  records are grouped under **Today**, **Yesterday** and **Earlier** headings. Sorted by something
  that isn't a date, such as Priority, there are no day headings.

## Sharing a view publicly

A view can be published to a **public, read-only URL** — no sign-in required to view it — with an
explicit allowlist of which fields travel. Nothing is exposed by default:

- **Only the fields you name appear.** A computed field (rollup, lookup, or formula) is included
  only when explicitly allowlisted — never automatically, even though it would otherwise render
  normally to a signed-in viewer.
- **Related records don't travel along by default.** Sharing a view doesn't hand out the data
  behind its relations just because a relation field happens to be on the allowlist.
- **The link's token is the only credential** — the same posture as a [public
  form](/guides/client-portals/). Anyone who has the link can view; nobody without it can guess
  their way in.
- **A share can go further and become a portal**: naming a **recipient-scope field** turns one
  open link into a per-client one, where every request must resolve to a real [portal
  recipient](/concepts/portal-recipients/) and only that recipient's rows come back. This isn't in
  the Share… dialog yet — a direct API call, same as the recipient itself.

**Tables, boards and dashboards can be shared.** **Share…** is on the tab menu for those three; other
view types don't offer it.

- **A shared board renders as columns**, grouped by the same field as in the app, with the view's
  own column order and empty-group settings. The grouping field must be on the allowlist — publishing
  is refused (`422`, naming the field) if it isn't, so a board can't expose a column you didn't name.
- **A shared dashboard shows its tiles**, computed on the server. Each tile's field, filter fields
  and database go through the same allowlist and are checked when you publish; a tile that points at
  another database is rejected. **Charts and grouped tables are not published yet** — the Share dialog
  says how many a dashboard has that won't appear.
- **A board's column count is "N loaded" until everything has loaded.** The public page loads in
  pages, so a bare number would understate; once the whole set is in, it's a plain count. "Hide empty
  groups" likewise applies only after loading finishes, so a column that simply hasn't filled yet isn't
  mistaken for an empty one.
- **If the owner later hides or deletes the grouping field**, the board renders as one unlabelled
  column rather than failing; a dashboard drops just the affected tile.
- **A tile with nothing to aggregate reads "—", never 0** — a real zero is shown as a real zero. A
  tile's comparison is plain text, not a link.
- **Read-only, completely:** no dragging, no per-column or per-tile menus, and no click-through from a
  card or tile — absent, not greyed out.

**A personal view can never be published — not even by its own owner.** Personal space's whole
premise is invisibility to everyone else, including admins; a public, anonymous URL is a
categorically stronger exposure than "visible only to me," so the server refuses outright rather
than adding a second permission branch to get right and maintain forever. It refuses as a plain
**404**, the same way a personal view is already invisible to everyone but its owner everywhere
else — the endpoint doesn't confirm one exists at that id. Revoking an already-published link
(**Stop sharing**) stays open regardless, since removing exposure is always safe.

**A view filtered by Me cannot be published either**, because a public visitor has no "me". See [A Me view cannot be shared publicly](#a-me-view-cannot-be-shared-publicly).

### Publishing one

A table view's **⋯ menu** carries **Share…**, opening a dialog with:

- **Visible columns** — every field, checked by default except relations; a computed field
  (rollup, lookup, formula) is labelled **(computed)** and can still be checked, since exposing it
  is a decision you make, not something that happens by leaving it alone.
- **Related records to include** — off by default, one checkbox per relation field. A related
  record is its own data, not this view's, so including it is a second, separate decision. You can
  only include a relation whose target database you can read yourself; for one you can't, publishing
  is refused with the same `422` as for a field that isn't a relation, so it doesn't confirm the
  target exists.
- **Allow search engines to index this page** — off by default. Left off, the page asks search engines not to
  list it; ticked, it does not. **Before this version the choice had no effect on a shared view**: the page said
  nothing either way, so it did not ask engines to stay away even when you had left the box off. A page an engine had
  already listed can take a while to drop. A link that is expired, unshared or unknown always asks not to be listed.

**Publish** mints the link and flips the dialog to a **Live** badge with a copyable **Link**
(`/v/{token}`) and an **Embed** snippet (an `<iframe>` pointed at the same link with `?embed=1`,
dropping the page's outer chrome for a cleaner in-page embed). Editing the allowlist and publishing
again keeps the **same token**, so a link someone already has never breaks because you changed
which columns show.

Publish, reload, and reopen **Share…** and the dialog correctly reads **Live** with the working
link. (An earlier build of this feature had `cleanViewConfig()` stripping a view's share config
back out on every read, so the dialog always reread "Not published" regardless of what publish had
actually done; fixed in #559.)

### What a visitor sees

A plain, unauthenticated page: the view's name, the database's name, a table of the allowlisted
columns, and **Load more** if there's another page. An unpublished or unrecognised token reads
*"This link doesn't exist or is no longer public"* — the same page a mistyped link produces, so a
visitor can never tell "revoked" from "never existed." That page answers a real HTTP **404**, not
a 200 with a "not found" message on it — the distinction a browser hides but a link-unfurling bot
(Slack, iMessage, Twitter/X) reads directly.

**Sharing the link itself previews correctly** — the view's actual name and database, not a
generic homepage title, and images resolve against your real domain rather than `localhost`.

**Column headers and select cells render like the real thing.** The public payload carries each
field's actual display label (not a humanized `api_name` fallback) and, for select/multi_select/
workflow fields, the same coloured `OptionChip` a signed-in member sees — not a raw option id.

**A computed title shows only what the share publishes.** If a database's record title is computed
from other fields, a public or portal share builds each title from the fields that share publishes
and nothing else: an input the share does not publish (a lookup, a rollup, or any other column)
shows as a dash, for example *"Invoice to —"*. Publish the field to show it. A portal share (one
scoped to a [recipient](/concepts/portal-recipients/)) never exposes lookups, rollups or relations, so
those inputs always show as a dash there. A relation column on a share follows the same rule for the
linked record's title.

**The "Powered by StoryOS" footer follows the workspace's plan**, the same computed value the
public form page already used — visible on Free, hidden on a paid plan. No re-publishing needed;
it reads live.

This is also reachable directly over the API (`POST`/`DELETE .../views/{view}/share`,
`GET /public/views/{token}`) and MCP (`share_view`, `unshare_view`).

### Your own branding on the page

A **logo** and an **accent colour** — set once per workspace, from Settings → General's "Portal
branding" section (or `update_workspace`'s `portal_logo_url`/`portal_accent_color` over MCP) — show
on **every published view's public page**, on every plan including Free. This is a different,
non-plan-gated thing from the "Powered by StoryOS" footer above: your logo is your own brand
appearing where a client looks; our footer is our own attribution, which only a paid plan removes.
Nothing here is scoped per-view — one workspace, one logo, one accent colour, on every public view
link you share. (A public [form](/guides/client-portals/) carries the same footer toggle, but not
this operator branding — it's the shared-view page's own thing today.)

- The logo renders at the top of the page; the accent colour tints the page's header border and a
  couple of small UI accents. Neither is required — an unbranded page renders exactly as before.
- **Both are treated as data, never markup.** `logo_url` must be `https://` (never `data:`,
  `javascript:`, or a relative path) and only ever reaches the page as an `<img src>`;
  `accent_color` must match a strict 6-digit hex (`#3366ff`) and only ever reaches the page as an
  inline `style`, never interpolated into a stylesheet or raw HTML.
- **Setting one field never clears the other.** Sending only an accent colour leaves an
  already-set logo alone, and vice versa — the same partial-merge convention the workspace
  `description` field already follows. Send `null` for a field to clear just that one.

## Calendar: day, week, and month modes

A toolbar toggle switches a Calendar between **Month**, **Week**, and **Day** — the choice is
saved on the view, not per session, so reopening it later shows the same mode you left it in.

- **Month** is the original grid: chips on days, drag to reschedule at day granularity.
- **Week** and **Day** render an hour axis instead — a scrollable 24-hour column per visible day,
  with each record placed at its date field's time.
- **An optional second date field gives an event its real height** — pick an **End date field**
  from the toolbar (only offered in Week/Day mode) and an event's block spans start to end. Leave
  it unset and every event just gets a fixed, display-only block; nothing about the stored value
  changes either way.
- **Two events overlapping on the same day both render, side by side** — neither hides the other.
- **A record with a date but no time renders in a separate "All day" row** above the hour grid, in
  every mode, rather than vanishing from Week/Day because it has nothing to place on the axis.
- **Dragging in Week/Day moves both the day AND the time** (snapped to 15-minute steps); dragging
  the same record in Month mode still only ever changes its date, at day granularity — Month
  dragging doesn't acquire a time component just because the calendar now has one. With an End
  date field set, dragging shifts start and end by the same amount, so a block keeps its length
  when it moves.
- **An event that spans several days draws on every day it covers** — the real start time on the
  first day, a full-height block on the days between, and the real end time on the last. (This needs
  an End date field to know where it ends.)
- **The drag step is configurable** — **10, 15, 30 or 60 minutes**, from a selector in the calendar's header
  row in Week/Day mode. It sets the snap when you drag an event and the time a click on an empty slot creates a record
  at; 15 is the default, so a view feels the same until you change it. The choice is saved on the view.
- **Hours you don't use can be collapsed.** Tick **Collapse hours** (next to it) and pick a start and
  end hour, and the axis shows only that window. This hides **hours, never records** — an event
  outside the window simply isn't on screen — and the **All day** row is never affected.
- Every mode paints a record's colour (from the view's **Color by** field) through the same shared
  colour source every other view reads, so switching modes never changes how a record looks.

### Choosing the date field

The date picker lists every date-capable field. **Created at** and **Updated at** are shown but
disabled, with the reason beside them (*"set automatically, so cards can't be moved"*), because a
calendar built on one can be read but not rescheduled. A new Calendar view starts on the first
**editable** date field; a database with none says *"This database has no editable date field. Add
a date field to schedule records here."* instead of offering a dead calendar. The **Today** button is
disabled while the view already shows today.

## Gallery: covers

A gallery card's cover comes from one field you choose in the **Cover** control:

- **An attachment field** — the record's uploaded image.
- **A URL or text field** holding an `http` or `https` address. Anything else is never loaded. A card
  whose image fails to load falls back to the no-cover card for that card alone.

A database with no field that can be a cover says so in the Cover control's place rather than hiding
it, and a cover field that's mostly empty says how many records have one (*"Cover: Photo — 3 of 40
records have one"*). The cover's alt text is the record's title.

## Timeline: planned vs actual dates

A Timeline picks a **Start** (and optionally an **End**) date field — the primary pair every bar is
drawn from, draggable to reschedule. Beside it, an optional **Planned** pair (a second start/end
date field) overlays a **baseline** on the same row: the primary bar solid, the baseline dashed
behind it, so a planned-vs-actual gap is visible without a second view.

- **Dragging only ever moves the primary bar.** The baseline stays exactly where it was — there's
  no drag target on it — so rescheduling a task never quietly erases what was originally planned.
- **Slippage renders as a label** next to the bar — *"3d late"*, *"2d early"*, or *"on time"* when
  the primary and baseline ends match. No baseline configured, or the record is missing one side of
  either pair, and no slippage label appears at all — a partial comparison is never rendered as a
  number.
- **Undated records are counted, not drawn.** A notice such as *"77 records without a Due date are hidden"* gives the real number across the whole database, not just the records loaded so far. A record counts as undated when neither its start nor its baseline start is set.
- **A record can have either pair without the other.** Primary-only draws its usual plain bar.
  Baseline-only — real actual/completion dates with no plan ever set for them — draws its own bar
  too, in the same solid style, positioned at the baseline dates; it is not left out, and not drawn
  as a dashed-only sliver as if it were half a comparison.
- **The "N records have no date" count only means neither pair.** A record rendered from its
  baseline alone is dated data, not a gap, so it never counts toward that footer.
- The date axis widens to fit baseline spans too, so a planned range that runs outside every actual
  date still has room on screen rather than rendering off the edge with no hint it exists.

## Inline summary widgets

A **table, board, gallery, or list** view can carry its own strip of stat/bar/line/pie widgets
above the records — a quick count or sum, or a small chart, without leaving the view or building a
[dashboard](/concepts/dashboards/).

- **A widget always matches the rows below it.** Unlike a dashboard tile or widget, a summary
  widget has no filter and no database of its own — it's an aggregate over exactly this view's own
  (and personal) filter, computed server-side. Change the view's filter and every widget updates
  with it; there is no way for one to drift out of sync with the grid underneath it.
- **Stat** shows one number: **Count**, or **Sum / Average / Min / Max** of a number field. **Bar**,
  **line**, and **pie** additionally group by a field, one bucket per aggregate call.
- **Grouping is restricted to select, workflow, and checkbox fields** — their bucket set is small
  and known up front (options, or Checked/Unchecked), so each bucket is one aggregate call rather
  than fetching every row to group client-side. Grouping by a multi-select or a date isn't available
  yet — a multi-select record can land in more than one bucket, and a date needs a bucketing rule
  (day? month? quarter?); both are real, bigger features, not oversights.
- **Add widget** is in the view toolbar, next to Filter / Sort / Hide fields — not in the strip. A
  view with **no widgets has no strip at all** (no empty row or border); the strip appears when you
  add the first one.
- **Each widget has Configure, Duplicate and Remove.** **Duplicate** puts the copy directly after the
  original and opens its settings at once, because the intended use is "duplicate, then change the
  grouping" — Count by Priority beside Count by State is the fastest way to compare two cuts.
- **Reorder** by dragging; the order you leave them in is what everyone who opens the view sees,
  since it's saved on the view like its filters and sorts — not a per-viewer preference. A single
  widget keeps its natural width rather than stretching across the row.
- Not offered on calendar, timeline, feed, or form views — there's no row grid there for a widget to
  summarise (a dashboard's own tiles/widgets already cover that shape).
- **No dedicated MCP tool yet.** `create_view`/`update_view` don't expose a `summary_widgets`
  parameter — set it through a raw `PATCH .../views/{view}` with `config.summary_widgets`, the same
  general config field the web app itself writes to.

## Views on a phone

On a phone the views keep the same data and the same settings; what changes is how they are drawn and touched. A width or
a choice you make with a finger is that phone's own and does not change the view for anyone else.

- **Tables.** The left edge (checkbox, row number, delete) stays in view while you scroll sideways, on a computer too, and
  the number lines up whatever its length. The frozen columns take at most about half the screen: the ID stays frozen only while **Name** keeps
  room to read, otherwise it scrolls with the rest (the saved freezing is not changed). A column's menu has **Width on this
  phone**, **Fit to content** and a way back to the default, and its edge has a handle you drag with a finger. The open button in a row opens the record again.
- **Timeline.** The bars are on screen without scrolling sideways: only **Name** (and the ID, when it fits) is frozen.
- **Calendar.** The **Week** shows three days from today, and a sideways swipe moves it on. A crowded day shows as many records as fit
  side by side and counts the rest as **+N**; pressing it opens that day alone, without changing the mode saved on the view.
- **Board.** A card is picked up with a short press and then moved; a normal scroll or a swipe across the board never picks one up.
- **Buttons.** The buttons in every view react over a finger-sized area, though they look the same.

## An empty view versus a broken one

If a view cannot load its records it says so, with an error and a retry. It does **not** render as
an empty table.

This distinction is worth knowing because the failure it replaced was silent: a rejected filter, a
deleted field, a saved view that stopped validating after a schema change, or the API being
briefly down all used to produce the same screen as a database with nothing in it. *"No records"*
read as *"all my data is gone."*

So: an empty view means nothing matched. If something went wrong, you will be told.
