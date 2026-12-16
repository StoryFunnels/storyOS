import type { ReactNode } from 'react';
import { AdminsOnly } from '@/components/settings/admins-only';

/** Ticket #1427 — every page under /settings/teams is workspace-admin only; see AdminsOnly. */
export default function TeamsSettingsLayout({ children }: { children: ReactNode }) {
  return <AdminsOnly title="Teams">{children}</AdminsOnly>;
}
