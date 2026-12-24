'use client';

import { useParams } from 'next/navigation';
import { ContractPage } from '@/components/runners/contract-page';

/** Ticket #1519 - an agent's contract and the Sign screen. The component carries the screen; this route only names it. */
export default function ContractRoute() {
  const { ws, agent } = useParams<{ ws: string; agent: string }>();
  return <ContractPage ws={ws} agentId={agent} />;
}
