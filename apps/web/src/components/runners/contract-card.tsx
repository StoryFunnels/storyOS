'use client';

import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { groupChanges } from '@/lib/runners/contract';
import { useContract } from '@/lib/runners/contract-queries';

/**
 * Ticket #1519 - the agent page's "Contract" card: one line saying which version is in force and what waits, and the way in to the
 * contract page. Drawn only when the API answered (a viewer it 404s or 403s gets no card, like Personality).
 */
export function ContractCard({ ws, agentId, agentName }: { ws: string; agentId: string; agentName: string }) {
  const contract = useContract(ws, agentId);
  const c = contract.data;
  if (!c) return null;
  const { waits, force } = groupChanges(c.changes);
  let line: string;
  if (!c.current) line = `Unsigned: ${agentName} runs on its settings as they are.`;
  else if (waits.length === 0 && force.length === 0) line = `Version ${c.current.version} is in force, and the settings match it.`;
  else {
    const parts = [`Version ${c.current.version} is in force.`];
    if (waits.length > 0) parts.push(`${waits.length} ${waits.length === 1 ? 'change waits' : 'changes wait'} for a signature.`);
    if (force.length > 0) parts.push(`${force.length} that give less ${force.length === 1 ? 'is' : 'are'} already in force.`);
    line = parts.join(' ');
  }
  return (
    <section className="rounded-[var(--radius-card)] border border-border-default bg-card" data-testid="contract-card" aria-labelledby="contract-h">
      <header className="flex items-center gap-3 border-b border-border-default px-3.5 py-2.5">
        <h2 id="contract-h" className="m-0 flex-1 text-body font-bold text-ink">
          Contract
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
