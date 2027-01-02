// Time off (ticket #1583, part B): the old month calendar, kept on its own address only until a swap has a place in the new pages.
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
