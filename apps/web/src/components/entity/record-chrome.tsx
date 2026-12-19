'use client';

import { useRouter } from 'next/navigation';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { toast } from 'sonner';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Copy, CopyPlus, Eye, FolderInput, History, LayoutTemplate, Link2, MoreHorizontal, PenLine, SlidersHorizontal, Star, Trash2, Plus } from 'lucide-react';
import { RequestSignaturesDialog } from '@/components/sign/request-dialog';
import { announceTrashed, requestTrash } from '@/lib/trash-record';
import { api } from '@/lib/api';
import { recordHref } from '@/lib/records';
import { backOrParent } from '@/lib/nav-trail';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTrigger } from '@/components/ui/dialog';
import { Select } from '@/components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { AddFieldDialog } from '@/components/table-view/add-field-dialog';
import { FieldsMenu } from '@/components/views/fields-menu';
import type { Field } from '@/components/table-view/use-table-data';
import { useFavorites } from '@/components/sidebar';
import { CopyToDialog } from './copy-to-dialog';
import { RecordHistoryDialog } from './record-history';
import { SaveAsTemplateDialog } from '@/components/record-templates/save-as-template-dialog';
import { useWatchers } from './panels';
import { AUDIT_TYPES } from './entity-field-utils';
import { useSetFieldConfig } from './field-controls';
import { Tooltip } from '@/components/ui/tooltip';
import { EmptyState } from '@/components/ui/empty-state';

/**
 * One uniform header icon-button (#197) — every control in the record header's
 * right-side cluster (Star, Fields, Actions, Copy link, and the split-panel
 * Collapse/Maximize/Close) shares this so they line up as equal-weight squares
 * with a consistent hover background. Wrap it in `<Tooltip>` (#807) — never a native `title=`.
 */
export const HEADER_ICON_BTN =
  'inline-flex h-7 w-7 shrink-0 items-center justify-center rounded text-muted transition-colors hover:bg-hover hover:text-ink';

/** A record identity as `recordHref` needs it — the fields `CopyLinkButton`/
 *  `RecordActions` already have in scope, never a second fetch. */
type RecordIdentity = { id: string; title?: string | null; number?: number | null };

/**
 * Copy the current record's URL — the single source of truth reused by the
 * always-visible header chain button and the "Copy link" menu item (#197).
 *
 * #772 — this used to be `navigator.clipboard.writeText(window.location.href)`,
 * which copies the ADDRESS BAR rather than a link built from the record. That
 * is only correct when the address bar already names the record, and it does
 * not always: split-screen-host.tsx renders a record in a pane beside a LIST
 * (a database view, My Work, search results) without ever pushing a record
 * URL, so copying from a record opened that way copied the LIST's link
 * instead. Building the URL from `recordHref` — the same pretty-URL helper
 * every other record link in the app already uses (MN-087) — is correct
 * regardless of which URL happens to be in the address bar.
 */
async function copyRecordLink(ws: string, db: string, rec: RecordIdentity) {
  try {
    await navigator.clipboard.writeText(`${window.location.origin}${recordHref(ws, db, rec)}`);
    toast.success('Link copied');
  } catch {
    toast.error('Could not copy link');
  }
}

/** Always-visible copy-link (chain) button sitting by the record title (#197) —
 * one click puts the shareable record URL on the clipboard. */
export function CopyLinkButton({ ws, db, rec }: { ws: string; db: string; rec: RecordIdentity }) {
  return (
    <Tooltip label="Copy link">
      <button
        type="button"
        aria-label="Copy link to this item"
        onClick={() => void copyRecordLink(ws, db, rec)}
        className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink"
      >
        <Link2 className="h-4 w-4" />
      </button>
    </Tooltip>
  );
}

export function HiddenFieldRow({ ws, db, field }: { ws: string; db: string; field: Field }) {
  const setConfig = useSetFieldConfig(ws, db);
  // Clear every reason it could be hidden: an explicit hide, hide-when-empty, or
  // the audit-field default (MN-126, which keys off entity_hidden !== false).
  const reveal = () =>
    setConfig.mutate({ fieldId: field.id, config: { entity_hidden: false, hide_when_empty: false } });
  const reason =
    field.config?.['entity_hidden'] === true || AUDIT_TYPES.has(field.type) ? '' : ' (empty)';
  return (
    <div className="flex min-h-7 items-center justify-between py-0.5">
      <span className="truncate text-label text-faint" title={field.displayName}>
        {field.displayName}
        {reason}
      </span>
      <button className="text-label text-info underline-offset-2 hover:underline" onClick={reveal}>
        Show
      </button>
    </div>
  );
}

/** "+ Add a field" — schema growth from the record page (creates a NEW field). */
export function AddFieldRow({ ws, db }: { ws: string; db: string }) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <button className="flex items-center gap-1.5 py-1 text-label text-faint hover:text-ink">
          <Plus className="h-3.5 w-3.5" /> New field
        </button>
      </DialogTrigger>
      {open && <AddFieldDialog ws={ws} db={db} onDone={() => setOpen(false)} />}
    </Dialog>
  );
}

/** The favourite state + toggle of one record, shared by the header button and the ⋯ menu item (#996) so the two
 *  cannot disagree about whether a record is starred. */
function useStarred(ws: string, rec: string) {
  const qc = useQueryClient();
  const favorites = useFavorites(ws);
  const starred = (favorites.data ?? []).some((f) => f.target_type === 'record' && f.target_id === rec);
  const toggle = useMutation({
    mutationFn: async () => {
      if (starred) {
        const { error } = await api.DELETE('/api/v1/workspaces/{ws}/favorites/{type}/{id}', {
          params: { path: { ws, type: 'record', id: rec } },
        } as never);
        if (error) throw error;
      } else {
        const { error } = await api.POST('/api/v1/workspaces/{ws}/favorites', {
          params: { path: { ws } },
          body: { target_type: 'record', target_id: rec } as never,
        } as never);
        if (error) throw error;
      }
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['favorites', ws] }),
  });
  return { starred, toggle };
}

/** Star toggle in the header — adds/removes this record from the sidebar Favorites (MN-075). */
export function StarButton({ ws, rec }: { ws: string; rec: string }) {
  const { starred, toggle } = useStarred(ws, rec);
  return (
    <Tooltip label={starred ? 'Unstar' : 'Star'}>
      <button
        onClick={() => toggle.mutate()}
        aria-label={starred ? 'Unstar' : 'Star'}
        className={HEADER_ICON_BTN}
      >
        <Star className={cn('h-4 w-4', starred && 'fill-primary-text text-primary-text')} />
      </button>
    </Tooltip>
  );
}

/** #996 — Star as a ⋯ menu item, for the peek header that no longer carries the button. */
export function StarMenuItem({ ws, rec }: { ws: string; rec: string }) {
  const { starred, toggle } = useStarred(ws, rec);
  return (
    <DropdownMenuItem onSelect={() => toggle.mutate()}>
      <Star className={cn('mr-2 h-3.5 w-3.5', starred && 'fill-primary-text text-primary-text')} />{' '}
      {starred ? 'Unstar' : 'Star'}
    </DropdownMenuItem>
  );
}

/** #996 — Watch as a ⋯ menu item (the same `useWatchers` the header button uses). */
export function WatchMenuItem({ ws, db, rec }: { ws: string; db: string; rec: string }) {
  const { query, toggle } = useWatchers(ws, db, rec);
  const watching = query.data?.watching ?? false;
  return (
    <DropdownMenuItem disabled={toggle.isPending} onSelect={() => toggle.mutate(!watching)}>
      <Eye className={cn('mr-2 h-3.5 w-3.5', watching && 'text-primary-text')} /> {watching ? 'Unwatch' : 'Watch'}
    </DropdownMenuItem>
  );
}

/** #780 — a header-level Watch toggle, matching the design artifact's header
 * icon cluster. Reuses `useWatchers` (panels.tsx), previously only called
 * from the About tab — same fetch/mutation, not a second implementation. */
export function WatchButton({ ws, db, rec }: { ws: string; db: string; rec: string }) {
  const { query, toggle } = useWatchers(ws, db, rec);
  const watching = query.data?.watching ?? false;
  return (
    <Tooltip label={watching ? 'Unwatch' : 'Watch'}>
      <button
        onClick={() => toggle.mutate(!watching)}
        disabled={toggle.isPending}
        aria-label={watching ? 'Unwatch' : 'Watch'}
        className={HEADER_ICON_BTN}
      >
        <Eye className={cn('h-4 w-4', watching && 'text-primary-text')} />
      </button>
    </Tooltip>
  );
}

/** Header Actions menu: duplicate, copy link, delete (MN-074), delegate to agent (#44). */
export function RecordActions({
  ws,
  db,
  dbName,
  rec,
  recTitle,
  recNumber,
  fields,
  readOnly,
  canCreate,
  isAdmin,
  onCustomizeFields,
  onGone,
  extraItems,
}: {
  /** #962 — what to do once this record no longer exists: a split panel closes itself. On the full page it is
   *  left unset and the one back rule runs, which steps BACK past the dead record rather than pushing onto a
   *  page that cannot show it. */
  onGone?: () => void;
  /** #996 — items a header that has dropped its own buttons (the peek) folds in at the top of "This item". */
  extraItems?: ReactNode;
  /** #936 — when given, the ⋯ menu offers "Customize fields…" (the header's sliders icon moved here). */
  onCustomizeFields?: () => void;
  ws: string;
  db: string;
  dbName: string;
  rec: string;
  /** #772 — for the pretty record URL (recordHref); undefined only while the
   *  record is still loading, in which case the id alone still resolves. */
  recTitle?: string | null;
  recNumber?: number | null;
  fields: Field[];
  readOnly: boolean;
  canCreate: boolean;
  /** #44: delegate-to-agent rides AgentsController's existing admin-only gate. */
  isAdmin: boolean;
}) {
  const router = useRouter();
  const qc = useQueryClient();

  const duplicate = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/duplicate',
        { params: { path: { ws, db, rec } } } as never,
      );
      if (error) throw error;
      return data as unknown as { id: string };
    },
    onSuccess: (r) => {
      toast.success('Record duplicated');
      void qc.invalidateQueries({ queryKey: ['records', ws, db] });
      router.push(`/w/${ws}/d/${db}/r/${r.id}`);
    },
    onError: () => toast.error('Could not duplicate'),
  });

  // #1275 — same shared delete + Undo toast as the table row (lib/trash-record.ts), so the panel is no
  // longer the one single-delete with no way back.
  const remove = useMutation({
    mutationFn: () => requestTrash(ws, db, rec),
    onSuccess: () => {
      announceTrashed({
        ws,
        db,
        rec,
        title: recTitle,
        onChanged: () => {
          void qc.invalidateQueries({ queryKey: ['records', ws, db] });
          void qc.invalidateQueries({ queryKey: ['record', ws, db] });
        },
      });
      if (onGone) onGone();
      else backOrParent(router, `/w/${ws}/d/${db}`);
      // Drop the deleted record's queries (don't refetch a 404); refresh the list.
      qc.removeQueries({ predicate: (query) => Array.isArray(query.queryKey) && query.queryKey.includes(rec) });
      void qc.invalidateQueries({ queryKey: ['records', ws, db] });
    },
    onError: () => toast.error('Could not delete. Nothing was moved to the trash.'),
  });

  const [delegateOpen, setDelegateOpen] = useState(false);
  const [copyToOpen, setCopyToOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [signOpen, setSignOpen] = useState(false);

  return (
    <>
      <DropdownMenu>
        {/* Tooltip OUTSIDE the trigger: a Radix `asChild` trigger must wrap the
            real button directly, or it clones a non-DOM component and the menu
            never opens. */}
        <Tooltip label="More actions">
          <DropdownMenuTrigger asChild>
            <button className={HEADER_ICON_BTN} aria-label="More actions">
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
        </Tooltip>
        <DropdownMenuContent align="end">
          {/* This record — everyday, non-destructive actions (#197). */}
          <DropdownMenuLabel>This item</DropdownMenuLabel>
          {extraItems}
          <DropdownMenuItem onSelect={() => void copyRecordLink(ws, db, { id: rec, title: recTitle, number: recNumber })}>
            <Copy className="mr-2 h-3.5 w-3.5" /> Copy link
          </DropdownMenuItem>
          {canCreate && (
            <DropdownMenuItem onSelect={() => duplicate.mutate()}>
              <CopyPlus className="mr-2 h-3.5 w-3.5" /> Duplicate
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setCopyToOpen(true)}>
            <FolderInput className="mr-2 h-3.5 w-3.5" /> Copy to…
          </DropdownMenuItem>
          {!readOnly && (
            <DropdownMenuItem onSelect={() => setTemplateOpen(true)}>
              <LayoutTemplate className="mr-2 h-3.5 w-3.5" /> Save as template
            </DropdownMenuItem>
          )}
          {/* Ticket #1440 - sending this record's terms to people for signature. A guest cannot (the API refuses them). */}
          {!readOnly && (
            <DropdownMenuItem onSelect={() => setSignOpen(true)}>
              <PenLine className="mr-2 h-3.5 w-3.5" /> Request signatures…
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onSelect={() => setHistoryOpen(true)}>
            <History className="mr-2 h-3.5 w-3.5" /> History
          </DropdownMenuItem>
          {/* #936 — the field-settings sliders left the header; it is a schema-editor power action. */}
          {onCustomizeFields && (
            <DropdownMenuItem onSelect={onCustomizeFields}>
              <SlidersHorizontal className="mr-2 h-3.5 w-3.5" /> Customize fields…
            </DropdownMenuItem>
          )}
          {isAdmin && (
            <DropdownMenuItem onSelect={() => setDelegateOpen(true)}>
              <Bot className="mr-2 h-3.5 w-3.5" /> Delegate to agent
            </DropdownMenuItem>
          )}
          {!readOnly && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-error/70">Danger</DropdownMenuLabel>
              <DropdownMenuItem
                className="text-error data-[highlighted]:bg-error/10"
                onSelect={() => remove.mutate()}
              >
                <Trash2 className="mr-2 h-3.5 w-3.5" /> Delete
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {isAdmin && <DelegateToAgentDialog ws={ws} db={db} rec={rec} open={delegateOpen} onOpenChange={setDelegateOpen} />}
      <CopyToDialog ws={ws} db={db} dbName={dbName} recordIds={[rec]} open={copyToOpen} onOpenChange={setCopyToOpen} />
      {signOpen && <RequestSignaturesDialog ws={ws} db={db} rec={rec} recTitle={recTitle ?? null} open={signOpen} onOpenChange={setSignOpen} />}
      <SaveAsTemplateDialog
        ws={ws}
        db={db}
        rec={rec}
        defaultName={recTitle?.trim() || ''}
        open={templateOpen}
        onOpenChange={setTemplateOpen}
      />
      <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
        {historyOpen && (
          <RecordHistoryDialog
            ws={ws}
            db={db}
            rec={rec}
            fields={fields}
            readOnly={readOnly}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </Dialog>
    </>
  );
}

interface AgentOption {
  id: string;
  title: string;
}

/**
 * "Delegate to agent" (#44) — the record-side half of the integrations-
 * directory flagship card (the settings-side half is
 * `/settings/integrations/delegate-agent/page.tsx`). Deliberately minimal: a
 * plain `<select>` of enabled agents (there are rarely more than a handful)
 * and one button — the feature is the delegate call + the comment it posts
 * back, not the picker.
 */
function DelegateToAgentDialog({
  ws,
  db,
  rec,
  open,
  onOpenChange,
}: {
  ws: string;
  db: string;
  rec: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState('');

  const pack = useQuery({
    queryKey: ['agents-pack', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/agents', {
        params: { path: { ws } },
      } as never);
      if (error) throw error;
      return data as unknown as { exists: boolean; id?: string };
    },
    enabled: open,
  });
  const agentsDbId = pack.data?.exists ? pack.data.id : undefined;

  const agents = useQuery({
    queryKey: ['delegate-agent-options', ws, agentsDbId],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}/records', {
        params: { path: { ws, db: agentsDbId! }, query: { limit: 100 } },
      } as never);
      if (error) throw error;
      const rows = (data as unknown as { data: Array<{ id: string; title: string; values: Record<string, unknown> }> }).data;
      return rows.filter((r) => r.values['enabled'] === true).map((r): AgentOption => ({ id: r.id, title: r.title }));
    },
    enabled: open && Boolean(agentsDbId),
  });

  const delegate = useMutation({
    mutationFn: async () => {
      const { error } = await api.POST('/api/v1/workspaces/{ws}/agents/{agent}/delegate', {
        params: { path: { ws, agent: agentId } },
        body: { record_id: rec } as never,
      } as never);
      if (error) throw error;
    },
    onSuccess: () => {
      toast.success('Delegated — the outcome will post here as a comment');
      onOpenChange(false);
      setAgentId('');
      void qc.invalidateQueries({ queryKey: ['comments', ws, db, rec] });
    },
    onError: (error) => toast.error((error as { error?: { message?: string } })?.error?.message ?? 'Could not delegate'),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="Delegate to agent">
        <div className="flex flex-col gap-4">
          <p className="text-body text-muted">
            The agent runs with this record as its context, through the same tool catalog a manual run uses, and
            posts its outcome back here as a comment.
          </p>
          {!pack.data?.exists ? (
            <p className="text-body text-ink-secondary">
              Agents aren&apos;t enabled yet — enable them from{' '}
              <a href={`/w/${ws}/settings/integrations/delegate-agent`} className="text-primary-text underline">
                Integrations → Delegate to agent
              </a>
              , then create at least one enabled agent record.
            </p>
          ) : (agents.data ?? []).length === 0 ? (
            <EmptyState variant="list" className="px-0" title="No enabled agents yet — create one in the Agents database, or enable an existing one." />
          ) : (
            // #717 — was bare `rounded` (4px), the same token bypass #688
            // called "almost certainly an oversight"; now the shared
            // `--radius-control` token like every other migrated control.
            <Select
              size="sm"
              value={agentId}
              onChange={(e) => setAgentId(e.target.value)}
              autoFocus
            >
              <option value="" disabled>
                Choose an agent…
              </option>
              {(agents.data ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.title}
                </option>
              ))}
            </Select>
          )}
          <div className="flex justify-end gap-2">
            <DialogClose asChild>
              <Button type="button" variant="secondary">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="button"
              disabled={!agentId || delegate.isPending}
              onClick={() => delegate.mutate()}
            >
              {delegate.isPending ? 'Delegating…' : 'Delegate'}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** "Fields" popover: one place to toggle which fields show on the record (MN-074).
 * #175 — now the shared Fibery-parity Fields menu (search + toggle switch + field-
 * type icon). Field reordering on the record page lives on the field rows
 * themselves (per-zone drag, `entity_order`), so this picker stays visibility-only. */
export function FieldsPopover({
  ws,
  db,
  fields,
  open,
  onOpenChange,
  anchorOnly,
}: {
  ws: string;
  db: string;
  fields: Field[];
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  anchorOnly?: boolean;
}) {
  const setConfig = useSetFieldConfig(ws, db);
  return (
    <FieldsMenu
      fields={fields}
      isVisible={(f) => f.config?.['entity_hidden'] !== true}
      onToggle={(f, next) => setConfig.mutate({ fieldId: f.id, config: { entity_hidden: !next } })}
      triggerIcon={SlidersHorizontal}
      triggerLabel="Fields"
      iconOnly
      align="end"
      open={open}
      onOpenChange={onOpenChange}
      anchorOnly={anchorOnly}
    />
  );
}
