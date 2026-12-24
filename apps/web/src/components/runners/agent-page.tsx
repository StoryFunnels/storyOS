'use client';

import { entityGateView } from '@/components/quill/entity-gate';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useMembers } from '@/components/table-view/use-table-data';
import { apiErrorMessage } from '@/lib/api';
import { asksBeforeLine, asksBeforePhrases, summaryFor } from '@/lib/runners/agents';
import { runnerLineState } from '@/lib/runners/runner-state';
import type { AgentView } from '@/lib/runners/agents';
import { useAgentBudget, useAgents, useAgentWakes, useMyUserId, useRunnerMutations, useRunners, useSaveAgentSettings, useWakeSummary } from '@/lib/runners/queries';
import { canSeeRunnerDetails, canLetAgentThink, canRunAgentNow, canSetupAgents } from '@/lib/runners/access';
import { confirmLetItThink, runWithoutAiToast } from '@/lib/runners/let-it-think-copy';
import { letItThinkToast, NON_AI, offersLetItThink, offersRunNow, offersRunWithoutAi, openManualWake, OWN_AI, runNowToast, soleOnlineRunner } from '@/lib/runners/let-it-think';
import { useAgentsDatabaseAccess, useRunNow, useSetAiMode } from '@/lib/runners/use-let-it-think';
import { useDatabases, useWorkspace } from '@/lib/queries';
import type { DatabaseSummary } from '@/lib/queries';
import { AGENT_SYSTEM_LABELS, agentSystemDatabases } from '@/lib/system-databases';
import { canChangeRunsOn, ownerRunners } from '@/lib/runners/runs-on';
import { canEditAgentSettings } from '@/lib/runners/agent-settings';
import { clockTime, limitBrand, shortDate, toolName } from '@/lib/runners/words';
import { offersCatchUp } from '@/lib/runners/catch-up';
import { QUEUE_HIDDEN, isLimited, waitingFacts } from '@/lib/runners/visibility';
import { CATCH_UP_FAILED, startedToast } from '@/lib/runners/catch-up-copy';
import { useCatchUp, useCatchUpScope } from '@/lib/runners/use-catch-up';
import { useCatchUpList } from '@/lib/runners/use-catch-up-list';
import { usableList } from '@/lib/runners/catch-up-list';
import { useAgentScope, useAgentWakeSources } from '@/lib/runners/use-agent-facts';
import { canReadWakeFacts } from '@/lib/runners/wake-facts';
import { canReadWakeSources } from '@/lib/runners/wake-sources';
import { NonAiLine, RunNowButton } from './let-it-think';
import { FirstRunCard } from './first-run-card';
import { AgentAdvanced } from './agent-advanced';
import { CatchUpBox } from './catch-up-box';
import { RunList } from './run-list';
import { AgentMark } from './agent-mark';
import { BudgetCard } from './budget-card';
import { ContractCard } from './contract-card';
import { PersonalityCard } from './personality-card';
import { usePersonality } from '@/lib/runners/personality-queries';
import { BudgetUsageLine } from './usage-tab';
import { canChangeBudget } from '@/lib/runners/budget';
import { RunnerUnknownLine } from './runner-unknown-line';
import { WakeSourcesValue, WorksInValue } from './agent-wake-facts';
import { RunsOnLine } from './runs-on-line';

/**
 * Ticket #1139 AC1, AC3, AC5 — one agent's page: who it is, where it runs ("Runs on <machine> · <tool> [Change]"), the first-time
 * moment when nothing serves it yet, and its runs with their states.
 *
 * Everything on it is read from the real API: the agent is its record in the Agents database, "Runs on" is `agent-wakes/summary`
 * (the assignment, visible to anyone who can read the agent), the Runner list behind Change is the viewer's own Runners and only
 * offered to the agent's OWNER (ADR-0021 Q2), and the rows are the wake queue with the server-derived `run_state`.
 */
export function AgentPage({ ws, agentId }: { ws: string; agentId: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMyUserId();
  const { agents, dbId, myAccess, settingsFieldsReady, budgetFieldsReady, loading, error } = useAgents(ws);
  const agent = agents.find((a) => a.id === agentId);
  const usesRunner = Boolean(agent?.usesRunner);
  const runners = useRunners(ws);
  const summary = useWakeSummary(ws);
  const wakes = useAgentWakes(ws, agent?.id);
  // Ticket #1268: the API answers 404 (read here as `null`) to a viewer who may not read both the Agents and the Runs database: then no card.
  const budget = useAgentBudget(ws, agent?.id);
  // Ticket #1519: the picture and the personality (ticket #1515). A viewer it 404s or 403s gets today's mark and no card.
  const personality = usePersonality(ws, agent?.id);
  const members = useMembers(ws, true);
  const m = useRunnerMutations(ws);
  const saveSettings = useSaveAgentSettings(ws, dbId);
  const databases = useDatabases(ws);
  const workspaceInfo = useWorkspace(ws).data;
  const role = workspaceInfo?.role;
  const masked = !canSeeRunnerDetails(role);
  const agentsAccess = useAgentsDatabaseAccess(ws);
  const aiMode = useSetAiMode(ws, dbId);
  const runNow = useRunNow(ws);
  const confirm = useConfirm();
  // Ticket #1152: the count is the server's (`catch_up` in the summary, null for anyone but the owner or an admin); the words
  // (noun, state) are read only once there is a box to word, and fall back to "record" if they cannot be.
  const catchUpRow = summaryFor(summary.data, agentId);
  // Ticket #1276: a queue the API says is partly hidden from this viewer gets no count at all (not "waiting 0"), and no catch-up box.
  const queue = waitingFacts(catchUpRow);
  const catchUp = queue.catchUp;
  const catchUpWords = useCatchUpScope(ws, agentId, catchUp !== null);
  const catchUpMutation = useCatchUp(ws);
  // Ticket #1224: the names behind the count. Asked only where the count is told (non-null, so never for a guest or another member)
  // and where the box can show; a refusal or a failure leaves the count UI untouched.
  const catchUpList = useCatchUpList(ws, agentId, catchUp !== null && usesRunner && !masked);
  const waitingList = usableList(catchUpList.data, catchUp);
  const [catchUpError, setCatchUpError] = useState<string | null>(null);
  // Ticket #1289: where it works (the scope read is admin-only on the server, so nobody else is asked and nobody else sees the
  // row: hidden, never "nothing configured").
  const readsFacts = canReadWakeFacts(role);
  // Wakes when is one call readable by an admin or the agent's MANAGER (its owner); anyone else gets the row hidden, nothing asked.
  const readsWakeSources = canReadWakeSources({ role, isManager: canChangeRunsOn(agent?.ownerId, me) });
  const wakeSources = useAgentWakeSources(ws, agentId, readsWakeSources);
  const scope = useAgentScope(ws, agentId, readsFacts);

  if (loading) return <p className="p-6 text-body text-muted">Loading…</p>;
  // #1291 — an agent that is not in the list this person may read is the 404 page (the same one every other missing thing gets);
  // a list that failed to load says nothing about the agent, so that is a Retry.
  if (error) return entityGateView({ kind: 'failed', error: null }, () => void qc.invalidateQueries());
  if (!agent) return entityGateView({ kind: 'gone' });

  const isOwner = canChangeRunsOn(agent.ownerId, me);
  const ownerName = isOwner ? 'you' : (members.data?.find((x) => x.user.id === agent.ownerId)?.user.name ?? 'its owner');
  const row = summaryFor(summary.data, agent.id);
  // Ticket #1223: "No Runner yet" is only said once the summary has loaded and named none; loading and failed say something else.
  const runnerState = runnerLineState(summary, agent.id);
  const assigned = runnerState.kind === 'assigned' ? runnerState.runner : null;
  const mine = ownerRunners(runners.data ?? [], agent.ownerId, me);
  const assignedRunner = mine.find((r) => r.id === assigned?.id);
  const workspaceModel = workspaceInfo?.settings?.default_agent_model ?? null;
  const goAdd = () => router.push(`/w/${ws}/settings/runners?add=1`);

  // Ticket #1210: the manager (or an admin) may move a Non-AI agent to Your own AI from here, preselecting the manager's only online Runner.
  const ownAiOptionId = agentsAccess.optionId(OWN_AI);
  const mayLetItThink = offersLetItThink(agent) && canLetAgentThink({ role, isOwner, myAccess: agentsAccess.myAccess }) && Boolean(dbId) && Boolean(ownAiOptionId);
  async function letItThink() {
    if (!ownAiOptionId) return;
    // Cost and privacy in plain words, and that no run starts by itself: one Cancel away from a slip.
    if (!(await confirm(confirmLetItThink(agent!.name)))) return;
    const preselect = soleOnlineRunner(mine);
    aiMode.letItThink.mutate(
      { agentId: agent!.id, ownAiOptionId, preselect: preselect ? { id: preselect.id, name: preselect.name } : null },
      {
        onSuccess: (result) => (result.assignError ? toast.warning : toast.success)(letItThinkToast(agent!.name, result, isOwner)),
        onError: (e) => toast.error(apiErrorMessage(e, 'Could not switch this agent to your AI. Try again.')),
      },
    );
  }
  // Ticket #1210: the way back lives in Advanced, for the same people, and only for an agent that thinks with their own AI.
  const nonAiOptionId = agentsAccess.optionId(NON_AI);
  const mayRunWithoutAi = offersRunWithoutAi(agent) && canLetAgentThink({ role, isOwner, myAccess: agentsAccess.myAccess }) && Boolean(dbId) && Boolean(nonAiOptionId);
  function runWithoutAi() {
    if (!nonAiOptionId) return;
    aiMode.switchBack.mutate(
      { agentId: agent!.id, nonAiOptionId },
      {
        onSuccess: () => toast.success(runWithoutAiToast(agent!.name)),
        onError: (e) => toast.error(apiErrorMessage(e, 'Could not switch this agent. Try again.')),
      },
    );
  }
  // Ticket #1210: "Run now" is a manual wake, for an agent a Runner serves, for an admin (the start endpoint is admin-only).
  const mayRunNow = offersRunNow(agent, assigned, canRunAgentNow(role));
  function runAgentNow() {
    runNow.mutate(agent!.id, {
      onSuccess: () => toast.success(runNowToast(agent!.name, Boolean(row?.can_run), assigned?.name ?? null)),
      onError: (e) => toast.error(apiErrorMessage(e, 'Could not start this agent. Try again.')),
    });
  }

  function pick(runnerId: string) {
    m.assign.mutate(
      { agentId: agent!.id, runnerId },
      { onError: (e) => toast.error(apiErrorMessage(e, 'Could not change where this agent runs. Try again.')) },
    );
  }

  return (
    <div className="mx-auto flex max-w-[700px] flex-col gap-[18px] p-4 sm:p-8" data-testid="agent-page">
      {/* Ticket #1289 item 2: the way back. Hiring belongs to the list, not to one agent's page. */}
      <Link href={`/w/${ws}/agents`} className="-mb-1 w-fit text-label font-semibold text-primary-text hover:underline" data-testid="agent-back">
        ← Agents
      </Link>
      <div className="flex items-start gap-3">
        <AgentMark name={agent.name} avatar={personality.data?.avatar} size="md" />
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">{agent.name}</h1>
          <p className="mt-0.5 text-body leading-normal text-muted">{agent.hiredAt ? `Hired ${shortDate(agent.hiredAt)} · ` : ''}Reports to {ownerName}</p>
        </div>
      </div>

      {usesRunner ? (
        <>
          {/* A non-owner sees where it runs, read-only: listing or assigning someone else's Runner is not possible. */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
            {runnerState.kind === 'loading' || runnerState.kind === 'failed' ? (
              <RunnerUnknownLine failed={runnerState.kind === 'failed'} onRetry={() => void summary.refetch()} retrying={summary.isFetching} />
            ) : (
              <RunsOnLine assigned={assigned} runners={mine} canChange={isOwner} masked={masked} onPick={pick} onAdd={goAdd} now={new Date()} pending={m.assign.isPending} />
            )}
            {mayRunNow && <RunNowButton onRun={runAgentNow} pending={runNow.isPending} alreadyQueued={openManualWake(wakes.data?.data ?? [])} />}
          </div>
          {/* Ticket #1152: records already in its trigger state before it could run never wake it; one click starts them. */}
          {catchUp !== null && offersCatchUp({ usesRunner, hasRunner: Boolean(assigned), mayLearnMachine: !masked, count: catchUp }) && (
            <CatchUpBox
              agentName={agent.name}
              count={catchUp}
              words={catchUpWords}
              list={waitingList}
              job={agent.job}
              asksPhrases={asksBeforePhrases(agent.asksBefore)}
              runs={{
                machine: assigned?.name ?? null,
                tool: assignedRunner ? toolName(assignedRunner.chosen_tool, assignedRunner.tools) : null,
                brand: assignedRunner?.chosen_tool ? limitBrand(assignedRunner.chosen_tool, assignedRunner.tools) : null,
                runner: assignedRunner ?? null,
                clock: (iso) => clockTime(iso),
              }}
              pending={catchUpMutation.isPending}
              error={catchUpError}
              onOpen={() => setCatchUpError(null)}
              onStart={async () => {
                setCatchUpError(null);
                try {
                  const result = await catchUpMutation.mutateAsync(agent.id);
                  toast.success(startedToast(agent.name, result, catchUpWords));
                  return true;
                } catch (e) {
                  setCatchUpError(apiErrorMessage(e, CATCH_UP_FAILED));
                  return false;
                }
              }}
            />
          )}
          {runnerState.kind === 'none' &&
            (isOwner ? (
              <FirstRunCard
                agentName={agent.name}
                recordsWaiting={queue.recordsWaiting}
                noun={catchUpWords.noun}
                onAdd={goAdd}
              />
            ) : (
              <p className="m-0 text-body text-muted" data-testid="owner-must-add">
                {agent.name} hasn’t started work yet. {ownerName === 'its owner' ? 'Its owner' : ownerName} needs to add a Runner for it.
                {queue.hidden ? (
                  <span className="text-muted" data-testid="queue-hidden">
                    {' '}
                    Its queue: {QUEUE_HIDDEN}.
                  </span>
                ) : queue.queued ? (
                  ` ${queue.queued}.`
                ) : (
                  ''
                )}
              </p>
            ))}
        </>
      ) : (
        !agent.enabled ? (
          <p className="m-0 text-body text-muted" data-testid="no-runner-needed">
            Switched off. StoryOS will not run it.
          </p>
        ) : agent.aiMode === 'StoryOS AI' ? (
          <p className="m-0 text-body text-muted" data-testid="no-runner-needed">
            It thinks with StoryOS AI, so it needs no Runner.
          </p>
        ) : (
          <NonAiLine onAct={mayLetItThink ? letItThink : undefined} pending={aiMode.letItThink.isPending} />
        )
      )}

      <Facts
        agent={agent}
        wakes={wakeSources.state.status === 'hidden' ? null : <WakeSourcesValue state={wakeSources.state} ws={ws} onRetry={wakeSources.retry} />}
        works={readsFacts ? <WorksInValue state={scope} ws={ws} databases={databases.data} /> : null}
      />
      {personality.data && <PersonalityCard ws={ws} agentId={agent.id} agentName={agent.name} read={personality.data} canEdit={isOwner || canSetupAgents(role)} ownerName={isOwner || ownerName === 'its owner' ? null : ownerName} />}
      <ContractCard ws={ws} agentId={agent.id} agentName={agent.name} managerName={isOwner ? null : ownerName} />
      {(budget.isPending || budget.isError || budget.data) && (
        <BudgetCard
          status={budget.isPending ? 'loading' : budget.isError ? 'error' : 'ready'}
          budget={budget.data ?? null}
          agentName={agent.name}
          canEdit={canChangeBudget({ role, isManager: isOwner, myAccess })}
          ownerName={isOwner || ownerName === 'its owner' ? null : ownerName}
          saving={saveSettings.isPending}
          onSave={(values) => saveSettings.mutateAsync({ agentId: agent.id, values, ensureFields: !budgetFieldsReady })}
          onRetry={() => void budget.refetch()}
          footer={<BudgetUsageLine ws={ws} agentId={agent.id} />}
        />
      )}
      {/* Ticket #1180 — only an agent a Runner serves has tools and a model to choose; a guest is never shown it (same gate as the machine name). */}
      {usesRunner && !masked && (
        <AgentAdvanced
          savedTools={agent.tools}
          savedModel={agent.model}
          workspaceDefaultModel={workspaceModel}
          canEdit={canEditAgentSettings(myAccess)}
          ownerName={isOwner || ownerName === 'its owner' ? null : ownerName}
          brand={assignedRunner?.chosen_tool ? limitBrand(assignedRunner.chosen_tool, assignedRunner.tools) : 'AI'}
          chosenTool={assignedRunner?.chosen_tool}
          saving={saveSettings.isPending}
          onSave={(values) => saveSettings.mutateAsync({ agentId: agent.id, values, ensureFields: !settingsFieldsReady })}
          runWithoutAi={mayRunWithoutAi ? { onSwitch: runWithoutAi, pending: aiMode.switchBack.isPending } : undefined}
        />
      )}
      <RunList watch budgetHref={budget.data ? '#budget' : undefined} masked={masked} limited={isLimited(wakes.data?.visibility)} agentName={agent.name} ws={ws} notStarted={catchUp !== null && offersCatchUp({ usesRunner, hasRunner: Boolean(assigned), mayLearnMachine: !masked, count: catchUp }) ? waitingList : null} notStartedWords={catchUpWords} wakes={wakes.data?.data ?? []} more={Boolean(wakes.data?.next_cursor)} loading={wakes.isPending} error={wakes.isError} />
      <SystemTables ws={ws} databases={databases.data ?? []} />
    </div>
  );
}

/** Ticket #1289 item 8: "Agent runs" and "Triggers" left the sidebar; the raw tables stay one link from here. Absent until the database exists (or for anyone who cannot open it). */
function SystemTables({ ws, databases }: { ws: string; databases: readonly DatabaseSummary[] }) {
  const sys = agentSystemDatabases(databases);
  const links = (['runs', 'agent triggers'] as const).flatMap((k) => (sys[k] ? [{ label: AGENT_SYSTEM_LABELS[k], id: sys[k]!.id }] : []));
  if (links.length === 0) return null;
  return (
    <p className="m-0 text-label text-muted" data-testid="agent-system-tables">
      The same records as tables:{' '}
      {links.map((l, i) => (
        <span key={l.id}>
          {i > 0 && ' · '}
          <Link className="font-semibold text-primary-text hover:underline" href={`/w/${ws}/d/${l.id}`}>
            {l.label}
          </Link>
        </span>
      ))}
      .
    </p>
  );
}

function Facts({ agent, wakes, works }: { agent: AgentView; wakes: ReactNode; works: ReactNode }) {
  const rows: Array<[string, ReactNode]> = [];
  if (agent.job) rows.push(['Its job', agent.job]);
  if (wakes) rows.push(['Wakes when', wakes]);
  if (works) rows.push(['Works in', works]);
  if (agent.asksBefore.length) rows.push(['Asks before', asksBeforeLine(agent.asksBefore)]);
  if (rows.length === 0) return null;
  return (
    <dl className="m-0 grid grid-cols-1 gap-x-3.5 gap-y-1.5 rounded-[var(--radius-card)] border border-border-default bg-card px-3.5 py-3 text-body sm:grid-cols-[140px_1fr]" data-testid="agent-facts">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="mt-1.5 text-muted sm:mt-0">{k}</dt>
          <dd className="m-0 text-ink">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
