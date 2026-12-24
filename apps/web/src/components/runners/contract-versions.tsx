'use client';

import Link from 'next/link';
import { entityGateView } from '@/components/quill/entity-gate';
import { buttonVariants } from '@/components/ui/button';
import { useDateFormat } from '@/lib/preferences';
import { settingLabel } from '@/lib/runners/contract';
import { useContract, useContractVersion, useContractVersions } from '@/lib/runners/contract-queries';
import { usePersonality } from '@/lib/runners/personality-queries';
import { useAgents } from '@/lib/runners/queries';
import { AgentMark } from './agent-mark';
import { useTargetNames } from '@/lib/runners/use-target-names';
import { ContractSnapshot } from './contract-snapshot';

/**
 * Ticket #1519 - every signed version of an agent's contract (newest first, who signed and when, what it changed from the one before),
 * and one version read in full. A version cannot be unsigned: the page says so and how to go back (change the settings, sign a new one).
 */
export function ContractVersionsPage({ ws, agentId }: { ws: string; agentId: string }) {
  const { agents, loading } = useAgents(ws);
  const agent = agents.find((a) => a.id === agentId);
  const versions = useContractVersions(ws, agent?.id);
  const contract = useContract(ws, agent?.id);
  const personality = usePersonality(ws, agent?.id);
  const { dateTime } = useDateFormat();
  if (loading || versions.isPending) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!agent) return entityGateView({ kind: 'gone' });
  if (versions.isError) return entityGateView({ kind: 'failed', error: versions.error }, () => void versions.refetch());
  const list = versions.data.versions;
  return (
    <div className="mx-auto flex max-w-[700px] flex-col gap-[18px] p-4 sm:p-8" data-testid="contract-versions">
      <Link href={`/w/${ws}/agents/${agent.id}/contract`} className="-mb-1 w-fit text-label font-semibold text-primary-text hover:underline">
        ← {agent.name}’s contract
      </Link>
      <div className="flex items-start gap-3">
        <AgentMark name={agent.name} avatar={personality.data?.avatar} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">{agent.name}’s contract: all versions</h1>
          <p className="mt-0.5 text-body text-muted">
            {list.length === 0 ? 'Signing has not happened yet.' : `${list.length} ${list.length === 1 ? 'version' : 'versions'}. Every one stays readable, with who signed it and when.`}
          </p>
        </div>
      </div>
      <ul className="m-0 list-none p-0">
        {list.map((v) => (
          <li key={v.version} className="flex flex-wrap items-start gap-3 border-t border-border-default py-3" data-testid="contract-version-row">
            <div className="min-w-0 flex-1">
              <p className="m-0 flex items-center gap-2 text-body font-bold text-ink">
                Version {v.version}
                <span className="rounded-full bg-active px-2 py-0.5 text-label font-semibold text-muted">{v.status === 'signed' && contract.data?.current?.version === v.version ? 'In force' : 'Replaced'}</span>
              </p>
              <p className="m-0 mt-0.5 text-label text-muted">
                Signed by {v.signed_by.name ?? 'someone who has left'} · {dateTime(v.signed_at)}
              </p>
              <p className="m-0 mt-0.5 text-body text-ink">{v.changed_from_previous.length === 0 ? 'First version.' : [...new Set(v.changed_from_previous.map((c) => settingLabel(c.setting)))].join(' · ')}</p>
            </div>
            <Link href={`/w/${ws}/agents/${agent.id}/contract/versions/${v.version}`} className={buttonVariants({ variant: 'secondary' })}>
              Read
            </Link>
          </li>
        ))}
      </ul>
      <p className="m-0 border-t border-border-default pt-3 text-label text-muted">A version can’t be unsigned. To go back, change the settings and sign a new version.</p>
    </div>
  );
}

export function ContractVersionPage({ ws, agentId, version }: { ws: string; agentId: string; version: number }) {
  const { agents, loading } = useAgents(ws);
  const agent = agents.find((a) => a.id === agentId);
  const v = useContractVersion(ws, agent?.id, version);
  const nameOf = useTargetNames(ws);
  const personality = usePersonality(ws, agent?.id);
  const { dateTime } = useDateFormat();
  if (loading || v.isPending) return <p className="p-6 text-body text-muted">Loading…</p>;
  if (!agent || v.data === null) return entityGateView({ kind: 'gone' });
  if (v.isError || !v.data) return entityGateView({ kind: 'failed', error: v.error }, () => void v.refetch());
  return (
    <div className="mx-auto flex max-w-[700px] flex-col gap-[18px] p-4 sm:p-8" data-testid="contract-version">
      <Link href={`/w/${ws}/agents/${agent.id}/contract/versions`} className="-mb-1 w-fit text-label font-semibold text-primary-text hover:underline">
        ← All versions
      </Link>
      <div className="flex items-start gap-3">
        <AgentMark name={agent.name} avatar={personality.data?.avatar} size="lg" />
        <div className="min-w-0 flex-1">
          <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">
            {agent.name}’s contract · version {v.data.version}
          </h1>
          <p className="mt-0.5 text-body text-muted">
            {v.data.status === 'signed' ? 'In force. ' : 'Replaced by a later version. '}Signed by {v.data.signed_by.name ?? 'someone who has left'} · {dateTime(v.data.signed_at)}
          </p>
        </div>
      </div>
      <div className="rounded-[var(--radius-card)] border border-border-default bg-card px-3.5 py-3">
        <ContractSnapshot snapshot={v.data.snapshot} name={agent.name} nameOf={nameOf} />
      </div>
    </div>
  );
}
