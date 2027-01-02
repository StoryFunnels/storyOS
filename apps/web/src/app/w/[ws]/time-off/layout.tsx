// Time off (ticket #1583): every page of Time off sits in the same frame: the title, the one "Take time off" button and the tabs.
import type { ReactNode } from 'react';
import { TimeOffShell } from '@/components/time-off/time-off-shell';

export default function Layout({ children }: { children: ReactNode }) {
  return <TimeOffShell>{children}</TimeOffShell>;
}
