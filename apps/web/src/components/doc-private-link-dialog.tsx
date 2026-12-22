'use client';

import { useState } from 'react';
import { Link2 } from 'lucide-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api } from '@/lib/api';
import { copyDocLink } from '@/lib/doc-link';
import { useSpaces } from '@/lib/queries';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import { Tooltip } from '@/components/ui/tooltip';

/**
 * Ticket #1482 — copying the link of a document only you can open.
 *
 * A personal document's link 404s for everyone else, so a bare "Link copied" would be a small lie. This says so, and offers the
 * two honest ways forward: move the document to a shared space (then copy the link), or copy it anyway (it still works for you).
 *
 * The move is the one-way, visibility-changing one of ticket #768 — the reverse is a fork with no sync, not an undo — so this
 * dialog doubles as its confirmation and carries the ADR's wording verbatim (docs/architecture/personal-space.md).
 */
export function PrivateDocLinkDialog({
  ws,
  docId,
  title,
  onClose,
}: {
  ws: string;
  docId: string;
  title: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const spaces = useSpaces(ws);
  const shared = (spaces.data ?? []).filter((s) => !s.personal);
  const [target, setTarget] = useState('');
  const chosen = target || shared[0]?.id || '';

  const move = useMutation({
    mutationFn: async (spaceId: string) => {
      const { error } = await api.POST('/api/v1/workspaces/{ws}/documents/{doc}/move', {
        params: { path: { ws, doc: docId } },
        body: { space_id: spaceId } as never,
      } as never);
      if (error) throw error;
    },
    onSuccess: async () => {
      // Both ends of the move list this document (personal list loses it, the target gains it), and an open document page
      // reads its space from this key — prefix invalidation catches all three, as personal-section's own move does.
      void qc.invalidateQueries({ queryKey: ['space-docs', ws] });
      void qc.invalidateQueries({ queryKey: ['space-doc', ws, docId] });
      if (await copyDocLink(ws, docId)) toast.success('Moved to a shared space. Link copied');
      onClose();
    },
    onError: () => toast.error('Could not move document'),
  });

  const copyAnyway = async () => {
    if (await copyDocLink(ws, docId)) toast.success('Link copied. Only you can open it');
    onClose();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent title="Only you can open this link" className="max-w-md">
        <div data-testid="private-doc-link" className="flex flex-col gap-3">
          <p className="m-0 text-reading text-muted">
            “{title || 'Untitled'}” is in your Personal space, so anyone else who opens its link is told the page doesn’t exist. Move
            it to a shared space to send the link to someone.
          </p>
          {shared.length > 0 ? (
            <>
              <label className="flex flex-col gap-1 text-label text-muted">
                Shared space
                <Select
                  size="sm"
                  value={chosen}
                  onChange={(e) => setTarget(e.target.value)}
                  aria-label="Move to shared space"
                >
                  {shared.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </Select>
              </label>
              <p className="m-0 text-label text-muted">
                This will be visible to the workspace — you can copy it back later, but it won’t stay in sync.
              </p>
            </>
          ) : (
            <p className="m-0 text-label text-muted">There’s no shared space to move it to yet.</p>
          )}
          <div className="mt-1 flex flex-wrap justify-end gap-2">
            <Button variant="secondary" size="sm" onClick={onClose}>
              Cancel
            </Button>
            <Button variant="secondary" size="sm" onClick={() => void copyAnyway()}>
              Copy link anyway
            </Button>
            {shared.length > 0 && (
              <Button variant="primary" size="sm" disabled={!chosen || move.isPending} onClick={() => move.mutate(chosen)}>
                Move and copy link
              </Button>
            )}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The chain button by a document's title (the document twin of `CopyLinkButton` on a record, ticket #197). In a shared space it
 * copies; in a personal one it opens `PrivateDocLinkDialog` instead of claiming a link that only works for you will work.
 * Until the spaces list has loaded we cannot tell which it is, so the button waits rather than guess.
 */
export function DocCopyLinkButton({ ws, docId, spaceId, title }: { ws: string; docId: string; spaceId: string; title: string }) {
  const spaces = useSpaces(ws);
  const [asking, setAsking] = useState(false);
  const space = spaces.data?.find((s) => s.id === spaceId);
  const copy = async () => {
    if (space?.personal) {
      setAsking(true);
      return;
    }
    if (await copyDocLink(ws, docId)) toast.success('Link copied');
  };
  return (
    <>
      <Tooltip label="Copy link">
        <button
          type="button"
          aria-label="Copy link to this document"
          disabled={!space}
          onClick={() => void copy()}
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-50"
        >
          <Link2 className="h-4 w-4" />
        </button>
      </Tooltip>
      {asking && <PrivateDocLinkDialog ws={ws} docId={docId} title={title} onClose={() => setAsking(false)} />}
    </>
  );
}
