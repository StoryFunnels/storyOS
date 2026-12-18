'use client';

import { useState } from 'react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { apiErrorMessage } from '@/lib/api';
import { TEAM_NAME_MAX, teamNameProblem } from '@/lib/teams-access-model';

/**
 * Ticket #1461 — the ONE dialog that names a team: New team and Rename are the same field and the same rules, so they are the same
 * component and cannot drift. The server holds the real rules (1 to 80 characters, one name per workspace ignoring case); the dialog
 * says the obvious ones before the round trip and shows whatever the server answers when it still refuses (a name taken a moment ago).
 * `others` is every OTHER team's name, so renaming a team to its own name is not a clash.
 */
export function TeamNameDialog({
  title,
  submitLabel,
  initial = '',
  others,
  children,
  onSubmit,
}: {
  title: string;
  submitLabel: string;
  initial?: string;
  others: readonly string[];
  /** The opener: a `<DialogTrigger asChild><Button/></DialogTrigger>`, written by the page so the button is drawn where it is used. */
  children: ReactNode;
  /** Resolves when the server accepted the name; a rejection is shown in the dialog and it stays open. */
  onSubmit: (name: string) => Promise<unknown>;
}) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(initial);
  const [touched, setTouched] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const problem = teamNameProblem(name, others);
  const shown = serverError ?? (touched ? problem : null);

  const submit = async () => {
    setTouched(true);
    if (problem) return;
    setSaving(true);
    setServerError(null);
    try {
      await onSubmit(name.trim());
      setOpen(false);
    } catch (e) {
      setServerError(apiErrorMessage(e, 'Could not save. Nothing changed.'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        // Every open starts from the team's current name (or empty), never from a half-typed one left behind by a cancel.
        if (next) { setName(initial); setTouched(false); setServerError(null); }
      }}
    >
      {children}
      <DialogContent title={title} unsaved={name.trim() !== initial.trim()}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="team-name">Name</Label>
            <Input
              id="team-name"
              autoFocus
              placeholder="e.g. Design"
              maxLength={TEAM_NAME_MAX}
              value={name}
              aria-invalid={shown ? true : undefined}
              aria-describedby={shown ? 'team-name-error' : undefined}
              onChange={(e) => { setName(e.target.value); setServerError(null); }}
              onBlur={() => setTouched(true)}
            />
            {shown && <p id="team-name-error" role="alert" className="text-label text-error">{shown}</p>}
          </div>
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="secondary">Cancel</Button>
            </DialogClose>
            <Button type="submit" disabled={saving}>{submitLabel}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
