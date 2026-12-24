'use client';

import { useParams } from 'next/navigation';
import { ContractVersionPage } from '@/components/runners/contract-versions';

/** Ticket #1519 - one signed version, read in full. */
export default function ContractVersionRoute() {
  const { ws, agent, n } = useParams<{ ws: string; agent: string; n: string }>();
  return <ContractVersionPage ws={ws} agentId={agent} version={Number(n)} />;
}
