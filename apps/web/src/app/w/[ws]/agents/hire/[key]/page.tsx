'use client';

import { useParams } from 'next/navigation';
import { CandidateHirePage } from '@/components/runners/candidate-hire-page';

/** Ticket #1519 - adjust and hire the agent that was picked. */
export default function CandidateHireRoute() {
  const { ws, key } = useParams<{ ws: string; key: string }>();
  return <CandidateHirePage ws={ws} candidateKey={key} />;
}
