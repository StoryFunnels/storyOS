import type { AgentContractSnapshot } from '@storyos/schemas';
import { ASK_FIRST_WORDS, entryWord, plainText } from '@/lib/runners/contract';
import type { NameOf } from '@/lib/runners/contract';
import { DIALS, dialWord } from '@/lib/runners/personality';

/**
 * Ticket #1519 - one signed (or live) snapshot as a readable page: role, where it works, budget, what it asks first, personality. The
 * words are the agent page's own ("Works in", "Asks you first"); nothing here is a form. Used for "Read version N in full" and for a past
 * version. A limit that is not set reads "No limit", never 0.
 */
const LEVEL: Record<string, string> = { read: 'Read only', write: 'Read and write', admin: 'Admin' };

export function ContractSnapshot({ snapshot, name, nameOf }: { snapshot: AgentContractSnapshot; name: string; nameOf?: NameOf }) {
  const s = snapshot;
  const goal = plainText(s.role.goal);
  const instructions = plainText(s.role.instructions);
  const dials = DIALS.filter((d) => s.personality.traits[d.key] !== undefined);
  const bound = s.access.databases.length + s.access.spaces.length > 0;
  return (
    <dl className="m-0 flex flex-col gap-4 text-body" data-testid="contract-snapshot">
      <Item title={`What ${name} is for`}>
        {goal === '' && instructions === '' ? <Muted>Left empty.</Muted> : null}
        {goal !== '' && <p className="m-0 whitespace-pre-wrap text-ink">{goal}</p>}
        {instructions !== '' && <p className="m-0 mt-1 whitespace-pre-wrap text-ink">{instructions}</p>}
      </Item>
      <Item title="What it may do on its own">
        <p className="m-0 text-ink">{LEVEL[s.access.level] ?? s.access.level}</p>
        <p className="m-0 mt-0.5 text-muted">
          {bound ? `Works in ${[...s.access.databases.map((x) => entryWord('databases', x, nameOf)), ...s.access.spaces.map((x) => entryWord('spaces', x, nameOf))].join(', ')}.` : 'Not tied to any database or space: it reaches whatever the person who manages it can open.'}
        </p>
      </Item>
      <Item title="What it asks you first">
        {s.approvals.ask_first.length === 0 ? <Muted>None.</Muted> : <ul className="m-0 list-disc pl-5 text-ink">{s.approvals.ask_first.map((k) => <li key={k}>{ASK_FIRST_WORDS[k] ?? k}</li>)}</ul>}
      </Item>
      <Item title="Budget">
        <p className="m-0 text-ink">
          {s.budget.monthly_run_cap === null ? 'No monthly run limit' : `${s.budget.monthly_run_cap.toLocaleString('en-US')} runs a month`}
          {' · '}
          {s.budget.monthly_token_budget === null ? 'no monthly token limit' : `${s.budget.monthly_token_budget.toLocaleString('en-US')} tokens a month`}
        </p>
      </Item>
      <Item title="Personality">
        {dials.length > 0 && <p className="m-0 text-ink">{dials.map((d) => `${d.label}: ${dialWord(d, s.personality.traits[d.key])}`).join(' · ')}</p>}
        {s.personality.voice !== '' && <p className="m-0 mt-1 whitespace-pre-wrap text-ink">{s.personality.voice}</p>}
        {s.personality.always.length > 0 && <Lines title="Always" lines={s.personality.always} />}
        {s.personality.never.length > 0 && <Lines title="Never" lines={s.personality.never} />}
        {dials.length === 0 && s.personality.voice === '' && s.personality.always.length === 0 && s.personality.never.length === 0 && <Muted>Left empty.</Muted>}
      </Item>
    </dl>
  );
}

function Item({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="m-0 mb-1 text-meta font-bold uppercase tracking-[0.08em] text-muted">{title}</dt>
      <dd className="m-0">{children}</dd>
    </div>
  );
}

function Muted({ children }: { children: React.ReactNode }) {
  return <p className="m-0 text-muted">{children}</p>;
}

function Lines({ title, lines }: { title: string; lines: readonly string[] }) {
  return (
    <div className="mt-1">
      <span className="text-label font-semibold text-muted">{title}</span>
      <ul className="m-0 list-disc pl-5 text-ink">{lines.map((l, i) => <li key={i}>{l}</li>)}</ul>
    </div>
  );
}
