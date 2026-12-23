# Agent contracts (ticket #1517)

Part C of the split on ticket #1345 (part A: the personality, ticket #1515; part B: coaching notes, ticket #1516).

A contract is a **signed snapshot** of five things an owner agreed to when they hired an agent. It is a readable page over the settings
the agent already has. **It is not a second permission system**: approvals, scope, the manager's own access and every admin rule
(`agent_write_gates`, `action_gate_policies`) keep deciding what an agent can do, and a contract can only make a run use *less* than
the live settings allow.

## What is in the snapshot, and what is not

`packages/schemas/src/agent-contract.ts` (`agentContractSnapshotSchema`, strict, `shape: 1`).

| Part | Contents | Read from |
| --- | --- | --- |
| role | `goal`, `instructions` (the stored rich text) | the agent record |
| access | `level` (the highest of read/write/admin; none = read), `databases`, `spaces` (the entries as written) | `scopes`, `target_databases`, `target_spaces` |
| budget | `monthly_token_budget`, `monthly_run_cap` (null = none) | the two budget fields |
| approvals | `ask_first` (delete, webhook, email, run_button, outward) | `approval_policy` |
| personality | `traits`, `voice`, `always`, `never` | the personality row (ticket #1515) |

**Not in it, each on purpose:** the personality's `examples` (and the coaching notes of ticket #1516): they need no signature, so they
are live; skills; the name and avatar; `tools`, `model`, `ai_mode` and wake sources (a person sets how the agent runs, not what it
agreed to); `enabled` (switching an agent off must always be at once); and every admin rule (they always apply, whatever is signed).

## Drafts are derived, not stored

There is no draft row. The agent's live settings are the draft; the last signed version is the ceiling. `agent_contracts` holds only
signed versions (`signed`, then `superseded` by the next signature; one `signed` row per agent is a partial unique index).

Why: every path that changes a setting (the record API, bulk update, MCP, `setup_agents`, automations, the personality route) would
otherwise have to remember to create or update a draft, and one that forgot would silently skip the contract. A derived draft cannot be
missed, because it is a comparison made when the settings are read. `agent-contract.test.ts` still drives each path and checks it
shows up.

## What a run uses (`agent-contract.logic.ts`, the one place the rule lives)

No signed version: the live settings, exactly as before. With one, the live setting **narrowed** by the signed one:

| Setting | A run uses |
| --- | --- |
| Goal, instructions | the signed text |
| Dials, voice, Always, Never | the signed text (examples stay live) |
| Level | the lower of live and signed |
| Target databases and spaces | the entries both name (case-insensitive); never unbound while the signed version was bound, even with an empty intersection (that reaches nothing, not everything) |
| Approvals | everything either names |
| Budget | the lower of each limit; a limit beats none |

Wired in: `readAgentTargets` (so the request guard, the agent scope route, the Runner claim and agent creation all agree),
`loadAgentApprovalPolicy`, `AgentBudgetService.limitsFor`, `AgentPersonalityStore.blockFor`, `AgentsService.dispatchRun` and the
Runner claim's goal, instructions and database list. The level is applied to server runs (`dispatchRun`); a Runner's per-run
credential is capped at write regardless.

## Tightening and widening

| Change | Kind | In force |
| --- | --- | --- |
| Level lowered | tightens | at once |
| Level raised | widens | on signature |
| Target entry removed | tightens | at once |
| Target entry added | widens | on signature |
| Every entry removed (no longer bound) | widens | on signature |
| An unbound agent gets its first target | tightens | at once |
| Budget lowered, or a limit added | tightens | at once |
| Budget raised, or a limit removed | widens | on signature |
| Approval added | tightens | at once |
| Approval removed | widens | on signature |
| Goal, instructions, dials, voice, Always, Never | changes | on signature (runs keep the signed text) |

Role and personality text are not controls ("the system prompt is not a mechanism"), so they are held back, not enforced. Entries are
compared as written: spelling a database by id instead of by name is one removal and one addition. That fails closed.

## Signing

`POST /workspaces/{ws}/agents/{agent}/contract/sign`, body `{ review_hash }`. `@SessionOnly()` and `@NoRunCredential()`, and the
service repeats the check from the credential's provenance. The signer is the agent's manager or a workspace admin. An agent's token,
a personal API token (what an MCP connection carries), an OAuth AI connection and a Runner's run credential are all refused, so MCP
can read a contract and prepare a draft but not sign.

`review_hash` names exactly the live settings and signed version the person looked at. If anything changed since, 409
`draft_changed` and nothing is signed; 409 `nothing_to_sign` when the settings already match. The version is written in one
transaction that locks the agent record, so two signatures cannot both win.

## Not built here

`DELETE` / discard draft: discarding would write the signed values back into the agent record (option ids, manager rules,
history) and the personality row, a second write path. The contract response carries `signed` next to `live` for every change, so a
client can restore through the existing update routes. Left as a follow-up.
