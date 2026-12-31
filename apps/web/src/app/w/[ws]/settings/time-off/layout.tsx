import type { ReactNode } from 'react';
import { AdminsOnly } from '@/components/settings/admins-only';

/** Ticket #1576 — the Time off switch is workspace-admin only, as it was in General; see AdminsOnly. */
export default function TimeOffSettingsLayout({ children }: { children: ReactNode }) {
  return <AdminsOnly title="Time off">{children}</AdminsOnly>;
}
