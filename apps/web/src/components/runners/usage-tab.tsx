'use client';

import { ChevronRight, Info } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { EmptyState } from '@/components/ui/empty-state';
import { Segmented } from '@/components/ui/segmented';
import { AgentMark } from '@/components/runners/agent-mark';
import { compactCount, runsView, tokensView } from '@/lib/runners/budget';
import { shortDate } from '@/lib/runners/words';
import type { BudgetDto, MetricView } from '@/lib/runners/budget';
import { useAgents, useAgentBudget } from '@/lib/runners/queries';
import {
  USAGE_PERIOD_OPTIONS,
  budgetCardUsageLine,
  costShare,
  costText,
  costTileSub,
  countText,
  modelName,
  noRunsYet,
  periodRange,
  rowCostSub,
  tokensText,
  tokensTotal,
  totalCostText,
  beforePeriodNote,
  chartWeeks,
  modelsNullLast,
  trendVerdict,
  usedBy,
  usedByText,
  weekBars,
} from '@/lib/runners/usage';
import type { AgentUsage, UsageAgentRow, UsageModelRow, UsagePeriodKey, WeekBar } from '@/lib/runners/usage';
import type { AgentAvatarValue } from '@/lib/runners/personality';
import { useAgentUsage } from '@/lib/runners/usage-queries';
import { cn } from '@/lib/utils';

/**
 * Ticket #1502 (Dara's design on ticket #1487) - AI > Agents > Usage: how much the agents used, whether it is going up, and which
 * agent used the most. A second tab on the Agents page, not a new menu item (ticket #932).
 *
 * Two lines are the page's conditions (Ievgen, 23 Dec), and they are body-size ink in a bordered block, never grey or a tooltip:
 *  1. "This is what your agents used on your own AI account, not on StoryOS. StoryOS doesn't charge for it." directly under the total;
 *  2. every model is named as the run reported it, with its version; a name we do not know is shown exactly as sent.
 * The cost is an estimate, said once in plain words next to the total. Budgets are NOT set here (one place: the agent's page): the
 * column reads the existing budget and its states.
 */
export const OWN_ACCOUNT_LINE = 'This is what your agents used on your own AI account, not on StoryOS. StoryOS doesn’t charge for it.';
export const ESTIMATE_LINE =
  'The cost is an estimate, not a bill: what the same tokens would cost at the AI provider’s published API prices. What you actually pay depends on your plan with the AI provider.';

type View = 'agent' | 'model';

export function UsageTab({ ws, now = new Date() }: { ws: string; now?: Date }) {
  const [period, setPeriod] = useState<UsagePeriodKey>('this_month');
  const [view, setView] = useState<View>('agent');
  const usage = useAgentUsage(ws, period);

  // On a phone the app's round + button floats over the bottom-right corner: the room under the footnote keeps it from covering it (ticket #1523).
  return (
    <div className="flex flex-col gap-[18px] max-[700px]:pb-20" data-testid="usage-tab">
      <div className="flex flex-wrap items-center justify-between gap-2.5 max-[700px]:flex-col max-[700px]:items-stretch">
        <Segmented label="Period" options={USAGE_PERIOD_OPTIONS} value={period} onChange={setPeriod} className="max-[700px]:w-full" itemClassName="max-[700px]:flex-1" />
        <Segmented
          label="Group by"
          className="max-[700px]:w-full"
          itemClassName="max-[700px]:flex-1"
          options={[
            { value: 'agent', label: 'By agent' },
            { value: 'model', label: 'By model' },
          ]}
          value={view}
          onChange={setView}
        />
      </div>
      {usage.isPending ? (
        <p role="status" className="m-0 text-body text-muted">
          Loading…
        </p>
      ) : usage.isError ? (
        <p role="alert" className="m-0 text-body text-error">
          Could not load usage. Try again in a moment.{' '}
          <button type="button" className="font-medium text-primary-text underline" onClick={() => void usage.refetch()}>
            Try again
          </button>
        </p>
      ) : usage.data === null ? (
        <EmptyState variant="list" title="Usage is not available to you. It shows the agents you can see, and you can see none yet." />
      ) : noRunsYet(usage.data) ? (
        <NoRunsYet ws={ws} period={period} />
      ) : (
        <Body ws={ws} usage={usage.data} view={view} now={now} />
      )}
    </div>
  );
}

function NoRunsYet({ ws, period }: { ws: string; period: UsagePeriodKey }) {
  const label = period === 'this_month' ? 'this month' : period === 'last_month' ? 'last month' : 'in these 12 weeks';
  return (
    <div data-testid="usage-empty">
      <EmptyState
        variant="big"
        title={`No runs yet ${label}`}
        body="Usage shows up here after an agent’s first run: runs, tokens and an estimated cost for each agent."
        action={{ label: 'Add a Runner', onClick: () => window.location.assign(`/w/${ws}/settings/runners`), variant: 'secondary' }}
      />
    </div>
  );
}

function Body({ ws, usage, view, now }: { ws: string; usage: AgentUsage; view: View; now: Date }) {
  const t = usage.totals;
  const tokens = tokensTotal(t);
  const cost = totalCostText(t);
  return (
    <>
      <div className="grid grid-cols-3 overflow-hidden rounded-[var(--radius-card)] border border-border-default bg-card" data-testid="usage-tiles">
        <Tile label="Runs" value={countText(t.runs)} sub={periodRange(usage.period, now)} />
        <Tile label="Tokens" value={tokens === null ? 'Not reported' : tokensText(tokens)} sub="in and out" />
        <Tile label="Estimated cost" value={cost || 'No cost reported'} sub={costTileSub(t)} testId="usage-cost" last />
      </div>
      <OwnAccountBlock />
      {view === 'agent' ? (
        <>
          <Weekly usage={usage} now={now} />
          <AgentTable ws={ws} usage={usage} />
        </>
      ) : (
        <ModelTable usage={usage} />
      )}
    </>
  );
}

function Tile({ label, value, sub, last, testId }: { label: string; value: string; sub: string; last?: boolean; testId?: string }) {
  return (
    <div className={cn('min-w-0 px-4 py-3', !last && 'border-r border-border-default')}>
      <div className="text-body text-muted">{label}</div>
      <div className="mt-0.5 text-[22px] font-bold leading-[28px] tracking-[-0.02em] text-ink" data-testid={testId}>
        {value}
      </div>
      <div className="text-label text-muted">{sub}</div>
    </div>
  );
}

/** The page's two statements about the money, in full-size ink with a coloured edge: not grey, not a tooltip, at every width. */
export function OwnAccountBlock() {
  return (
    <div role="note" className="flex gap-3 rounded-[var(--radius-card)] border border-border-default border-l-[3px] border-l-primary bg-card px-4 py-3.5 text-body leading-normal text-ink" data-testid="usage-own-account">
      <Info aria-hidden className="mt-0.5 h-4 w-4 shrink-0 text-ink-secondary" />
      <div className="flex min-w-0 flex-col gap-2">
        <p className="m-0">
          <b className="font-semibold">This is what your agents used on your own AI account, not on StoryOS.</b> StoryOS doesn’t charge for it.
        </p>
        <p className="m-0 text-ink">{ESTIMATE_LINE}</p>
      </div>
    </div>
  );
}

function Weekly({ usage, now }: { usage: AgentUsage; now: Date }) {
  const bars = weekBars(chartWeeks(usage), now);
  if (bars.length === 0) return null;
  const costs = bars.map((b) => b.cost ?? 0);
  const max = Math.max(...costs, 0);
  const said = usage.trend_weeks ? trendVerdict(usage.trend_weeks, now) : null;
  const partialCost = usage.totals.runs_without_cost > 0;
  const reach = beforePeriodNote(usage);
  return (
    <section className="rounded-[var(--radius-card)] border border-border-default bg-card px-4 py-3.5" data-testid="usage-weekly">
      <h2 className="m-0 mb-3 flex flex-wrap items-baseline gap-x-2 text-body font-semibold text-ink">
        Is it going up?
        <span className="text-label font-normal text-muted">
          estimated cost per week, all agents, last {bars.length} weeks{partialCost ? ', runs that reported a cost' : ''}
        </span>
      </h2>
      <div className="flex h-[132px] items-end gap-2" role="img" aria-label={`Estimated cost per week: ${bars.map((b) => `${b.label} ${b.cost === null ? 'no cost' : costText(b.cost)}`).join(', ')}`}>
        {bars.map((b) => (
          <Bar key={b.weekStart} bar={b} max={max} />
        ))}
      </div>
      {said && (
        <p className="m-0 mt-3 text-body text-ink" data-testid="usage-verdict">
          <b className="font-semibold">{said.sentence.split('.')[0]}.</b>
          {said.sentence.slice(said.sentence.indexOf('.') + 1)}
        </p>
      )}
      {reach && (
        <p className="m-0 mt-1.5 text-label text-muted" data-testid="usage-reach">
          {reach}
        </p>
      )}
    </section>
  );
}

function Bar({ bar, max }: { bar: WeekBar; max: number }) {
  const height = bar.cost !== null && max > 0 ? Math.max(3, Math.round((bar.cost / max) * 84)) : 0;
  return (
    <div className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1" data-partial={bar.partial || undefined}>
      <span className="text-label font-semibold tabular-nums text-ink max-[700px]:hidden">{bar.cost === null ? '' : `$${Math.round(bar.cost)}`}</span>
      <span
        aria-hidden
        className="w-full max-w-[44px] rounded-t-[3px] bg-primary/70"
        style={{
          height,
          ...(bar.partial ? { backgroundImage: 'repeating-linear-gradient(135deg, transparent 0 4px, var(--bg-card, #fff) 4px 7px)' } : {}),
        }}
      />
      {/* One fixed two-line slot, so a week with no cost keeps its label on the same line as the others. */}
      <span className="flex h-[2.4em] flex-col items-center whitespace-nowrap text-label text-muted">
        {bar.label}
        {bar.cost === null && <span>no cost</span>}
      </span>
    </div>
  );
}

/** On a phone a row is the name (with `runs · tokens` and the budget chip under it) and the cost; the columns come back from 701px. */
const TABLE_COLS = 'grid items-start gap-x-2 px-3 min-[701px]:gap-x-3 grid-cols-[minmax(0,1fr)_72px] min-[701px]:grid-cols-[minmax(0,1.5fr)_56px_72px_84px_minmax(0,1.1fr)]';

function AgentTable({ ws, usage }: { ws: string; usage: AgentUsage }) {
  const { agents } = useAgents(ws);
  const jobs = new Map(agents.map((a) => [a.id, a.job]));
  const avatars = new Map(agents.map((a) => [a.id, a.avatar]));
  const mostId = usage.by_agent.find((r) => r.estimated_cost_usd !== null)?.agent.id ?? null;
  return (
    <section className="overflow-hidden rounded-[var(--radius-card)] border border-border-default bg-card" data-testid="usage-agents">
      <div className={cn(TABLE_COLS, 'py-2.5 text-label font-semibold text-muted')} role="presentation">
        <span>Agent</span>
        <span className="text-right max-[700px]:hidden">Runs</span>
        <span className="text-right max-[700px]:hidden">Tokens</span>
        <span className="text-right">Est. cost</span>
        <span className="max-[700px]:hidden">Budget this month</span>
      </div>
      {usage.by_agent.map((row, i) => (
        <AgentRow key={row.agent.id ?? `gone-${i}`} ws={ws} row={row} job={row.agent.id ? jobs.get(row.agent.id) ?? '' : ''} avatar={row.agent.id ? avatars.get(row.agent.id) ?? null : null} usedTheMost={row.agent.id !== null && row.agent.id === mostId} period={usage.period.key} />
      ))}
      <div className={cn(TABLE_COLS, 'border-t border-border-default bg-hover py-2.5 text-body font-semibold text-ink')}>
        <span>All {usage.by_agent.length} agents</span>
        <span className="text-right tabular-nums max-[700px]:hidden">{countText(usage.totals.runs)}</span>
        <span className="text-right tabular-nums max-[700px]:hidden">{tokensText(tokensTotal(usage.totals))}</span>
        <span className="text-right tabular-nums">{totalCostText(usage.totals)}</span>
        <span className="max-[700px]:hidden" />
      </div>
      <p className="m-0 border-t border-border-default px-3 py-2.5 text-label text-muted">
        You see the agents you can see, and these totals are of those. Open an agent to split its runs by model.
      </p>
    </section>
  );
}

function AgentRow({ ws, row, job, avatar, usedTheMost, period }: { ws: string; row: UsageAgentRow; job: string; avatar: AgentAvatarValue | null; usedTheMost: boolean; period: UsagePeriodKey }) {
  const [open, setOpen] = useState(false);
  const id = row.agent.id;
  const name = row.agent.name ?? 'A deleted agent';
  const sub = rowCostSub(row);
  const tokens = tokensTotal(row);
  return (
    <div className="border-t border-border-default" data-testid="usage-agent-row">
      <button
        type="button"
        aria-expanded={open}
        disabled={id === null}
        onClick={() => setOpen((o) => !o)}
        className={cn(TABLE_COLS, 'w-full py-2.5 text-left text-body text-ink enabled:hover:bg-hover')}
      >
        <span className="flex min-w-0 items-start gap-2">
          <ChevronRight aria-hidden className={cn('mt-1.5 h-3.5 w-3.5 shrink-0 text-muted transition-transform', open && 'rotate-90')} />
          <AgentMark name={name} avatar={avatar} size="sm" className="h-[26px] w-[26px] shrink-0 [&>svg]:h-3.5 [&>svg]:w-3.5 max-[700px]:hidden" />
          <span className="min-w-0 leading-[1.35]">
            <b className="block font-bold">{name}</b>
            {usedTheMost && <span className="mr-1 inline-block whitespace-nowrap rounded-[4px] bg-active px-1.5 text-label font-medium text-ink-secondary">Used the most</span>}
            {job && <small className="text-label text-muted">{job}</small>}
            <span className="mt-0.5 flex flex-wrap items-center gap-x-1.5 text-label text-muted min-[701px]:hidden" data-testid="usage-phone-line">
              {countText(row.runs)} {row.runs === 1 ? 'run' : 'runs'}
              {tokens !== null && ` · ${tokensText(tokens)} tokens`}
              {id && <BudgetChip ws={ws} agentId={id} />}
            </span>
          </span>
        </span>
        <span className="text-right tabular-nums max-[700px]:hidden">{countText(row.runs)}</span>
        <span className="text-right tabular-nums max-[700px]:hidden">{tokensText(tokens)}</span>
        <span className="text-right tabular-nums">
          {costText(row.estimated_cost_usd)}
          {sub && <small className="block text-label font-normal text-muted">{sub}</small>}
        </span>
        <span className="min-w-0 max-[700px]:hidden">{id ? <BudgetCell ws={ws} agentId={id} /> : null}</span>
      </button>
      {open && id && <OpenedAgent ws={ws} agentId={id} name={name} period={period} models={row.by_model} />}
    </div>
  );
}

/** What the agent's own page already says about its monthly budget, read-only here. One place sets it: the agent's page. */
function BudgetCell({ ws, agentId }: { ws: string; agentId: string }) {
  const budget = useAgentBudget(ws, agentId);
  const b = budget.data;
  if (budget.isPending || !b) return <span className="text-label text-muted">{budget.isPending ? '' : 'No budget'}</span>;
  return <BudgetCellView budget={b} />;
}

/** The metric that matters: the one that paused it, else the one over 80%, else runs (the cap people set), else tokens. */
export function budgetMetric(b: BudgetDto): { label: 'Runs' | 'Tokens'; view: MetricView } | null {
  // No limit on either metric is no budget, whatever state the API reports: a bare "Tokens 0 (no limit)" reads as a second number beside the tokens column.
  if (b.state === 'none' || (b.limits.runs === null && b.limits.tokens === null)) return null;
  const runs = { label: 'Runs' as const, view: runsView(b.runs) };
  const tokens = { label: 'Tokens' as const, view: tokensView(b.tokens) };
  if (b.state === 'paused') return b.paused_reason === 'tokens' ? tokens : runs;
  if (b.tokens.state === 'warning') return tokens;
  if (b.runs.state === 'warning') return runs;
  return b.limits.runs !== null ? runs : tokens;
}

/** A chip like Over 80%: a border that can be seen and a readable colour (the faint one read as plain text on a phone). */
const PAUSED_CHIP = 'whitespace-nowrap rounded-[4px] border border-border-strong px-1.5 font-medium text-ink-secondary';

/** The state chip alone (phone, closed row): Over 80% or Paused, nothing for a budget in good standing or none. */
export function BudgetChip({ ws, agentId }: { ws: string; agentId: string }) {
  const budget = useAgentBudget(ws, agentId);
  const state = budget.data?.state;
  if (state === 'warning') return <span className="whitespace-nowrap rounded-[4px] border border-warning px-1.5 font-medium text-warning-text">Over 80%</span>;
  if (state === 'paused') return <span className={PAUSED_CHIP}>Paused</span>;
  return null;
}

/** "Paused: used its 30 runs · resumes 1 Jan": the date is known (the opened row says it), so the closed row says it too. */
export function pausedWords(label: 'Runs' | 'Tokens', b: BudgetDto): string {
  const what = label === 'Runs' ? `${countText(b.limits.runs ?? 0)} runs` : 'tokens';
  return `Paused: used its ${what}${b.resumes_at ? ` · resumes ${shortDate(b.resumes_at, { timeZone: 'UTC' })}` : ''}`;
}

/** The figures as the Tokens column writes them ("2.41M of 3M"), so a budget does not wrap a line wider than the column. */
export function budgetFigure(label: 'Runs' | 'Tokens', b: BudgetDto, fallback: string): string {
  if (label !== 'Tokens' || b.tokens.used === null || b.tokens.limit === null) return fallback;
  const lead = b.tokens.measurement === 'partial' ? 'at least ' : '';
  return `${lead}${compactCount(b.tokens.used)} of ${compactCount(b.tokens.limit)}`;
}

export function BudgetCellView({ budget, chip = true }: { budget: BudgetDto; chip?: boolean }) {
  const metric = budgetMetric(budget);
  if (!metric) return <span className="text-label text-muted">No budget</span>;
  const { label, view } = metric;
  const paused = budget.state === 'paused';
  return (
    <span className="block text-label" data-testid="usage-budget" data-state={budget.state}>
      <span className={cn(view.state === 'warning' ? 'text-warning-text' : 'text-muted')}>
        {paused ? pausedWords(label, budget) : `${label} ${budgetFigure(label, budget, view.text)}`}
      </span>
      {chip && budget.state === 'warning' && <span className="ml-1.5 whitespace-nowrap rounded-[4px] border border-warning px-1.5 font-medium text-warning-text">Over 80%</span>}
      {chip && paused && <span className={cn('ml-1.5', PAUSED_CHIP)}>Paused</span>}
      {view.barPercent !== null && (
        <span aria-hidden className="mt-1 block h-1.5 overflow-hidden rounded-full bg-hover">
          <span className={cn('block h-full rounded-full', paused ? 'bg-border-strong' : view.state === 'warning' ? 'bg-warning' : 'bg-primary')} style={{ width: `${view.barPercent}%` }} />
        </span>
      )}
    </span>
  );
}

/**
 * An opened agent: its runs split by model (from the row's own `by_model`; "Model not reported" last), on a phone its budget with the
 * same text and bar as the desktop column (no chip again: the closed row has it), and the way to its own page, where its budget is set.
 */
function OpenedAgent({ ws, agentId, name, period, models }: { ws: string; agentId: string; name: string; period: UsagePeriodKey; models: UsageModelRow[] | undefined }) {
  // An API that predates ticket #1522 sends no per-agent models: then they are read for this agent alone, as before.
  const usage = useAgentUsage(ws, period, agentId, models === undefined);
  const budget = useAgentBudget(ws, agentId);
  const list = models ?? usage.data?.by_model;
  return (
    <div className="border-t border-border-default bg-hover" data-testid="usage-agent-open">
      {list === undefined && usage.isPending ? (
        <p role="status" className="m-0 px-3 py-2.5 text-label text-muted">
          Loading…
        </p>
      ) : list === undefined ? (
        <p role="alert" className="m-0 px-3 py-2.5 text-label text-error">
          Could not load {name}’s models.
        </p>
      ) : (
        modelsNullLast(list).map((m) => (
          <div key={m.model ?? 'unreported'} className={cn(TABLE_COLS, 'py-2.5 text-body text-ink')} data-testid="usage-model-row">
            <span className="pl-[22px] min-[701px]:pl-[52px]">
              {modelName(m.model)}
              <span className="ml-2 text-label text-muted min-[701px]:hidden">
                {countText(m.runs)} {m.runs === 1 ? 'run' : 'runs'}
                {tokensTotal(m) !== null && ` · ${tokensText(tokensTotal(m))}`}
              </span>
            </span>
            <span className="text-right tabular-nums max-[700px]:hidden">{countText(m.runs)}</span>
            <span className="text-right tabular-nums max-[700px]:hidden">{tokensText(tokensTotal(m))}</span>
            <span className="text-right tabular-nums">{costText(m.estimated_cost_usd)}</span>
            <span className="max-[700px]:hidden" />
          </div>
        ))
      )}
      {budget.data && budget.data.state !== 'none' && (
        <div className="border-t border-border-default px-3 py-2.5 pl-[22px] min-[701px]:hidden" data-testid="usage-phone-budget">
          <div className="mb-1 text-label font-semibold text-ink">Budget this month</div>
          <BudgetCellView budget={budget.data} chip={false} />
        </div>
      )}
      <p className="m-0 border-t border-border-default px-3 py-2.5 pl-[22px] text-label text-ink-secondary min-[701px]:pl-[52px]">
        {budget.data?.state === 'paused' ? `It is paused until ${shortDate(budget.data.resumes_at ?? '', { timeZone: 'UTC' })}. ` : ''}
        Its budget is set on its own page.{' '}
        <Link href={`/w/${ws}/agents/${agentId}#budget`} className="font-semibold text-primary-text hover:underline">
          Open {name}’s budget →
        </Link>
      </p>
    </div>
  );
}

function ModelTable({ usage }: { usage: AgentUsage }) {
  const top = usage.by_model.find((m) => m.estimated_cost_usd !== null);
  const share = top ? costShare(top, usage.totals) : null;
  return (
    <section className="overflow-hidden rounded-[var(--radius-card)] border border-border-default bg-card" data-testid="usage-models">
      <div className={cn(MODEL_COLS, 'py-2.5 text-label font-semibold text-muted')} role="presentation">
        <span>Model</span>
        <span className="text-right">Runs</span>
        <span className="text-right">Tokens</span>
        <span className="text-right">Est. cost</span>
        <span className="max-[700px]:hidden">Used by</span>
      </div>
      {modelsNullLast(usage.by_model).map((m) => (
        <ModelRow key={m.model ?? 'unreported'} row={m} usedBy={usedByText(usedBy(usage, m.model))} />
      ))}
      <div className={cn(MODEL_COLS, 'border-t border-border-default bg-hover py-2.5 text-body font-semibold text-ink')}>
        <span>All models</span>
        <span className="text-right tabular-nums">{countText(usage.totals.runs)}</span>
        <span className="text-right tabular-nums">{tokensText(tokensTotal(usage.totals))}</span>
        <span className="text-right tabular-nums">{totalCostText(usage.totals)}</span>
        <span className="max-[700px]:hidden" />
      </div>
      <p className="m-0 border-t border-border-default px-3 py-2.5 text-label text-muted">
        {top && share !== null && usage.by_model.length > 1 ? `${modelName(top.model)} has the largest share of the estimate: ${share}% of it. ` : ''}
        Each name is the model the run reported, as it reported it; one not in our list is shown exactly as sent.
      </p>
    </section>
  );
}

const MODEL_COLS = 'grid items-start gap-x-3 px-3 grid-cols-[minmax(0,1fr)_56px_72px_84px] min-[701px]:grid-cols-[minmax(0,1.3fr)_56px_72px_84px_minmax(0,1.4fr)]';

function ModelRow({ row, usedBy }: { row: UsageModelRow; usedBy: string }) {
  const name = modelName(row.model);
  const sub = rowCostSub(row);
  return (
    <div className={cn(MODEL_COLS, 'border-t border-border-default py-2.5 text-body text-ink')} data-testid="usage-model-row">
      <span className="min-w-0 break-words font-semibold" title={row.model ?? undefined}>
        {name}
      </span>
      <span className="text-right tabular-nums">{countText(row.runs)}</span>
      <span className="text-right tabular-nums">{tokensText(tokensTotal(row))}</span>
      <span className="text-right tabular-nums">
        {costText(row.estimated_cost_usd)}
        {sub && <small className="block text-label font-normal text-muted">{sub}</small>}
      </span>
      <span className="min-w-0 text-label text-ink-secondary max-[700px]:hidden" data-testid="usage-used-by">
        {usedBy}
      </span>
    </div>
  );
}

/**
 * The budget card's last line (Dara's mock 6): this agent's estimate this month, that StoryOS does not charge it, and a way to the
 * Usage tab. Nothing at all when the agent has no cost to speak of (no run yet, or none reported one): no zero, no empty sentence.
 */
export function BudgetUsageLine({ ws, agentId }: { ws: string; agentId: string }) {
  const usage = useAgentUsage(ws, 'this_month', agentId);
  const line = usage.data ? budgetCardUsageLine(usage.data) : null;
  if (!line) return null;
  return (
    <p className="m-0 border-t border-border-default px-3.5 py-2.5 text-label text-muted" data-testid="budget-usage-line">
      {line}{' '}
      <Link href={`/w/${ws}/agents?tab=usage`} className="font-semibold text-primary-text hover:underline">
        See usage for all agents →
      </Link>
    </p>
  );
}
