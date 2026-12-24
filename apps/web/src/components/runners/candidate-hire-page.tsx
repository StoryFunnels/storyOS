'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { toast } from 'sonner';
import { entityGateView } from '@/components/quill/entity-gate';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Dial } from '@/components/ui/dial';
import { Input } from '@/components/ui/input';
import { apiErrorMessage } from '@/lib/api';
import { canHireAgents } from '@/lib/runners/access';
import { addsSummary, chosenDatabaseIds, personLines, whereItWorksEmpty } from '@/lib/runners/candidates';
import { useCandidates, useHireCandidate, usePrepareHire } from '@/lib/runners/candidates-queries';
import { DIALS, dialWord } from '@/lib/runners/personality';
import { useWorkspace } from '@/lib/queries';
import { CandidateMark, candidateColour } from './pick-page';

function Section({ title, children, testid }: { title: string; children: React.ReactNode; testid?: string }) {
  return (
    <section className="flex flex-col gap-1.5" data-testid={testid}>
      <h2 className="m-0 text-label font-bold uppercase tracking-[0.04em] text-muted">{title}</h2>
      {children}
    </section>
  );
}

function Lines({ items }: { items: readonly string[] }) {
  return (
    <ul className="m-0 flex list-disc flex-col gap-1 pl-5 text-body leading-normal text-ink">
      {items.map((x) => (
        <li key={x}>{x}</li>
      ))}
    </ul>
  );
}

/**
 * Ticket #1519, the design's Adjust for a PICKED agent: who it is (read from the candidate, never retyped here), what it asks first and
 * will not do, the databases it works in (the person ticks them: nothing is guessed), the pack hiring would install, then Hire. The dry
 * run (`prepare`) says what would stop the hire before the button is pressed; Hire calls `candidates/{key}/hire`.
 */
export function CandidateHirePage({ ws, candidateKey }: { ws: string; candidateKey: string }) {
  const router = useRouter();
  const role = useWorkspace(ws).data?.role;
  const allowed = role !== undefined && canHireAgents(role);
  const list = useCandidates(ws, allowed);
  const c = list.data?.candidates.find((x) => x.key === candidateKey) ?? null;
  const [name, setName] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<string>>(new Set());
  const [confirmPack, setConfirmPack] = useState(false);
  const hire = useHireCandidate(ws, candidateKey);
  const shownName = name ?? c?.name ?? '';
  const body = { databases: c ? chosenDatabaseIds(c, ticked) : [], ...(name && name.trim() ? { name: name.trim() } : {}), ...(confirmPack ? { confirm_pack_install: true } : {}) };
  const prep = usePrepareHire(ws, candidateKey, body, allowed && c !== null);
  const back = (
    <Link href={`/w/${ws}/agents/hire`} className="w-fit text-label font-semibold text-primary-text hover:underline" data-testid="hire-back">
      ← All agents
    </Link>
  );
  if (role === undefined || (allowed && list.isPending)) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!allowed) {
    return (
      <div className="mx-auto flex max-w-[780px] flex-col gap-3 p-4 sm:px-7 sm:py-8">
        {back}
        <p className="m-0 text-body text-muted" data-testid="hire-unavailable">Hiring an agent is for members. Ask an admin to hire one for you.</p>
      </div>
    );
  }
  if (list.isError) return entityGateView({ kind: 'failed', error: list.error }, () => void list.refetch());
  if (!c) return entityGateView({ kind: 'gone' });
  const colour = candidateColour(c);
  const p = prep.data;
  const needsPack = c.status === 'needs_pack' && c.pack !== null;
  const apiBlocking = personLines(p?.blocking ?? [], { packSection: needsPack });
  const empty = c.needs.length === 0 ? whereItWorksEmpty({ needsPack, blocking: apiBlocking }) : null;
  const blocking = empty ? empty.blocking : apiBlocking;
  const warnings = personLines(p?.warnings ?? [], { packSection: needsPack });
  const canHire = Boolean(p?.can_hire) && !hire.isPending;
  const adds = c.pack ? addsSummary(c.pack.adds) : null;
  async function doHire() {
    try {
      const r = await hire.mutateAsync(body);
      for (const w of personLines(r.warnings, { packSection: needsPack })) toast(w);
      toast.success(`${r.agent.name} is hired.`);
      router.push(`/w/${ws}/agents/${r.agent.id}`);
    } catch (e) {
      toast.error(apiErrorMessage(e, 'Hiring did not go through. Nothing was created.'));
    }
  }
  return (
    <div className="mx-auto flex max-w-[780px] flex-col gap-[18px] p-4 pb-28 sm:px-7 sm:py-8" data-testid="candidate-hire-page" data-key={c.key}>
      {back}
      <div className="flex items-start gap-3.5">
        <span className="rounded-[22%] p-0.5" style={{ background: `linear-gradient(150deg, color-mix(in srgb, var(--${colour}) 72%, #000), var(--${colour}))` }}>
          <CandidateMark c={c} />
        </span>
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">Hire {shownName || c.name}</h1>
          <p className="mt-0.5 text-body leading-normal text-muted">{c.role}. {c.summary}</p>
        </div>
      </div>
      <Section title="Name">
        <Input aria-label="Name" value={shownName} maxLength={60} onChange={(e) => setName(e.target.value)} data-testid="candidate-name" />
      </Section>
      {c.sample_work && (
        <Section title={c.sample_work.label}>
          <p className="m-0 rounded-[var(--radius-control)] bg-hover px-3 py-2.5 text-body leading-normal text-ink">{c.sample_work.text}</p>
        </Section>
      )}
      {c.personality && (
        <Section title="How it comes across">
          <div className="flex flex-col gap-0.5">
            {DIALS.map((d) => (
              <Dial key={d.key} low={d.low} high={d.high} label={d.label} value={c.personality?.traits[d.key]} valueText={dialWord(d, c.personality?.traits[d.key])} disabled onChange={() => undefined} />
            ))}
          </div>
          <p className="m-0 text-label text-muted">You can change this on its page after you hire it.</p>
        </Section>
      )}
      {c.asks_first.length > 0 && (
        <Section title="Asks you first" testid="candidate-asks">
          <Lines items={c.asks_first} />
        </Section>
      )}
      {c.capabilities.length > 0 && (
        <Section title="What it does">
          <Lines items={c.capabilities} />
        </Section>
      )}
      {c.limits.length > 0 && (
        <Section title="What it will not do">
          <Lines items={c.limits} />
        </Section>
      )}
      {c.writes_held.length > 0 && (
        <p className="m-0 text-label text-muted">Changes to records ({c.writes_held.join(' and ')}) wait for your approval.</p>
      )}
      <Section title="Where it works" testid="candidate-needs">
        {empty && <EmptyState variant="list" data-testid="needs-empty" title={empty.title} />}
        {c.needs.map((n) => (
          <fieldset key={n.id} className="m-0 flex flex-col gap-1 border-0 p-0">
            <legend className="mb-1 p-0 text-body font-semibold text-ink">{n.say}</legend>
            {n.databases.length === 0 ? (
              <EmptyState variant="list" data-testid="need-none" title={needsPack ? 'The pack below adds one.' : 'No database here fits yet.'} />
            ) : (
              n.databases.map((d) => (
                <label key={d.id} className="flex items-center gap-2 text-body text-ink">
                  <input
                    type="checkbox"
                    checked={ticked.has(d.id)}
                    onChange={(e) => setTicked((s) => (e.target.checked ? new Set([...s, d.id]) : new Set([...s].filter((x) => x !== d.id))))}
                  />
                  {d.name}
                </label>
              ))
            )}
          </fieldset>
        ))}
      </Section>
      {needsPack && c.pack && (
        <Section title="Comes with a pack" testid="candidate-pack">
          <label className="flex items-start gap-2 text-body text-ink">
            <input type="checkbox" className="mt-1" checked={confirmPack} onChange={(e) => setConfirmPack(e.target.checked)} />
            <span>
              Install the {c.pack.name} pack{adds ? `. It adds ${adds}.` : '.'} Nothing is installed unless you tick this.
            </span>
          </label>
        </Section>
      )}
      {blocking.length > 0 && (
        <div data-testid="candidate-blocking">
          <Lines items={blocking} />
        </div>
      )}
      {warnings.length > 0 && <p className="m-0 text-label text-muted">{warnings.join(' ')}</p>}
      <div className="flex justify-end gap-2 border-t border-border-default pt-3">
        <Button type="button" variant="secondary" size="sm" onClick={() => router.push(`/w/${ws}/agents/hire`)}>
          Back
        </Button>
        <Button type="button" size="sm" disabled={!canHire} onClick={() => void doHire()} data-testid="candidate-hire">
          {hire.isPending ? 'Hiring…' : `Hire ${shownName || c.name}`}
        </Button>
      </div>
    </div>
  );
}
