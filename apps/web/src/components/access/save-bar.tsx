'use client';

import { Button } from '@/components/ui/button';

/** Ticket #1427 — the "N changes · Discard · Save" bar the person page, team page and matrix share (Dara's mock): dark, sticky at the foot. Draws nothing when nothing changed. */
export function SaveBar({ count, summary, saving, onDiscard, onSave }: { count: number; summary?: string; saving: boolean; onDiscard: () => void; onSave: () => void }) {
  if (count === 0) return null;
  return (
    <div role="region" aria-label="Unsaved changes" className="sticky bottom-3 mt-3.5 flex items-center justify-between gap-3 rounded-[var(--radius-card)] bg-ink py-2 pl-3.5 pr-2 text-app shadow-lg">
      <span className="text-body">{summary ?? `${count} ${count === 1 ? 'change' : 'changes'}`}</span>
      <span className="flex shrink-0 gap-1.5">
        <Button variant="ghost" className="text-app hover:bg-white/10 hover:text-app" onClick={onDiscard} disabled={saving}>
          Discard
        </Button>
        <Button className="bg-app text-ink hover:bg-app/90" onClick={onSave} disabled={saving}>
          {saving ? 'Saving…' : 'Save'}
        </Button>
      </span>
    </div>
  );
}
