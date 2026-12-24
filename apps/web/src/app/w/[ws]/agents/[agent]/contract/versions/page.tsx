'use client';

import { useParams } from 'next/navigation';
import { ContractVersionsPage } from '@/components/runners/contract-versions';

/** Ticket #1519 - every signed version of an agent's contract. */
export default function ContractVersionsRoute() {
  const { ws, agent } = useParams<{ ws: string; agent: string }>();
  return <ContractVersionsPage ws={ws} agentId={agent} />;
}
