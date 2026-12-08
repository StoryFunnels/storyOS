// Time off (ticket #1404) — the team calendar; the page itself says so when the workspace's admin has not turned it on.
'use client';

import { Suspense } from 'react';
import { TimeOffPage } from '@/components/time-off/time-off-page';

export default function Page() {
  return (
    <Suspense fallback={null}>
      <TimeOffPage />
    </Suspense>
  );
}
