# ADR-0022: A projection kept by StoryOS is read-only to people — Time off in the people model

- **Status:** accepted (2026-12-10), Anton, on ticket #1421 (parent #1420), after Ievgen asked the same day that Time off link to the
  company's ontology, at least to Members, and show in General.
- **Builds on:** [ADR-0017](ADR-0017-members-people-model.md) (Members is a one-way projection into ordinary databases, found by
  `is_system` + `system_key`). **Does not amend it:** Members' own write model is still ADR-0017 OPEN-4.

## Context

Time off (#1403) keeps its bookings in `time_off_bookings`: own-only writes, an overlap check under a per-member lock, carry-over
counted by the server. Ievgen wants the same days in the workspace's people model: a database in General with a calendar and a table,
and each person's days on their Members record. Anton wants the Time off page kept as it is.

Two stores that can each be edited drift apart. Moving the bookings into records would give up the own-only rule, the overlap check
and the carry-over count on every record write path (create, batch, import, copy, duplicate, links), which none of those paths know.

## Decision

1. **The bookings table stays the one source of truth.** A "Time off" system database (`system_key = 'time_off'`, migration 0142)
   in the space that holds Members is a ONE-WAY projection of it, the Members pattern: one record per vacation, one per swapped day
   off, a `Person` relation to Members (Members gets the reverse `Time off` field), Table, Calendar and Timeline views.
2. **Nobody but its writer writes it, admins included.** `READ_ONLY_SYSTEM_WRITERS` (`common/system-databases.ts`) names it and
   its one writer actor (`system:time-off-projection`). Two halves:
   - **Roles.** `AccessService` caps every person's role on it at **commenter** (read and comment) wherever a database or record
     role is resolved, so `my_access`, every route's gate and the web's edit affordances agree; the two write gates say why in words
     (`assertNotReadOnly`).
   - **The data layer.** `AccessService.assertSystemWriter` is called by the write funnels themselves: `RecordsService.createBatch`,
     `update` and `planLinks`, `RelationsService.create` and its three link routes. A record, link or relation write that touches
     the database from any actor but its writer is refused. This closes the paths that never ask a role: a public form (actor
     null), a CSV import (a relation into it, links into it), `copy_records`, a GitHub link database, a source. A link is part of
     both records it joins, so a person who may edit a Members row still may not move its Time off links.
   - Plus three surfaces that would otherwise reach it sideways: a public form never offers a relation field into it (search,
     create), a Google Calendar binding on it is refused (a push would keep events the projection hard-deletes), and the Architect
     never matches it by name.
3. **It heals rather than trusts.** `TimeOffDbService.reconcile` rebuilds the database from the table (create the missing, update
   what differs, hard-delete the rest with its history) on every booking write, the switch, every membership event, an erasure and
   API start. It runs outside the request's credential and event origin: it is the system's write, not the booker's token or Runner
   run. An erasure waits for it and fails loudly if it failed (#418), rather than report success over a person's days.
4. **It exists only while Time off is on.** Off: the relation (and so the Members field) and the database are hard-deleted, not
   trashed — derived, personal data. On: rebuilt from the table. The switch reaches the projection through `WorkspaceEventsService`,
   because `WorkspacesModule` sits below the modules the projection needs.

## Consequences

- One place to change days (the Time off page, its API, the MCP `time_off` tool); the database is something to read, filter and
  comment on. No user database can add a relation into it, by the route or by an import.
- **What stays open, and why it is acceptable:** deleting the Members database (sever relations) or the space it lives in breaks the
  projection until the next run after a restore (next booking, membership change or API start); `duplicate_record` of a Members row
  does not copy its Time off links (one-to-many side b is skipped). A person's own personal view of it cannot be filtered or renamed
  (that needs editor), the same as a guest's view of any database they only read.
- A second read-only projection only needs its key in `READ_ONLY_SYSTEM_KEYS` and a service of its own.
- The projection's records carry history (it writes through `RecordsService`, like Members); deleting one deletes its history, so a
  removed booking or an erased person leaves no trace there.
- Escape hatch: removing the key from `READ_ONLY_SYSTEM_KEYS` makes it an ordinary editable system database again; the projection
  would then overwrite hand edits on its next run, which is why it is not done.
