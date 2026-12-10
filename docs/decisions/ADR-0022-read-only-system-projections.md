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
2. **People cannot write it, admins included.** `READ_ONLY_SYSTEM_KEYS` (`common/system-databases.ts`) names it. `AccessService` caps
   every person's role on it at **viewer** wherever a database or record role is resolved, so `my_access`, every write gate and the
   web's edit affordances agree; the two gates say why in words (`assertNotReadOnly`). A link is part of both records it joins, so a
   person who may edit a Members row still may not add or remove links into it (`assertLinksWritable`, in `planLinks` and the three
   links routes). The projection writes without a membership and is never capped.
3. **It heals rather than trusts.** `TimeOffDbService.reconcile` rebuilds the database from the table (create the missing, update
   what differs, hard-delete the rest with its history) on every booking write, the switch, every membership event, an erasure and
   API start. A path the guards miss (an admin's duplicate of a Members row, an auto-link rule) is put back on the next run.
4. **It exists only while Time off is on.** Off: the relation (and so the Members field) and the database are hard-deleted, not
   trashed — derived, personal data. On: rebuilt from the table. The switch reaches the projection through `WorkspaceEventsService`,
   because `WorkspacesModule` sits below the modules the projection needs.

## Consequences

- One place to change days (the Time off page, its API, the MCP `time_off` tool); the database is something to read and filter.
  A user database cannot add a relation INTO it (creator on both sides is needed, and nobody has it).
- A second read-only projection only needs its key in `READ_ONLY_SYSTEM_KEYS` and a service of its own.
- The projection's records carry history (it writes through `RecordsService`, like Members); deleting one deletes its history, so a
  removed booking or an erased person leaves no trace there.
- Escape hatch: removing the key from `READ_ONLY_SYSTEM_KEYS` makes it an ordinary editable system database again; the projection
  would then overwrite hand edits on its next run, which is why it is not done.
