# ADR-0023: Teams — share spaces and databases with a team, on the existing ladder

- **Status:** accepted (2026-12-12), Ievgen, decided on ticket #1021; model and API built on ticket #1425. The screens are ticket #1427
  (web) and the MCP tools are ticket #1428.
- **Builds on:** [ADR-0007](ADR-0007-access-grants.md) (the ladder), [ADR-0009](ADR-0009-contributor-rung.md) (`contributor`) and
  [ADR-0018](ADR-0018-restricted-spaces-and-databases.md) (restricted spaces and databases, sticky database restriction).
  **Amends none of them**: a team grant is one more row in the same list those ADRs resolve.

## Context

Dr.Wunder runs two groups (Group, Foundation) in one workspace. ADR-0018 can close a space and open it person by person, which is
twenty grants per space and a new set every time someone joins. Ievgen decided against a "no access" role: **teams**, shared at a
level on the ladder that already exists (Can view, Can comment, Can add, Can edit, Full = viewer, commenter, contributor, editor,
creator).

## Decision

1. **A team is a named set of people in one workspace** (`teams`, `team_members`). A person can be in several. Teams are admin-managed.
2. **A grant has one subject, a person XOR a team** (`access_grants.user_id` / `team_id`, CHECK `access_grants_subject_xor`). A team
   grant is on a space or a database, never a record (CHECK `access_grants_team_scope`).
3. **One resolver.** Every role is still read from the list `AccessService.guestGrants` builds. That list is now "the grants held by
   the person AND by their teams" (`grantsHeldBy`), so REST, MCP, search, relation lookups, exports, automations, agent runs and the
   portal inherit teams with no second check anywhere. The arithmetic is `access/grant-resolution.ts` (`pickGrantRole`), pure, with a
   unit test per case. The effective-access endpoint explains through the same functions the API decides with.
4. **The max rule.** A person's role on a database is the max over their role baseline (a member holds `creator` on anything not
   restricted), the grants of every team they are in, and their own grants. A restricted database is opened only by a grant ON the
   database, never by its space's grant (ADR-0018's sticky rule, unchanged for teams).
5. **The explicit lower exception.** A personal grant carrying `overrides_teams` wins over every team grant for that person, even when
   it is lower: Fiona is in Foundation (editor) and is set to viewer. It is decided on the most specific scope (database before
   space), and only a plain personal grant on a MORE specific scope can raise it again; a team grant never does. It only matters on a
   restricted resource, because an open one gives a member the baseline anyway. It never removes visibility (the lowest rung is
   viewer). Level `none` is the explicit "No access": it needs the flag, a RESTRICTED space or database (on an open one every member
   has the baseline, and a database open inside a restricted space is opened by the space's grant, so both are 422), and never sits on
   a team grant or a record. It is applied where the grants list is built (`applyNoAccess`), so every consumer sees what the pick sees.
   Without the flag, a lower personal grant changes nothing: highest wins, as before. Only a personal grant can be an
   exception (CHECK `access_grants_exception_personal`). The effective-access endpoint names the source accordingly: a plain
   personal grant is `person`; only a grant carrying `overrides_teams` is `exception` (a lower level or No access).
6. **A new space belongs to its creator's teams.** A member who is in one or more teams and creates a space gets it **restricted**,
   shared with each of their teams at editor, and keeps a personal `creator` grant (admins hold everything already). Other teams get
   nothing until an admin shares wider. A creator in no team gets an open space, exactly as before. System paths with no person behind
   them (the "Agentic OS" space, GitHub and Linear mirrors) are not covered and create open spaces as before.
7. **No team, no change.** A member in no team sees only what is unrestricted. A workspace with no teams runs the code it ran before.
8. **Read-only system databases stay capped at commenter** (ADR-0022) whatever a team grants.
9. **Invites carry it.** `invites.teams` and `invites.grants` (now also for members, with `overrides_teams`) are editable while the
   invite is pending (`PATCH .../invites/:invite`) and applied on accept; a team deleted in between is skipped, never a failed accept.
10. **Removal.** Deleting a team deletes its grants and memberships (cascade). Removing a person from the workspace, or a GDPR
    erasure, takes them out of every team. The workspace export carries the teams and their member ids next to the grants.

## Audit

`team.created`, `team.changed` (rename, members added or removed), `team.deleted`, `team.grant_set`, `team.grant_removed`,
`access.exception_set`, `access.exception_removed`, written to `activity_events` by the writing service in the same transaction.

## Consequences and what is NOT here

- Leaving a team removes what the team gave. The creator's personal `creator` grant (rule 6) is deliberately NOT team-derived, so a
  space survives its creator changing team.
- An exception on a space and a plain grant on a database: the plain grant wins only if it is higher. Illia reviews this reading.
- An invite can change role while pending; guest to member takes a seat (the same Free ceiling as creating one) and to admin clears teams and grants.
- Teams are not nested and have no roles of their own (no team admins).
- The access matrix, per-person and per-team pages, the invite dialog and the Share dialog are ticket #1427. The MCP tools are ticket #1428.
