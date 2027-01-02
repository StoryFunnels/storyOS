// Time off (ticket #1583) — the Who's away tab.
'use client';

import { Suspense } from 'react';
import { TimeOffAway } from '@/components/time-off/time-off-away';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <TimeOffAway />
    </Suspense>
  );
}
