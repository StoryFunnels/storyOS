'use client';

import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { entityGateView } from '@/components/quill/entity-gate';
import { useMembers } from '@/components/table-view/use-table-data';
import { Button, buttonVariants } from '@/components/ui/button';
import { useDateFormat } from '@/lib/preferences';
import { canChangeRunsOn } from '@/lib/runners/runs-on';
import { contractSubtitle, groupChanges, newSince, nextVersion, SIGN_FAILURE_WORDS, signBlocker } from '@/lib/runners/contract';
import type { ChangeRow, ChangePart } from '@/lib/runners/contract';
import { SignRefused, useContract, useSignContract } from '@/lib/runners/contract-queries';
import { usePersonality } from '@/lib/runners/personality-queries';
import { useTargetNames } from '@/lib/runners/use-target-names';
import { useAgents, useMyUserId } from '@/lib/runners/queries';
import { cn } from '@/lib/utils';
import { AgentMark } from './agent-mark';
import { ContractSnapshot } from './contract-snapshot';

/**
 * Ticket #1519 - an agent's contract page and the Sign screen (design: Dara, accepted by Otto 24 Dec). It reads ticket #1517's
 * `GET /contract`: what was signed, what the settings say now, and every difference, each saying whether it takes effect at once
 * (it gives the agent LESS) or waits for a signature (it gives MORE, or changes its wording).
 *
 * - Changes are grouped by effect, in plain words: "Waits for a signature" and "Already in force". A mixed change is a row in each.
 * - Sign is never hidden. A person who cannot sign, or has nothing to sign, sees it disabled with the reason beside it.
 * - A change made while someone was reading is NOT a modal or an error toast: the contract is read again, an inline note says nothing
 *   was signed, the new rows are tagged, and Sign stays enabled with the new `review_hash`.
 * - No Discard draft: the API has no such route (a half-finished restore would leave a mix of settings). "Change these settings" opens the
 *   agent's own page, and every row shows the signed value, so going back is clear.
 * Gold only on the waiting card and the "Waits for a signature" pills: they really are waiting for a yes.
 */
export function ContractPage({ ws, agentId }: { ws: string; agentId: string }) {
  const qc = useQueryClient();
  const me = useMyUserId();
  const { agents, loading, error } = useAgents(ws);
  const agent = agents.find((a) => a.id === agentId);
  const contract = useContract(ws, agent?.id);
  const personality = usePersonality(ws, agent?.id);
  const members = useMembers(ws, true);
  const nameOf = useTargetNames(ws);
  const sign = useSignContract(ws, agentId);
  const { dateTime } = useDateFormat();
  const [fresh, setFresh] = useState<Set<string>>(new Set());
  const [note, setNote] = useState<'changed' | 'nothing' | null>(null);
  const [signedVersion, setSignedVersion] = useState<number | null>(null);

  if (loading || (agent && contract.isPending)) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (error) return entityGateView({ kind: 'failed', error: null }, () => void qc.invalidateQueries());
  if (!agent || contract.data === null) return entityGateView({ kind: 'gone' });
  if (contract.isError || !contract.data) return entityGateView({ kind: 'failed', error: contract.error }, () => void contract.refetch());

  const c = contract.data;
  const isManager = canChangeRunsOn(agent.ownerId, me);
  const managerName = isManager ? 'you' : (members.data?.find((x) => x.user.id === agent.ownerId)?.user.name ?? null);
  const { waits, force } = groupChanges(c.changes, nameOf);
  const blocker = signBlocker(c, agent.name, managerName === 'you' ? null : managerName);
  const version = nextVersion(c);

  function onSign() {
    if (!contract.data) return;
    // What the person is looking at right now: after a refused signature, whatever is not in this set is what moved.
    const onScreen = groupChanges(contract.data.changes, nameOf);
    const shown = new Set([...onScreen.waits, ...onScreen.force].map((r) => r.fingerprint));
    sign.mutate(contract.data.review_hash, {
      onSuccess: (read) => {
        setNote(null);
        setFresh(new Set());
        setSignedVersion(read.current?.version ?? null);
      },
      onError: async (e) => {
        const failure = e instanceof SignRefused ? e.failure : 'other';
        if (failure === 'draft_changed' || failure === 'nothing_to_sign') {
          const again = await contract.refetch();
          if (failure === 'draft_changed' && again.data) {
            const g = groupChanges(again.data.changes, nameOf);
            setFresh(newSince([...g.waits, ...g.force], shown));
            setNote('changed');
          } else {
            setFresh(new Set());
            setNote('nothing');
          }
          return;
        }
        toast.error(SIGN_FAILURE_WORDS[failure]);
      },
    });
  }

  const signedBy = c.current?.signed_by.name ?? null;
  const subtitle = contractSubtitle(c, signedBy, c.current ? dateTime(c.current.signed_at) : null);
  const waitingCount = waits.length;

  return (
    <div className="mx-auto flex max-w-[900px] flex-col gap-[18px] p-4 sm:p-8" data-testid="contract-page">
      <Link href={`/w/${ws}/agents/${agent.id}`} className="-mb-1 w-fit text-label font-semibold text-primary-text hover:underline" data-testid="contract-back">
        ← {agent.name}
      </Link>
      <div className="flex items-start gap-3">
        <AgentMark name={agent.name} avatar={personality.data?.avatar} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">{agent.name}’s contract</h1>
          <p className="mt-0.5 text-body leading-normal text-muted" data-testid="contract-subtitle">
            {subtitle}
          </p>
        </div>
        <Link href={`/w/${ws}/agents/${agent.id}/contract/versions`} className={buttonVariants({ variant: 'secondary' })} data-testid="contract-all-versions">
          All versions
        </Link>
      </div>

      {signedVersion !== null && (
        <Banner tone="success" title={`Version ${signedVersion} signed.`} testid="contract-signed-note">
          {agent.name} works to it from the next run. Every earlier version stays readable under All versions.
        </Banner>
      )}
      {note === 'changed' && (
        <Banner tone="info" title={SIGN_FAILURE_WORDS.draft_changed} testid="contract-changed-note">
          The rows tagged “New since you opened this” are what moved. Read them, then sign again: your signature only ever covers what you saw.
        </Banner>
      )}
      {note === 'nothing' && (
        <Banner tone="calm" title={`Version ${c.current?.version ?? ''} already covers these settings.`} testid="contract-nothing-note">
          The settings match what was signed, so there is no new version to make.
        </Banner>
      )}
      {c.state === 'unsigned' && (
        <Banner tone="info" title={`${agent.name} was hired before contracts existed`} testid="contract-unsigned-note">
          {agent.name} runs on the settings below exactly as they are, the same as before. Signing turns them into version 1, and from then on any change that gives {agent.name} more waits for a signature.
        </Banner>
      )}
      {c.state === 'draft' && waitingCount > 0 && note !== 'changed' && (
        <Banner tone="waiting" title={`${waitingCount} ${waitingCount === 1 ? 'change waits' : 'changes wait'} ${c.can_sign ? 'for your signature' : `for a signature${managerName && managerName !== 'you' ? ` from ${managerName}` : ''}`}`} testid="contract-waiting">
          Waiting loses nothing: {agent.name} keeps working to version {c.current?.version} for {waitingCount === 1 ? 'this' : 'these'}.{' '}
          {c.can_sign ? 'Read them, then sign version ' + version + '.' : 'You can read everything here.'}
        </Banner>
      )}

      {waits.length > 0 && (
        <Group
          part="waits"
          title="Waits for a signature"
          lead={`These give ${agent.name} more, or change the wording. Until someone signs, ${agent.name} keeps working to version ${c.current?.version ?? ''} for these.`}
          rows={waits}
          fresh={fresh}
          by={dateTime}
        />
      )}
      {force.length > 0 && (
        <Group
          part="force"
          title="Already in force"
          lead={`These give ${agent.name} less. They took effect the moment they were saved; signing only writes them into the next version.`}
          rows={force}
          fresh={fresh}
          by={dateTime}
        />
      )}

      <details className="rounded-[var(--radius-card)] border border-border-default bg-card" open={c.state !== 'draft' && waits.length + force.length === 0} data-testid="contract-full">
        <summary className="cursor-pointer px-3.5 py-2.5 text-body font-semibold text-primary-text">
          {c.current ? `Read version ${c.current.version} in full, the one ${agent.name} works to now` : `Read ${agent.name}’s settings in full`}
        </summary>
        <div className="border-t border-border-default px-3.5 py-3">
          <ContractSnapshot snapshot={c.current ? c.current.snapshot : c.live} name={agent.name} nameOf={nameOf} />
        </div>
      </details>

      <div className="sticky bottom-3 z-20" data-testid="contract-bar">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[var(--radius-card)] border border-border-default bg-card px-3.5 py-2.5 shadow-sm">
          <p className="m-0 min-w-0 flex-1 basis-[220px] text-label text-muted" data-testid="contract-bar-note">
            {blocker ??
              (c.state === 'unsigned'
                ? `Signing changes nothing ${agent.name} does today. It records these settings as version 1.`
                : `Signing makes version ${version} what ${agent.name} works to from the next run. Every version stays readable.`)}
          </p>
          <Link href={`/w/${ws}/agents/${agent.id}`} className={buttonVariants({ variant: 'secondary' })} data-testid="contract-change-settings">
            Change these settings
          </Link>
          <Button type="button" size="sign" className="max-[700px]:w-full" disabled={blocker !== null || sign.isPending} onClick={onSign} aria-describedby="contract-bar-note" title={blocker ?? undefined} data-testid="contract-sign">
            {sign.isPending ? 'Signing…' : c.signable ? `Sign version ${version}` : 'Sign'}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Banner({ tone, title, children, testid }: { tone: 'waiting' | 'info' | 'calm' | 'success'; title: string; children: ReactNode; testid: string }) {
  const edge = { waiting: 'border-l-accent', info: 'border-l-info', calm: 'border-l-border-strong', success: 'border-l-success' }[tone];
  const dot = { waiting: 'bg-accent', info: 'bg-info', calm: 'bg-muted', success: 'bg-success' }[tone];
  return (
    <section role={tone === 'waiting' ? undefined : 'status'} className={cn('rounded-[var(--radius-card)] border border-border-default border-l-4 bg-card px-4 py-3', edge)} data-testid={testid}>
      <h2 className="m-0 flex items-center gap-2 text-body font-bold text-ink">
        <span className={cn('h-2 w-2 shrink-0 rounded-full', dot)} aria-hidden="true" />
        {title}
      </h2>
      <p className="m-0 mt-1 text-body text-muted">{children}</p>
    </section>
  );
}

function Group({ part, title, lead, rows, fresh, by }: { part: ChangePart; title: string; lead: string; rows: ChangeRow[]; fresh: ReadonlySet<string>; by: (v: unknown) => string }) {
  return (
    <section aria-label={title} data-testid={`contract-group-${part}`}>
      <h2 className="m-0 text-meta font-bold uppercase tracking-[0.08em] text-muted">
        {title} · {rows.length}
      </h2>
      <p className="m-0 mt-1 text-body text-muted">{lead}</p>
      <ul className="m-0 mt-2 list-none p-0">
        {rows.map((r) => (
          <Row key={r.key} row={r} isNew={fresh.has(r.key)} by={by} />
        ))}
      </ul>
    </section>
  );
}

function Pill({ part }: { part: ChangePart }) {
  return part === 'waits' ? (
    <span className="whitespace-nowrap rounded-full bg-accent-soft px-2.5 py-0.5 text-label font-semibold text-accent-text">Waits for a signature</span>
  ) : (
    <span className="whitespace-nowrap rounded-full bg-[color-mix(in_srgb,var(--success)_14%,var(--bg-card))] px-2.5 py-0.5 text-label font-semibold text-success">In force now</span>
  );
}

function Row({ row, isNew, by }: { row: ChangeRow; isNew: boolean; by: (v: unknown) => string }) {
  return (
    <li className={cn('grid grid-cols-[1fr_auto] gap-x-3 gap-y-1 border-t border-border-default py-3 sm:grid-cols-[130px_1fr_auto]', isNew && 'bg-[color-mix(in_srgb,var(--info)_8%,var(--bg-card))] px-2')} data-testid="contract-row" data-part={row.part} data-new={isNew ? 'true' : undefined}>
      <div className="col-span-2 text-body text-muted sm:col-span-1">{row.label}</div>
      <div className="min-w-0 text-body text-ink">
        {row.scalar ? (
          <p className="m-0 whitespace-pre-wrap">
            <s className="text-muted">{row.scalar.signed}</s> <span aria-hidden="true">→</span> <span className="sr-only">now</span>
            {row.scalar.live}
          </p>
        ) : (
          <p className="m-0 flex flex-wrap items-center gap-x-1.5 gap-y-1">
            {row.kept.map((x) => (
              <span key={`k-${x}`} className="rounded border border-border-default px-1.5 py-0.5">
                {x}
              </span>
            ))}
            {row.added.map((x) => (
              <span key={`a-${x}`} className="rounded bg-active px-1.5 py-0.5 font-semibold" data-testid="contract-added">
                + {x}
              </span>
            ))}
            {row.removed.map((x) => (
              <span key={`r-${x}`} className="rounded border border-dashed border-border-default px-1.5 py-0.5" data-testid="contract-removed">
                <s className="text-muted">{x}</s> <span className="text-label text-muted">removed</span>
              </span>
            ))}
          </p>
        )}
        {row.by && (
          <p className="m-0 mt-0.5 text-label text-muted">
            {row.by.kind === 'automation' ? 'Changed by an automation' : row.by.kind === 'agent' ? `Changed by the agent${row.by.name ? ` ${row.by.name}` : ''}` : `Changed${row.by.name ? ` by ${row.by.name}` : ''}`}
            {row.by.at ? ` · ${by(row.by.at)}` : ''}
          </p>
        )}
      </div>
      <div className="flex flex-col items-end gap-1 self-start">
        {isNew && <span className="whitespace-nowrap rounded-full bg-[color-mix(in_srgb,var(--info)_16%,var(--bg-card))] px-2.5 py-0.5 text-label font-semibold text-info">New since you opened this</span>}
        <Pill part={row.part} />
      </div>
    </li>
  );
}
