import { Check } from 'lucide-react';

/** Ticket #1400 — the words and marks inside one workspace row of the switcher, free of any menu so a test can render it. */
export const SET_DEFAULT_LABEL = 'Set as default';
export const DEFAULT_TAG_LABEL = 'Default';

export function WorkspaceRowBody({ name, isCurrent, isDefault }: { name: string; isCurrent: boolean; isDefault: boolean }) {
  return (
    <>
      <span className="min-w-0 flex-1 truncate whitespace-nowrap">{name}</span>
      {isDefault && <span className="shrink-0 rounded bg-hover px-1 text-micro text-muted">{DEFAULT_TAG_LABEL}</span>}
      {isCurrent && <Check className="h-3.5 w-3.5 shrink-0 text-muted" aria-label="Current workspace" />}
    </>
  );
}
