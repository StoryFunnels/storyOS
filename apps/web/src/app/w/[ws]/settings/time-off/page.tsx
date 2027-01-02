// Ticket #1576 — Settings, Workspace, Time off: the switch (moved here from General), the way to the calendar, and the way to the
// holidays/allowance/approvals settings that already existed at /time-off/settings. Admins only, like the switch it holds.
'use client';

import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { toast } from 'sonner';
import { Switch } from '@/components/ui/switch';
import { SettingsBox, SettingsPageBody, SettingsPageHeader, SettingsRow } from '@/components/settings/settings-chrome';
import { apiErrorMessage } from '@/lib/api';
import { useSidebarMutations, useWorkspace } from '@/lib/queries';

export default function Page() {
  const { ws } = useParams<{ ws: string }>();
  const router = useRouter();
  const workspace = useWorkspace(ws);
  const { updateWorkspace } = useSidebarMutations(ws);
  // Ticket #1404 — off until an admin of this workspace turns it on here (Anton, 2026-12-08). Saved on the flip.
  const on = workspace.data?.settings?.time_off === true;
  const calendar = `/w/${ws}/time-off`;

  const setOn = (next: boolean) =>
    updateWorkspace.mutate(
      { time_off: next },
      {
        onSuccess: () =>
          next
            ? toast.success('Time off is on', { action: { label: 'Open calendar', onClick: () => router.push(calendar) } })
            : toast.success('Time off is off'),
        onError: (e) => toast.error(apiErrorMessage(e, 'Could not save — try again')),
      },
    );

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <SettingsPageHeader title="Time off" lead="The team calendar: who is out, and when" />
      <SettingsPageBody>
        <SettingsBox>
          <SettingsRow
            title="Time off"
            description="A team calendar where each member marks their own vacation and days off, and sees everyone's. Guests do not see it."
            inlineControls
          >
            <Switch
              checked={on}
              onCheckedChange={setOn}
              disabled={workspace.isLoading || updateWorkspace.isPending}
              aria-label="Time off"
            />
          </SettingsRow>
          <SettingsRow
            title="Calendar"
            description={on ? 'Where everyone marks days off. It is in the sidebar too.' : 'Turn Time off on here, or go through the four short setup steps.'}
          >
            <Link href={calendar} className="text-body text-primary-text hover:underline">
              {on ? 'Open calendar' : 'Set up Time off'}
            </Link>
          </SettingsRow>
          <SettingsRow title="Holidays, allowance and approvals" description="The workspace's default days off and who approves them.">
            <Link href={`/w/${ws}/time-off/settings`} className="text-body text-primary-text hover:underline">
              Time off settings
            </Link>
          </SettingsRow>
        </SettingsBox>
      </SettingsPageBody>
    </div>
  );
}
