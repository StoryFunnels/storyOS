// Time off (ticket #1583) — "Take time off": pick the kind and the days, see what it costs, send.
'use client';

import { Suspense } from 'react';
import { TakeTimeOffPage } from '@/components/time-off/take-time-off-page';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <TakeTimeOffPage />
    </Suspense>
  );
}
