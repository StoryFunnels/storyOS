'use client';

import { MenuSelect } from '@/components/ui/menu-select';
import { useWorkspaceList } from '@/lib/workspace-list';
import {
  NO_DEFAULT_VALUE,
  defaultWorkspaceOptions,
  effectiveDefaultWorkspace,
  useDefaultWorkspace,
  useSetDefaultWorkspace,
} from '@/lib/default-workspace';

/** Ticket #1400 — the select itself, free of any query so a test can render it. A stale `defaultId` (not in `workspaces`) shows None. */
export function DefaultWorkspaceSelectView({
  workspaces,
  defaultId,
  disabled,
  onChange,
}: {
  workspaces: ReadonlyArray<{ id: string; name: string }>;
  defaultId: string | null;
  disabled?: boolean;
  onChange: (workspaceId: string | null) => void;
}) {
  const value = effectiveDefaultWorkspace(defaultId, workspaces.map((w) => w.id)) ?? NO_DEFAULT_VALUE;
  return (
    <MenuSelect
      label="Default workspace"
      value={value}
      options={defaultWorkspaceOptions(workspaces)}
      disabled={disabled}
      onChange={(v) => onChange(v === NO_DEFAULT_VALUE ? null : v)}
      className="max-w-none min-w-44"
    />
  );
}

/** Reads the same hooks the workspace switcher reads, so the two always agree and a change in one shows in the other without a reload. */
export function DefaultWorkspaceSelect() {
  const workspaces = useWorkspaceList();
  const defaults = useDefaultWorkspace();
  const set = useSetDefaultWorkspace();
  return (
    <DefaultWorkspaceSelectView
      workspaces={workspaces.data ?? []}
      defaultId={defaults.data ?? null}
      disabled={workspaces.isLoading || defaults.isLoading || set.isPending}
      onChange={(id) => set.mutate(id)}
    />
  );
}
