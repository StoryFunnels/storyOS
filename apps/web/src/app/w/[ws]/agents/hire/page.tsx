'use client';

import { useParams } from 'next/navigation';
import { HirePage } from '@/components/runners/hire-page';

/** Ticket #1519 - Hire an agent, as a page (the design's Adjust), not a dialog. The component carries the screen; this route only names it. */
export default function HireAgentRoute() {
  const { ws } = useParams<{ ws: string }>();
  return <HirePage ws={ws} />;
}
