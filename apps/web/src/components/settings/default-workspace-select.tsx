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

const PENDING_VALUE = '__pending';

/**
 * Ticket #1400 — the select itself, free of any query so a test can render it. A stale `defaultId` (not in `workspaces`) shows None.
 * Until the saved value has been read (`loading`) or when it could not be (`unavailable`) the box says so, disabled: it never shows
 * "None (first workspace)" for a value that is simply not known yet, which reads as the person having no default.
 */
export function DefaultWorkspaceSelectView({
  workspaces,
  defaultId,
  disabled,
  status = 'ready',
  onChange,
}: {
  workspaces: ReadonlyArray<{ id: string; name: string }>;
  defaultId: string | null;
  disabled?: boolean;
  status?: 'ready' | 'loading' | 'unavailable';
  onChange: (workspaceId: string | null) => void;
}) {
  const pending = status !== 'ready';
  const value = pending ? PENDING_VALUE : (effectiveDefaultWorkspace(defaultId, workspaces.map((w) => w.id)) ?? NO_DEFAULT_VALUE);
  const options = pending
    ? [{ value: PENDING_VALUE, label: status === 'loading' ? 'Loading…' : "Couldn't load" }]
    : defaultWorkspaceOptions(workspaces);
  return (
    <MenuSelect
      label="Default workspace"
      value={value}
      options={options}
      disabled={disabled || pending}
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
      status={workspaces.isLoading || defaults.isLoading ? 'loading' : defaults.isError || workspaces.isError ? 'unavailable' : 'ready'}
      disabled={set.isPending}
      onChange={(id) => set.mutate(id)}
    />
  );
}
