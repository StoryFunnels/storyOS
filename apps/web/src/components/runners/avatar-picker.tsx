'use client';

import { useRef, useState } from 'react';
import { AGENT_AVATAR_MAX_BYTES } from '@storyos/schemas';
import type { AgentAvatarKey } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { BUILTIN_AVATARS } from '@/lib/runners/personality';
import { AgentMark } from './agent-mark';

/** What the picker hands back: a raven by key, or an image that is already uploaded (its file id and the URL that serves it). */
export type AvatarChoice = { kind: 'builtin'; key: string } | { kind: 'upload'; file_id: string; url: string };

const FEW = 6;

/**
 * Ticket #1519 - "Picture": the crew of 28 ravens, or your own image. The choice is a row of marks (a radiogroup, so arrows move
 * through it), "All 28" opens the rest in place (no modal), and "Upload your own" takes png, jpeg, gif or webp up to 2 MB, which the
 * API checks again. A picture of an agent is a square, never a round face: the ravens are the product's own, so there is no photo path.
 */
export function AvatarPicker({
  name,
  value,
  onPick,
  onUpload,
  disabled,
}: {
  name: string;
  value: AvatarChoice | null;
  onPick: (c: AvatarChoice) => void;
  /** Uploads the file and resolves with the choice to select; rejects with the sentence to show. */
  onUpload: (file: File) => Promise<AvatarChoice>;
  disabled?: boolean;
}) {
  const [all, setAll] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const selectedKey = value?.kind === 'builtin' ? value.key : null;
  // The few shown first always include the chosen one, so a choice is never hidden behind "All 28".
  const first = BUILTIN_AVATARS.slice(0, FEW);
  const shown = all ? BUILTIN_AVATARS : selectedKey && !first.includes(selectedKey) ? [selectedKey, ...first.slice(0, FEW - 1)] : first;

  async function file(f: File | undefined) {
    if (!f) return;
    setProblem(null);
    if (!/^image\/(png|jpeg|gif|webp)$/.test(f.type)) return setProblem('A picture can be a png, jpeg, gif or webp image.');
    if (f.size > AGENT_AVATAR_MAX_BYTES) return setProblem('A picture can be at most 2 MB.');
    setBusy(true);
    try {
      onPick(await onUpload(f));
    } catch (e) {
      setProblem(e instanceof Error ? e.message : 'Could not upload that picture. Try again.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2" data-testid="avatar-picker">
      <div role="radiogroup" aria-label="Picture" className="flex flex-wrap items-center gap-2">
        {value?.kind === 'upload' && (
          <button type="button" role="radio" aria-checked aria-label="Your own picture" className="rounded-[22%] outline outline-2 outline-offset-2 outline-ink" disabled={disabled}>
            <AgentMark name={name} avatar={{ kind: 'upload', file_id: value.file_id, url: value.url }} size="md" />
          </button>
        )}
        {shown.map((key) => {
          const on = key === selectedKey;
          return (
            <button
              key={key}
              type="button"
              role="radio"
              aria-checked={on}
              aria-label={key.charAt(0).toUpperCase() + key.slice(1)}
              disabled={disabled}
              onClick={() => onPick({ kind: 'builtin', key })}
              className={cn('rounded-[22%] outline-offset-2', on ? 'outline outline-2 outline-ink' : 'hover:outline hover:outline-2 hover:outline-border-strong')}
            >
              <AgentMark name={key} avatar={{ kind: 'builtin', key: key as AgentAvatarKey }} size="md" />
            </button>
          );
        })}
        <Button type="button" variant="ghost" size="sm" onClick={() => setAll((v) => !v)} aria-expanded={all}>
          {all ? 'Fewer' : `All ${BUILTIN_AVATARS.length}`}
        </Button>
        <Button type="button" variant="secondary" size="sm" disabled={disabled || busy} onClick={() => input.current?.click()}>
          {busy ? 'Uploading…' : 'Upload your own'}
        </Button>
        <input ref={input} type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="sr-only" tabIndex={-1} aria-label="Upload a picture" onChange={(e) => { void file(e.target.files?.[0]); e.target.value = ''; }} />
      </div>
      {problem && (
        <p role="status" className="m-0 text-label text-warning-text">
          {problem}
        </p>
      )}
    </div>
  );
}
