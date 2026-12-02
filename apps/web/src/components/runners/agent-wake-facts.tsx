import type { ReactNode } from 'react';
import Link from 'next/link';
import { isEmptyWorksIn, spaceNote, unresolvedLine, withheldLine, worksInFact } from '@/lib/runners/wake-facts';
import type { AgentScopeDto } from '@/lib/runners/wake-facts';
import { NO_SOURCES_LINE, WAKE_SOURCES_FAILED, wakeSourceChips, wakeSourcesView, withheldSourcesLine } from '@/lib/runners/wake-sources';
import type { FactsState, WakeSourcesState } from '@/lib/runners/use-agent-facts';

/**
 * Ticket #1289 — the two rows the agent page's facts box was missing: what wakes the agent and where it works. Each is the VALUE of
 * a row in the shared facts box (the page draws the label), read-only: the words come from `lib/runners/wake-sources.ts` and `wake-facts.ts`.
 *
 * Gold is not used: nothing here is an agent acting. A trigger that is Off carries the muted "Off" mark, never colour alone.
 */
const MARK = 'ml-1.5 rounded-[4px] border border-border-default px-1.5 text-label text-muted';

function Pending({ failed }: { failed: boolean }) {
  return <span className="text-muted">{failed ? 'Could not read this just now.' : 'Loading…'}</span>;
}

/**
 * The VALUE of the "Wakes when" row: every source from the wake-sources call, in words, each with its On/Off state. The page does not
 * draw the row at all when the state is `hidden` (a viewer who may not read it): this returns null for it too, never an empty list.
 */
export function WakeSourcesValue({ state, ws, onRetry }: { state: WakeSourcesState; ws: string; onRetry: () => void }) {
  if (state.status === 'hidden') return null;
  if (state.status === 'loading') return <Pending failed={false} />;
  if (state.status === 'failed') {
    return (
      <div data-testid="agent-wakes-when-failed" className="text-muted">
        {WAKE_SOURCES_FAILED}.{' '}
        <button type="button" className="font-medium text-primary-text underline" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  const view = wakeSourcesView(state.value);
  const withheld = withheldSourcesLine(view.withheld);
  return (
    <div data-testid="agent-wakes-when">
      {view.lines.length === 0 ? (
        <div className="text-muted" data-testid="wake-none">
          {NO_SOURCES_LINE}
        </div>
      ) : (
        view.lines.map((l) => (
          <div key={l.key} data-testid="wake-line" data-state={l.state} className={l.state === 'off' ? 'text-muted' : 'text-ink'}>
            {l.databaseId ? (
              <Link className="text-inherit no-underline hover:underline" href={`/w/${ws}/d/${l.databaseId}`}>
                {l.text}
              </Link>
            ) : (
              l.text
            )}
            {wakeSourceChips(l).map((c) => (
              <span key={c} className={MARK}>
                {c}
              </span>
            ))}
          </div>
        ))
      )}
      {withheld && (
        <div className="text-label text-muted" data-testid="wake-withheld">
          {withheld}
        </div>
      )}
      {view.builtIns.length > 0 && (
        <div className="mt-1 text-label text-muted" data-testid="wake-built-ins">
          Also: {view.builtIns.map((b) => b.title).join(' · ')}
          <details className="mt-0.5">
            <summary className="cursor-pointer font-medium text-primary-text">What these mean</summary>
            <ul className="m-0 mt-0.5 list-disc pl-4">
              {view.builtIns.map((b) => (
                <li key={b.reason}>
                  <b>{b.title}.</b> {b.description}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}
    </div>
  );
}

/** `databases` is the workspace's database list (undefined while loading): the scope alone cannot say which are system databases. */
export function WorksInValue({ state, ws, databases }: { state: FactsState<AgentScopeDto>; ws: string; databases: ReadonlyArray<{ id: string; isSystem?: boolean }> | undefined }) {
  if (state.status !== 'ready') return <Pending failed={state.status === 'failed'} />;
  if (!databases) return <Pending failed={false} />;
  const f = worksInFact(state.value, databases);
  if (isEmptyWorksIn(f)) return <span className="text-muted">No database chosen.</span>;
  const unresolved = unresolvedLine(f.unresolved);
  const withheld = withheldLine(f.withheld);
  const named: ReactNode[] = [
    ...f.spaces.map((s) => (
      <span key={`s-${s.id}`}>
        <b>{s.name}</b> · whole space
      </span>
    )),
    ...f.databases.map((d) => (
      <Link key={`d-${d.id}`} className="text-inherit no-underline hover:underline" href={`/w/${ws}/d/${d.id}`}>
        {d.name}
      </Link>
    )),
  ];
  return (
    <div data-testid="agent-works-in">
      {named.length > 0 && (
        <div>
          {named.map((n, i) => (
            <span key={i}>
              {i > 0 && ' · '}
              {n}
            </span>
          ))}
        </div>
      )}
      {f.spaces.map((s) => (
        <div key={`n-${s.id}`} className="text-label text-muted">
          {spaceNote(s)}
        </div>
      ))}
      {unresolved && <div className="text-label text-muted">{unresolved}</div>}
      {withheld && <div className="text-label text-muted">{withheld}</div>}
    </div>
  );
}
