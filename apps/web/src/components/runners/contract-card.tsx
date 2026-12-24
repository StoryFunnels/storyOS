'use client';

import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { groupChanges } from '@/lib/runners/contract';
import { useContract } from '@/lib/runners/contract-queries';
import { useTargetNames } from '@/lib/runners/use-target-names';

/**
 * Ticket #1519 - the agent page's "Contract" card: one line saying which version is in force and what waits, and the way in to the
 * contract page. Drawn only when the API answered (a viewer it 404s or 403s gets no card, like Personality).
 */
export function ContractCard({ ws, agentId, agentName, managerName = null }: { ws: string; agentId: string; agentName: string; managerName?: string | null }) {
  const contract = useContract(ws, agentId);
  const nameOf = useTargetNames(ws);
  const c = contract.data;
  if (!c) return null;
  const { waits, force } = groupChanges(c.changes, nameOf);
  let line: string;
  if (!c.current) line = `Unsigned: ${agentName} runs on its settings as they are.`;
  else if (waits.length === 0 && force.length === 0) line = `Version ${c.current.version} is in force, and the settings match it.`;
  else {
    const parts = [`Version ${c.current.version} is in force.`];
    if (waits.length > 0) parts.push(`${waits.length} ${waits.length === 1 ? 'change waits' : 'changes wait'} for ${c.can_sign || !managerName ? 'a signature' : `a signature from ${managerName}`}.`);
    if (force.length > 0) parts.push(`${force.length} that give less ${force.length === 1 ? 'is' : 'are'} already in force.`);
    line = parts.join(' ');
  }
  return (
    <section className={`rounded-[var(--radius-card)] border border-border-default bg-card ${waits.length > 0 ? 'border-l-4 border-l-accent' : ''}`} data-testid="contract-card" aria-labelledby="contract-h">
      <header className="flex items-center gap-3 border-b border-border-default px-3.5 py-2.5">
        <h2 id="contract-h" className="m-0 flex flex-1 items-center gap-2 text-body font-bold text-ink">
          {/* Gold only where something waits for a yes: a change that gives more is not in force until someone signs. */}
          {waits.length > 0 && <span className="h-2 w-2 shrink-0 rounded-full bg-accent" aria-hidden="true" data-testid="contract-waiting-dot" />}
          Contract
          {waits.length > 0 && <span className="text-label font-semibold text-accent-text">· {waits.length} waiting</span>}
        </h2>
        <Link href={`/w/${ws}/agents/${agentId}/contract`} className={buttonVariants({ variant: 'secondary' })} data-testid="contract-open">
          Open
        </Link>
      </header>
      <p className="m-0 px-3.5 py-3 text-body text-muted" data-testid="contract-card-line">
        {line}
      </p>
    </section>
  );
}
