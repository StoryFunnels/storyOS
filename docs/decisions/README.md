# Architecture Decision Records

Decisions we don't relitigate. If you want to change one, open a new ADR that supersedes it — don't edit history.

## Template

```markdown
# ADR-NNNN: <Title>

- **Status:** accepted | superseded by ADR-XXXX
- **Date:** YYYY-MM-DD

## Context
<the problem and the forces at play>

## Decision
<what we chose>

## Consequences
<what this buys us, what it costs, what the escape hatch is>
```

## Index

- [ADR-0001 — Stack](ADR-0001-stack.md)
- [ADR-0002 — Record storage: JSONB](ADR-0002-record-storage-jsonb.md)
- [ADR-0003 — API conventions](ADR-0003-api-conventions.md)
- [ADR-0004 — No webhooks in v1](ADR-0004-no-webhooks-v1.md)
- [ADR-0005 — Record ordering: one fractional index per database](ADR-0005-record-ordering.md)
- [ADR-0006 — Spaces as the guest-scoping unit](ADR-0006-spaces.md)
- [ADR-0007 — Access grants](ADR-0007-access-grants.md)
- [ADR-0008 — Outgoing webhooks](ADR-0008-outgoing-webhooks.md)
- [ADR-0009 — The `contributor` rung](ADR-0009-contributor-rung.md)
- [ADR-0010 — The agentic execution engine](ADR-0010-agentic-os-engine.md)
- [ADR-0011 — Workflow state field: select + shared category layer](ADR-0011-workflow-state-field.md)
- [ADR-0012 — Converting a text/select field into a relation](ADR-0012-field-to-relation-conversion.md)
- [ADR-0013 — Migration framework + external-id primitive](ADR-0013-migration-framework.md)
- [ADR-0014 — Billing: one Stripe customer and subscription per workspace](ADR-0014-billing-per-workspace.md)
- [ADR-0015 — Data durability and recovery](ADR-0015-data-durability-and-recovery.md)
- [ADR-0016 — Tyron: the conversational agent runtime](ADR-0016-tyron-conversational-runtime.md)
- [ADR-0017 — Members: workspace people as a projected system database](ADR-0017-members-people-model.md)
- [ADR-0019 — Per-viewer state: one primitive for overlays](ADR-0019-per-viewer-state.md)
- [ADR-0020 — Multi-source boards: one column set, per-source mapping](ADR-0020-multi-source-boards.md)
- [ADR-0021 — The StoryOS Runner: wake hired agents inside the customer's own Claude Code or Cursor](ADR-0021-storyos-runner.md)
- [ADR-0022 — A projection kept by StoryOS is read-only to people (Time off in the people model)](ADR-0022-read-only-system-projections.md)
- [ADR-0023 — Teams: share spaces and databases with a team, on the existing ladder](ADR-0023-teams.md)
