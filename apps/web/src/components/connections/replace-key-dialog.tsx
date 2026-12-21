'use client';

import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api, apiErrorMessage } from '@/lib/api';
import { replaceKeyBody, replaceKeyCopy, replaceKeySuccess, replaceKeyUnverifiedWarning } from '@/lib/replace-key';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

/**
 * Ticket #1472 — what the dialog shows, as a pure view so every state can be rendered and tested without a query client. The key is
 * held by the parent only while the dialog is open; this view never prints it back (a password input, no `value` in the markup of the
 * states that follow a submit).
 */
export type ReplaceKeyView =
  | { kind: 'form'; value: string; refusal: string | null; busy: boolean }
  | { kind: 'done'; message: string; identityChecked: boolean };

export function ReplaceKeyForm({
  provider,
  name,
  view,
  onChange,
  onSubmit,
}: {
  provider: string;
  name: string;
  view: ReplaceKeyView;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const copy = replaceKeyCopy(provider);
  if (!copy) return null;
  if (view.kind === 'done') {
    return (
      <div className="flex flex-col gap-4" data-testid="replace-key-done">
        <p role="status" className="text-body text-ink">
          {view.message}
        </p>
        {!view.identityChecked && (
          <p role="alert" data-testid="replace-key-unverified" className="text-label text-error">
            {replaceKeyUnverifiedWarning(provider)}
          </p>
        )}
        <div className="flex justify-end">
          <DialogClose asChild>
            <Button type="button">Done</Button>
          </DialogClose>
        </div>
      </div>
    );
  }
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      <p className="text-body text-muted">
        Paste the new key for {name}. It is checked before it is saved, then encrypted at rest, and it is never shown again. Everything that uses this
        connection carries on with the new key.
      </p>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="replace-key-input">{copy.label}</Label>
        <Input
          id="replace-key-input"
          type="password"
          autoFocus
          autoComplete="off"
          spellCheck={false}
          required
          value={view.value}
          aria-invalid={view.refusal ? true : undefined}
          aria-describedby={view.refusal ? 'replace-key-refusal' : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
        <p className="text-meta text-muted">{copy.help}</p>
        {view.refusal && (
          <p id="replace-key-refusal" role="alert" className="text-label text-error">
            {view.refusal}
          </p>
        )}
      </div>
      <div className="flex justify-end gap-2">
        <DialogClose asChild>
          <Button type="button" variant="secondary">
            Cancel
          </Button>
        </DialogClose>
        <Button type="submit" disabled={view.busy || !view.value.trim()}>
          {view.busy ? 'Checking…' : 'Replace key'}
        </Button>
      </div>
    </form>
  );
}

/** The "Replace key" action on a saved connection (workspace admins: every page under Settings → Integrations is admin only, and the API checks again). */
export function ReplaceKeyDialog({ ws, connection }: { ws: string; connection: { id: string; name: string; provider: string } }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState('');
  const [refusal, setRefusal] = useState<string | null>(null);
  const [done, setDone] = useState<{ message: string; identityChecked: boolean } | null>(null);

  function reset() {
    setValue('');
    setRefusal(null);
    setDone(null);
  }

  const replace = useMutation({
    mutationFn: async () => {
      const body = replaceKeyBody(connection.provider, value);
      if (!body) throw new Error('Paste the new key first.');
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/connections/{id}/replace-key', {
        params: { path: { ws, id: connection.id } },
        body: body as never,
      } as never);
      if (error) throw error;
      return data as unknown as { sources_reactivated: number; identity_checked: boolean };
    },
    onSuccess: (data) => {
      // The key leaves this component's memory the moment the server has it.
      setValue('');
      setRefusal(null);
      // Only an explicit `false` warns; the server always sends the flag.
      setDone({ message: replaceKeySuccess(connection.name, data.sources_reactivated), identityChecked: data.identity_checked !== false });
      void qc.invalidateQueries({ queryKey: ['connections', ws] });
      void qc.invalidateQueries({ queryKey: ['sources'] });
      void qc.invalidateQueries({ queryKey: ['connection-providers', ws] });
    },
    // The server's own sentence ("different Stripe account", "rejected the key"…), shown in the dialog where the key was typed. It never contains the key.
    onError: (error) => setRefusal(error instanceof Error && !('error' in error) ? error.message : apiErrorMessage(error, 'Could not replace the key. Nothing changed.')),
  });

  const view: ReplaceKeyView = done !== null ? { kind: 'done', ...done } : { kind: 'form', value, refusal, busy: replace.isPending };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) {
          reset();
          replace.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="secondary">
          Replace key
        </Button>
      </DialogTrigger>
      <DialogContent title={`Replace the key for “${connection.name}”`}>
        <ReplaceKeyForm provider={connection.provider} name={connection.name} view={view} onChange={setValue} onSubmit={() => replace.mutate()} />
      </DialogContent>
    </Dialog>
  );
}
