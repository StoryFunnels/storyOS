'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { AGENT_PERSONALITY_LIMITS } from '@storyos/schemas';
import { Button } from '@/components/ui/button';
import { Dial } from '@/components/ui/dial';
import { Textarea } from '@/components/ui/textarea';
import { apiErrorMessage } from '@/lib/api';
import { readOnlyLine } from '@/lib/runners/agent-settings';
import { DIALS, cleanLines, dialWord, draftFrom, draftProblem, isBlank, patchFrom, sameDraft } from '@/lib/runners/personality';
import type { AgentAvatarValue, PersonalityDraft, PersonalityRead } from '@/lib/runners/personality';
import { uploadAgentAvatar, useSavePersonality } from '@/lib/runners/personality-queries';
import { AgentMark } from './agent-mark';
import { AvatarPicker } from './avatar-picker';
import type { AvatarChoice } from './avatar-picker';

const L = AGENT_PERSONALITY_LIMITS;

function toChoice(a: PersonalityRead['avatar']): AvatarChoice | null {
  if (!a) return null;
  return a.kind === 'builtin' ? { kind: 'builtin', key: a.key } : { kind: 'upload', file_id: a.file_id, url: a.url };
}

/**
 * Ticket #1519 - the agent page's "Personality": the picture, three dials, how it works in its own words, and the Always and Never
 * lines. What is shown is what every run is handed (ticket #1515's block), so it reads as the agent's own character and not as a
 * form. Editing is inline (no dialog) and only for the person who manages the agent or an admin; anyone else reads it.
 * Examples and coaching notes are not edited here (they come with the Teach and Coach parts).
 */
export function PersonalityCard({ ws, agentId, agentName, read, canEdit, ownerName = null }: { ws: string; agentId: string; agentName: string; read: PersonalityRead; canEdit: boolean; ownerName?: string | null }) {
  const [editing, setEditing] = useState(false);
  const saved = draftFrom(read.personality);
  const blank = isBlank(saved) && !read.avatar;
  return (
    <section className="rounded-[var(--radius-card)] border border-border-default bg-card" data-testid="personality-card" aria-labelledby="personality-h">
      <header className="flex items-center gap-3 border-b border-border-default px-3.5 py-2.5">
        <h2 id="personality-h" className="m-0 flex-1 text-body font-bold text-ink">
          Personality
        </h2>
        {canEdit && !editing && (
          <Button type="button" variant="secondary" size="sm" onClick={() => setEditing(true)}>
            {blank ? 'Set a personality' : 'Edit'}
          </Button>
        )}
        {/* Ticket #1519 (Dara, Otto 24 Dec): never hidden. Someone who cannot manage the agent sees the button disabled, with the reason as a tooltip. */}
        {!canEdit && (
          <Button type="button" variant="secondary" size="sm" disabled title={readOnlyLine(ownerName)} data-testid="personality-edit-disabled">
            Edit
          </Button>
        )}
      </header>
      {!canEdit && !editing && (
        <p className="m-0 border-b border-border-default px-3.5 py-2 text-label text-muted" data-testid="personality-readonly-line">
          {readOnlyLine(ownerName)}
        </p>
      )}
      {editing ? (
        <Editor ws={ws} agentId={agentId} agentName={agentName} read={read} onDone={() => setEditing(false)} />
      ) : blank ? (
        <p className="m-0 px-3.5 py-3 text-body text-muted" data-testid="personality-none">
          {canEdit ? `${agentName} runs on its job alone. Give it a picture and a way of working, and every run is handed it.` : `${agentName} has no personality set.`}
        </p>
      ) : (
        <Read agentName={agentName} read={read} />
      )}
    </section>
  );
}

function Read({ agentName, read }: { agentName: string; read: PersonalityRead }) {
  const p = read.personality;
  const set = DIALS.filter((d) => p.traits[d.key] !== undefined);
  return (
    <div className="flex flex-col gap-3 px-3.5 py-3 text-body">
      {set.length > 0 && (
        <div className="flex flex-col gap-1.5">
          {DIALS.map((d) => (
            <Dial key={d.key} low={d.low} high={d.high} label={d.label} value={p.traits[d.key]} onChange={() => undefined} disabled valueText={dialWord(d, p.traits[d.key])} />
          ))}
        </div>
      )}
      {p.voice !== '' && (
        <div>
          <h3 className="m-0 mb-1 text-label font-semibold text-muted">In {agentName}’s words</h3>
          <p className="m-0 whitespace-pre-wrap text-ink">{p.voice}</p>
        </div>
      )}
      <Lines title="Always" lines={p.always} />
      <Lines title="Never" lines={p.never} />
    </div>
  );
}

function Lines({ title, lines }: { title: string; lines: readonly string[] }) {
  if (lines.length === 0) return null;
  return (
    <div>
      <h3 className="m-0 mb-1 text-label font-semibold text-muted">{title}</h3>
      <ul className="m-0 flex list-disc flex-col gap-0.5 pl-5 text-ink">
        {lines.map((l, i) => (
          <li key={`${i}-${l}`}>{l}</li>
        ))}
      </ul>
    </div>
  );
}

function Editor({ ws, agentId, agentName, read, onDone }: { ws: string; agentId: string; agentName: string; read: PersonalityRead; onDone: () => void }) {
  const save = useSavePersonality(ws, agentId);
  const start = draftFrom(read.personality);
  const [draft, setDraft] = useState<PersonalityDraft>(start);
  // The always/never boxes hold raw text (one line each); they are cleaned into lines on save, not on every key.
  const [alwaysText, setAlwaysText] = useState(start.always.join('\n'));
  const [neverText, setNeverText] = useState(start.never.join('\n'));
  const initialAvatar = toChoice(read.avatar);
  const [avatar, setAvatar] = useState<AvatarChoice | null>(initialAvatar);
  const [problem, setProblem] = useState<string | null>(null);

  const next: PersonalityDraft = { ...draft, always: alwaysText.split('\n'), never: neverText.split('\n') };
  const avatarChanged = JSON.stringify(avatar) !== JSON.stringify(initialAvatar);
  const invalid = draftProblem(next);
  const unchanged = sameDraft(next, start) && !avatarChanged;

  async function onSave() {
    setProblem(null);
    const body: Record<string, unknown> = { ...patchFrom(next) };
    if (avatarChanged && avatar) body.avatar = avatar.kind === 'builtin' ? { kind: 'builtin', key: avatar.key } : { kind: 'upload', file_id: avatar.file_id };
    try {
      await save.mutateAsync(body as never);
      toast.success(`${agentName}’s personality is saved. Its next run uses it.`);
      onDone();
    } catch (e) {
      // The API's own sentence decides (a limit, or who may change it).
      setProblem(apiErrorMessage(e, 'Could not save the personality. Try again.'));
    }
  }

  return (
    <div className="flex flex-col gap-4 px-3.5 py-3 text-body" data-testid="personality-editor">
      <div>
        <h3 className="m-0 mb-1.5 text-label font-semibold text-muted">Picture</h3>
        <div className="flex items-start gap-3">
          <AgentMark name={agentName} avatar={avatar as AgentAvatarValue | null} size="lg" />
          <div className="min-w-0 flex-1">
            <AvatarPicker
              name={agentName}
              value={avatar}
              onPick={setAvatar}
              onUpload={async (f) => {
                const id = await uploadAgentAvatar(ws, f);
                return { kind: 'upload', file_id: id, url: URL.createObjectURL(f) };
              }}
            />
          </div>
        </div>
      </div>
      <div>
        <h3 className="m-0 mb-1 text-label font-semibold text-muted">How {agentName} comes across</h3>
        <div className="flex flex-col gap-1.5">
          {DIALS.map((d) => (
            <div key={d.key} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <Dial low={d.low} high={d.high} label={d.label} value={draft.traits[d.key]} onChange={(v) => setDraft((s) => ({ ...s, traits: { ...s.traits, [d.key]: v } }))} valueText={dialWord(d, draft.traits[d.key])} />
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={draft.traits[d.key] === undefined}
                aria-label={`Clear ${d.label}`}
                onClick={() =>
                  setDraft((s) => {
                    const traits = { ...s.traits };
                    delete traits[d.key];
                    return { ...s, traits };
                  })
                }
              >
                Clear
              </Button>
            </div>
          ))}
        </div>
        <p className="m-0 mt-1 text-label text-muted">A dial you leave alone is not said to {agentName} at all.</p>
      </div>
      <div>
        <label htmlFor="personality-voice" className="mb-1 block text-label font-semibold text-muted">
          How {agentName} works, in its own words
        </label>
        <Textarea id="personality-voice" rows={3} value={draft.voice} maxLength={L.voiceChars + 200} onChange={(e) => setDraft((s) => ({ ...s, voice: e.target.value }))} placeholder="I keep follow-ups to three lines. I never promise a start date." />
        <p className="m-0 mt-0.5 text-right text-label text-muted">{draft.voice.trim().length} of {L.voiceChars}</p>
      </div>
      <div className="grid grid-cols-2 gap-3 max-[760px]:grid-cols-1">
        <div>
          <label htmlFor="personality-always" className="mb-1 block text-label font-semibold text-muted">
            Always (one per line)
          </label>
          <Textarea id="personality-always" rows={4} value={alwaysText} onChange={(e) => setAlwaysText(e.target.value)} placeholder="Say who it is for" />
        </div>
        <div>
          <label htmlFor="personality-never" className="mb-1 block text-label font-semibold text-muted">
            Never (one per line)
          </label>
          <Textarea id="personality-never" rows={4} value={neverText} onChange={(e) => setNeverText(e.target.value)} placeholder="Promise a start date" />
        </div>
      </div>
      <p className="m-0 -mt-2 text-label text-muted">
        Up to {L.linesPerList} lines each, {L.lineChars} characters a line. {cleanLines(next.always).length} always, {cleanLines(next.never).length} never.
      </p>
      {(invalid || problem) && (
        <p role="status" className="m-0 text-label text-warning-text" data-testid="personality-problem">
          {problem ?? invalid}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onDone} disabled={save.isPending}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={save.isPending || unchanged || invalid !== null} onClick={() => void onSave()}>
          {save.isPending ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
  );
}
