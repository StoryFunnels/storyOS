import type { ReactNode } from 'react';
import { AdminsOnly } from '@/components/settings/admins-only';

/** Ticket #1427 — the access matrix is workspace-admin only (AC: non-admins cannot see it or edit anyone's access); see AdminsOnly. */
export default function AccessSettingsLayout({ children }: { children: ReactNode }) {
  return <AdminsOnly title="Access">{children}</AdminsOnly>;
}
