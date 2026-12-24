'use client';

import { useParams } from 'next/navigation';
import { PickPage } from '@/components/runners/pick-page';

/** Ticket #1519 - Pick: the agents this workspace can hire. "Start from blank" is the sibling route `blank`. */
export default function PickRoute() {
  const { ws } = useParams<{ ws: string }>();
  return <PickPage ws={ws} />;
}
