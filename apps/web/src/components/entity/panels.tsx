'use client';

import { RunWatchFeed } from '@/components/runners/run-watch';
import { useRecordRuns } from '@/lib/runners/watch-queries';
import { isLiveWake } from '@/lib/runners/run-watch';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { editingSpan } from '@/lib/audit-events';
import { useDateFormat } from '@/lib/preferences';
import { Bell, BellOff, Paperclip, Send, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import { api, API_URL } from '@/lib/api';
import { Avatar } from '@/components/ui/avatar';
import type { AgentAvatarValue } from '@/lib/runners/personality';
import { AgentMark } from '@/components/runners/agent-mark';
import { pickAvatar, useAgentAvatars } from '@/lib/runners/agent-avatars';
import { commentAuthorView } from './comment-author';
import { commentDraftKey, createFocusTracker, type CommentDraftStore } from './comment-draft';
import { SourceBadge } from './source-badge';
import { cn } from '@/lib/utils';
import { useTheme } from '@/lib/theme';
import { editorNonceOptions, useStyleNonce } from '@/lib/style-nonce';
import { EditorMantine } from './editor-mantine';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';
import type { BlockChange } from '@storyos/schemas/block-diff';
import { MentionScope, MentionSuggestionMenus, mentionSchema } from './mentions';
import { blockLines, describeScalarChange, resolveBlockChanges } from './activity-format';
import { useDatabase, useMembers } from '@/components/table-view/use-table-data';
import { EmptyState } from '@/components/ui/empty-state';
import { LIVE_POLL_MS, commentsQueryOptions } from './live-record-panels';

type Segment =
  | { type: 'text'; text: string }
  | { type: 'mention'; user_id: string }
  /** #record mention (#140): id is durable, database_id makes the chip navigable. */
  | { type: 'record'; record_id: string; database_id: string };

/**
 * New comments (#180) are authored in BlockNote and stored in this discriminated
 * shape — unambiguously distinct from the legacy `Segment[]` array so the reader
 * can pick the right renderer. `doc` is the BlockNote document JSON.
 */
interface BlocknoteBody {
  format: 'blocknote';
  doc: unknown[];
}

/** A comment body is EITHER the legacy segment array OR the new BlockNote shape. */
type CommentBody = Segment[] | BlocknoteBody;

function isBlocknoteBody(body: CommentBody): body is BlocknoteBody {
  return !Array.isArray(body) && (body as BlocknoteBody)?.format === 'blocknote';
}

/** True when a BlockNote doc carries no text/content — a single empty paragraph,
 *  as BlockNote always keeps at least one block. Keeps empty comments unpostable. */
function isDocEmpty(blocks: unknown[]): boolean {
  return blocks.every((b) => {
    const block = (b ?? {}) as { type?: string; content?: unknown; children?: unknown };
    // Any non-paragraph block (heading, list item, image, table…) is real content.
    if (block.type && block.type !== 'paragraph') return false;
    const content = block.content;
    const hasInline = Array.isArray(content)
      ? content.some((c) => {
          const node = c as { type?: string; text?: string };
          return node.type === 'text' ? (node.text ?? '').trim() !== '' : Boolean(node.type);
        })
      : typeof content === 'string'
        ? content.trim() !== ''
        : Boolean(content);
    const hasChildren = Array.isArray(block.children) && block.children.length > 0 && !isDocEmpty(block.children);
    return !hasInline && !hasChildren;
  });
}

/** Live-title record chip for a #mention in a comment — store the id, render the label. */
function CommentRecordChip({ ws, segment }: { ws: string; segment: { record_id: string; database_id: string } }) {
  const record = useQuery({
    queryKey: ['mention-record', ws, segment.database_id, segment.record_id],
    retry: false,
    staleTime: 60_000,
    queryFn: async () => {
      const { data, error, response } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}',
        { params: { path: { ws, db: segment.database_id, rec: segment.record_id } } },
      );
      if (error) {
        if (response.status === 404) return { deleted: true as const };
        throw error;
      }
      return data as unknown as { title: string };
    },
  });
  const deleted = record.data && 'deleted' in record.data;
  const title = record.data && 'title' in record.data ? record.data.title : '…';
  if (deleted) {
    return <span className="rounded bg-hover px-1 font-medium text-muted line-through">#deleted</span>;
  }
  return (
    <Link
      href={`/w/${ws}/d/${segment.database_id}/r/${segment.record_id}`}
      className="rounded bg-hover px-1 font-medium text-primary-text no-underline"
    >
      #{title || 'Untitled'}
    </Link>
  );
}

interface Comment {
  id: string;
  body: CommentBody;
  author: { id: string; name: string; image: string | null };
  created_at: string;
  edited_at: string | null;
  /**
   * #762 — WHO posted this comment, same vocabulary/columns as
   * ActivityEntry['source'] (#481/#541/#734, shared not re-invented). Null
   * for a comment posted before #734 shipped provenance capture — genuinely
   * not recorded, must render as "unknown source" via SourceBadge, never
   * silently folded into 'human'.
   */
  source: 'human' | 'agent' | 'automation' | 'mcp' | 'import' | null;
  agent_id: string | null;
  agent_name: string | null;
  /** Ticket #1525: the writing agent's picture. */
  avatar?: AgentAvatarValue | null;
}

/**
 * The comment composer — a BlockNote rich-text editor (#180). Rich text plus the
 * shared @/# mention menus and BlockNote's built-in `/` slash menu, identical to
 * the rich-text fields and the description editor. Factored out of CommentsPanel
 * (#76) so the feed view's inline per-card composer reuses the exact same posting
 * logic. `compact` collapses the Send button until the editor is focused or holds
 * a draft (expand-on-focus), for a footer-sized inline composer.
 *
 * On submit the BlockNote document is serialized to JSON and sent as
 * `{ format: 'blocknote', doc }` — the discriminated shape the server + reader
 * tell apart from legacy segment-array comments. Send via the button or
 * Cmd/Ctrl+Enter (plain Enter is a newline, as in any rich editor).
 */
export function CommentComposer({
  ws,
  db,
  rec,
  compact = false,
  onPosted,
  drafts,
}: {
  ws: string;
  db: string;
  rec: string;
  compact?: boolean;
  onPosted?: () => void;
  /** The record page's draft store (#1277): keeps a half-typed comment across the layout switch that remounts this component. */
  drafts?: CommentDraftStore;
}) {
  const qc = useQueryClient();
  const key = ['comments', ws, db, rec];
  const { resolved: theme } = useTheme();
  const [focused, setFocused] = useState(false);
  const [hasContent, setHasContent] = useState(false);
  // Bumped after a successful post to remount a fresh, empty editor (BlockNote has
  // no clean "reset to empty" — recreating via this dep is the reliable clear).
  const [resetKey, setResetKey] = useState(0);

  const draftKey = commentDraftKey(ws, db, rec);
  const nonce = useStyleNonce();
  const editor = useCreateBlockNote(
    { ...editorNonceOptions(nonce), schema: mentionSchema, initialContent: drafts?.get(draftKey) as never },
    [resetKey],
  );
  // A restored draft counts as content, so the compact composer's Send stays visible and the blur handler keeps it open.
  useEffect(() => {
    if (drafts?.get(draftKey)) setHasContent(true);
  }, [drafts, draftKey]);

  // #1277: this composer is remounted when the record page crosses 900px. If it holds keyboard focus as it goes, hand that to the
  // one that mounts next; a composer that did not hold focus hands nothing over, so focus is never stolen. Focus comes from the
  // focus/blur events, not `document.activeElement` (already <body> by cleanup time), and the teardown's own blur is told apart
  // from a user's by whether the box is hidden or already unmounted (see `createFocusTracker`).
  const [focusTracker] = useState(createFocusTracker);
  useLayoutEffect(() => {
    focusTracker.mount();
    return () => focusTracker.unmount(); // layout cleanup = the same synchronous commit that delivers the teardown blur
  }, [focusTracker]);
  useEffect(() => {
    return () => {
      if (focusTracker.holds) drafts?.handOffFocus(draftKey);
    };
  }, [drafts, draftKey, focusTracker]);
  useEffect(() => {
    if (!drafts?.takeFocusHandoff(draftKey)) return;
    // The crossing can remount the composer more than once in a row (observed: twice), and `focus()` lands a beat later, so a
    // focus that has been handed to us but has not arrived yet counts as held (else the next remount would not inherit it). If it
    // never arrives (the editor could not take it), give it up so a later unmount does not pass on focus nobody had.
    focusTracker.expectFocus();
    const last = editor.document[editor.document.length - 1];
    if (last) editor.setTextCursorPosition(last, 'end');
    editor.focus();
    const giveUp = setTimeout(() => {
      if (!editor.isFocused()) focusTracker.giveUp();
    }, 500);
    return () => clearTimeout(giveUp);
  }, [drafts, draftKey, editor, focusTracker]);

  const post = useMutation({
    mutationFn: async (body: BlocknoteBody) => {
      const { error } = await api.POST(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/comments',
        { params: { path: { ws, db, rec } }, body: { body: body as never } },
      );
      if (error) throw error;
    },
    onSuccess: () => {
      drafts?.set(draftKey, null);
      setHasContent(false);
      setFocused(false);
      setResetKey((k) => k + 1);
      void qc.invalidateQueries({ queryKey: key });
      void qc.invalidateQueries({ queryKey: ['activity', ws, db, rec] });
      onPosted?.();
    },
    onError: () => toast.error('Could not post the comment'),
  });

  function submit() {
    const doc = editor.document as unknown[];
    if (isDocEmpty(doc)) return;
    post.mutate({ format: 'blocknote', doc });
  }

  // A compact composer only shows the send button once there's something to act
  // on — focused, or a draft already started.
  const toolbarShown = !compact || focused || hasContent;

  return (
    <div className="flex items-start gap-2">
      <div
        className={cn(
          'flex-1 overflow-hidden rounded-[var(--radius-control)] border border-border-default bg-card',
          compact ? 'py-0.5' : 'py-1.5',
          '[&_.bn-editor]:bg-transparent [&_.bn-editor]:px-3 [&_.bn-editor]:py-0',
        )}
        // Cmd/Ctrl+Enter sends; plain Enter stays a newline in the rich editor.
        // Capture phase so it fires before ProseMirror handles the key.
        onKeyDownCapture={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault();
            submit();
          }
        }}
        onFocusCapture={() => {
          focusTracker.expectFocus();
          setFocused(true);
        }}
        onBlurCapture={(e) => {
          queueMicrotask(focusTracker.blur({ hidden: e.currentTarget.getClientRects().length === 0 }));
          if (!e.currentTarget.contains(e.relatedTarget as Node) && !hasContent) setFocused(false);
        }}
      >
        <MentionScope ws={ws}>
          <EditorMantine>
          <BlockNoteView
            /* #338: BlockNote mounts its own "/" menu unless this is off, and
               it wins over ours — so the reordered menu in MentionSuggestionMenus
               never rendered until this was set. Verified in the browser: group
               order stayed BlockNote's default with Emoji last at 22 of 23. */
            slashMenu={false}
            editor={editor}
            editable={!post.isPending}
            theme={theme}
            onChange={() => {
              const doc = editor.document as unknown[];
              setHasContent(!isDocEmpty(doc));
              drafts?.set(draftKey, isDocEmpty(doc) ? null : doc);
            }}
          >
            <MentionSuggestionMenus editor={editor as never} ws={ws} agents />
          </BlockNoteView>
          </EditorMantine>
        </MentionScope>
      </div>
      {toolbarShown && (
        // Ticket #1277 item 10: an icon-only button needs a name. `aria-label` is what the accessibility tree announces; the
        // tooltip is for a mouse user, who otherwise gets a bare paper plane.
        <Tooltip label="Send comment">
          <Button size="sm" onClick={submit} disabled={post.isPending} aria-label="Send comment">
            <Send className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

/**
 * A stored BlockNote comment (#180) rendered read-only — the same editor + shared
 * `mentionSchema` the composer uses, so @/# mention chips resolve identically, but
 * non-editable. Legacy segment comments never reach here; they keep the flat
 * renderer below.
 */
function CommentBlockNoteBody({ ws, doc }: { ws: string; doc: unknown[] }) {
  const { resolved: theme } = useTheme();
  const nonce = useStyleNonce();
  const editor = useCreateBlockNote({
    ...editorNonceOptions(nonce),
    schema: mentionSchema,
    initialContent: doc.length > 0 ? (doc as never) : undefined,
  });
  return (
    <div className="text-reading text-ink-secondary [&_.bn-editor]:bg-transparent [&_.bn-editor]:px-0 [&_.bn-editor]:py-0">
      <MentionScope ws={ws}>
        <EditorMantine><BlockNoteView editor={editor} editable={false} theme={theme} /></EditorMantine>
      </MentionScope>
    </div>
  );
}

export function CommentsPanel({
  ws,
  db,
  rec,
  members,
  currentUserId,
  isAdmin,
  drafts,
}: {
  ws: string;
  db: string;
  rec: string;
  members: Array<{ id: string; name: string }>;
  currentUserId: string;
  isAdmin: boolean;
  drafts?: CommentDraftStore;
}) {
  const qc = useQueryClient();
  const fmt = useDateFormat();
  const agentAvatars = useAgentAvatars(ws);
  const key = ['comments', ws, db, rec];
  const memberNames = useMemo(() => new Map(members.map((m) => [m.id, m.name])), [members]);

  // Ticket #1380: the shared comments query, re-read every few seconds, so a comment an agent or the API posts appears here by itself.
  const comments = useQuery({
    ...commentsQueryOptions(ws, db, rec),
    queryFn: async () => (await commentsQueryOptions(ws, db, rec).queryFn()) as unknown as Comment[],
  });

  // #269 — a notification links to /r/{rec}?comment={id}; once the thread loads,
  // scroll that comment into view and flash a highlight so it's obvious which
  // one the email/inbox pointed at. A missing/stale id just no-ops (opens thread).
  const searchParams = useSearchParams();
  const targetCommentId = searchParams.get('comment');
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  const scrolledForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!targetCommentId || !comments.data) return;
    if (scrolledForRef.current === targetCommentId) return;
    if (!comments.data.some((c) => c.id === targetCommentId)) return;
    scrolledForRef.current = targetCommentId;
    const el = document.getElementById(`comment-${targetCommentId}`);
    if (!el) return;
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    setHighlightedId(targetCommentId);
    const timer = setTimeout(() => setHighlightedId(null), 2200);
    return () => clearTimeout(timer);
  }, [targetCommentId, comments.data]);

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await api.DELETE(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/comments/{comment}',
        { params: { path: { ws, db, rec, comment: id } } },
      );
      if (error) throw error;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });

  return (
    <div className="flex flex-col gap-3">
      {/* Ticket #1277 item 10: a thread that LOADED with nothing in it says so. Not while it loads and not when it failed to load: an empty
          line there would claim "no comments" about a thread nobody has read (the Activity list below has the same line, variant list). */}
      {comments.isSuccess && comments.data.length === 0 && <EmptyState variant="list" title="No comments yet." className="px-0" />}
      {(comments.data ?? []).map((comment) => (
        <div
          key={comment.id}
          id={`comment-${comment.id}`}
          className={cn(
            'group rounded-[var(--radius-card)] border border-border-default bg-card p-3 transition-shadow duration-500',
            highlightedId === comment.id && 'ring-2 ring-info',
          )}
        >
          <div className="mb-1 flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-label font-medium text-ink">
              {(() => {
                // Ticket #1214 AC4 — an agent-posted comment shows the AGENT, not its manager.
                const who = commentAuthorView(comment);
                return who.kind === 'agent' ? (
                  <>
                    <AgentMark name={who.name} avatar={pickAvatar(who.avatar, agentAvatars, who.agentId)} size="xs" fallbackShape="squircle" />
                    {who.name}
                  </>
                ) : (
                  <>
                    <Avatar userId={who.userId} name={who.name} image={who.image} size={20} />
                    {who.name}
                  </>
                );
              })()}
              {/* #762 — same SourceBadge ActivityPanel already uses (line ~451
                  below), so an agent/automation/MCP-authored comment reads
                  differently from a human one at a glance instead of the two
                  rendering byte-identical. */}
              <SourceBadge source={comment.source} agentName={comment.agent_name} />
            </span>
            <span className="flex items-center gap-2 text-meta text-muted">
              {fmt.dateTime(comment.created_at)}
              {(comment.author.id === currentUserId || isAdmin) && (
                <button
                  className="opacity-0 hover:text-error group-hover:opacity-100"
                  onClick={() => remove.mutate(comment.id)}
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              )}
            </span>
          </div>
          {/* #180: new comments are BlockNote docs; legacy comments keep the flat
              segment renderer untouched. The stored shape decides which path runs. */}
          {isBlocknoteBody(comment.body) ? (
            <CommentBlockNoteBody ws={ws} doc={comment.body.doc} />
          ) : (
            <p className="text-reading text-ink-secondary">
              {comment.body.map((segment, i) =>
                segment.type === 'text' ? (
                  <span key={i}>{segment.text}</span>
                ) : segment.type === 'record' ? (
                  <CommentRecordChip key={i} ws={ws} segment={segment} />
                ) : (
                  <span key={i} className="rounded bg-hover px-1 font-medium text-ink">
                    @{memberNames.get(segment.user_id) ?? 'unknown'}
                  </span>
                ),
              )}
            </p>
          )}
        </div>
      ))}

      {/* Keyed by record: an in-place record switch must remount the composer (new editor, that record's own draft), never carry A's
          text into B's Send. */}
      <CommentComposer key={commentDraftKey(ws, db, rec)} ws={ws} db={db} rec={rec} drafts={drafts} />
    </div>
  );
}

interface ActivityEntry {
  id: string;
  type: string;
  actor: { id: string; name: string } | null;
  payload: Record<string, unknown>;
  // #796 — `blocks` is only ever present for a rich_text field's change:
  // activity.service.ts's own diff carries it alongside from/to specifically
  // because those are raw BlockNote blocks, not a scalar `fmt()` can render.
  changes?: Array<{ field: string; from: unknown; to: unknown; blocks?: BlockChange[] }>;
  created_at: string;
  // #481/#496 — WHO made the write (`actor`) and WHAT kind of thing made it
  // (`source`). null means genuinely not captured (every row written before
  // #481 shipped, or an insert site its enumeration missed) — rendered as its
  // own explicit "source not recorded" badge below, never silently folded
  // into 'human'. That silent fold is the single most likely way to get this
  // wrong, per #481's own acceptance criteria.
  source: 'human' | 'agent' | 'automation' | 'mcp' | 'import' | null;
  /**
   * The agent's name, when the API says which agent made the write (ticket #1206's tooltip: "Made by Triage Bot, an agent..."). A COMMENT
   * carries it today; the activity-events endpoint does not return it yet, so an event badge falls back to the general sentence until it does.
   */
  agent_name?: string | null;
}

const EVENT_LABELS: Record<string, string> = {
  'record.created': 'created this record',
  'record.deleted': 'moved this record to trash',
  'record.restored': 'restored this record',
  'relation.linked': 'linked',
  'relation.unlinked': 'unlinked',
  'comment.created': 'commented',
  'document.edited': 'edited the description',
  'attachment.added': 'added an attachment',
  // Ticket #1498: shown on the record the run was working on.
  'agent_run.stopped': 'stopped an agent run on this record',
};

export function ActivityPanel({ ws, db, rec }: { ws: string; db: string; rec: string }) {
  const dates = useDateFormat();
  // "No activity yet." waits for BOTH answers: the events and the agent runs (the live block is activity too), so it never flashes before the run block arrives.
  const runs = useRecordRuns(ws, rec);
  const hasRuns = (runs.data?.data ?? []).some((w) => isLiveWake(w) || w.run_id);
  const activity = useQuery({
    queryKey: ['activity', ws, db, rec],
    queryFn: async () => {
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/activity',
        { params: { path: { ws, db, rec } } },
      );
      if (error) throw error;
      return (data as unknown as { data: ActivityEntry[] }).data;
    },
    // Ticket #1380: a change or comment someone else makes shows in this list without a reload.
    refetchInterval: LIVE_POLL_MS,
  });

  // #806 — resolve by FIELD TYPE. The change carries the field's display name; the
  // database's own field list (already cached by the record page) gives its type,
  // and the workspace members give names for the user-id types. Removed members
  // fall back to the label record-history.tsx already uses.
  const database = useDatabase(ws, db);
  const members = useMembers(ws, true);
  const typeByName = useMemo(
    () => new Map((database.data?.fields ?? []).map((f) => [f.displayName, f.type])),
    [database.data],
  );
  const nameById = useMemo(
    () => new Map((members.data ?? []).map((m) => [m.user.id, m.user.name])),
    [members.data],
  );
  const fieldTypeFor = (fieldName: string) => (fieldName === 'Name' ? 'title' : typeByName.get(fieldName));

  return (
    <div className="flex flex-col gap-2">
      {/* Ticket #1499: an agent working on this record, live, and its recent runs folded. Nothing when no agent has. */}
      <RunWatchFeed ws={ws} rec={rec} />
      {(activity.data ?? []).map((event) => (
        <div key={event.id} className="flex items-baseline gap-2 text-label">
          <span className="whitespace-nowrap text-muted">
            {dates.dateTime(event.created_at)}
          </span>
          <span className="text-ink-secondary">
            <span className="font-medium text-ink">{event.actor?.name ?? 'Someone'}</span>{' '}
            <SourceBadge source={event.source} agentName={event.agent_name} inlineName />{' '}
            {event.type === 'record.updated' && event.changes ? (
              <>
                {event.changes.map((change, i) => (
                  <span key={i}>
                    {i > 0 && '; '}
                    {(() => {
                      const fieldLabel = <span className="font-medium">{change.field}</span>;
                      // #829 — a rich_text change is shown as a block diff whether or not the
                      // row carries `blocks`: rows written before #796 hold only the raw
                      // from/to, which are still the full block arrays, so the diff is
                      // recomputed (`resolveBlockChanges`) instead of falling to the scalar
                      // formatter, which printed "[object Object]" for each block.
                      const blocks = resolveBlockChanges(change, typeByName.get(change.field));
                      if (!blocks) {
                        // Ticket #1277 item 8: an empty side is not a value to print. Set / cleared / changed.
                        const line = describeScalarChange(change, fieldTypeFor(change.field), (id) => nameById.get(id), dates);
                        if (line.kind === 'set') return <>set {fieldLabel} to {line.to}</>;
                        if (line.kind === 'cleared') return <>cleared {fieldLabel} (was {line.from})</>;
                        return (
                          <>
                            changed {fieldLabel}: {line.from} → {line.to}
                          </>
                        );
                      }
                      const lines = blockLines(blocks);
                      if (lines.length === 0) {
                        return (
                          <>
                            changed {fieldLabel}: <span className="text-muted">(rich text edited, no visible change)</span>
                          </>
                        );
                      }
                      // FORWARD direction (diffBlocks(prev, next)), the mirror of
                      // record-history.tsx's restore preview: 'added' is new content,
                      // 'removed' is gone, 'changed' is before → after.
                      return (
                        <>
                          changed {fieldLabel}:{' '}
                          {lines.map((l, j) => (
                        <span key={j}>
                          {j > 0 && ', '}
                          {l.kind === 'added' && <>+ {l.text}</>}
                          {l.kind === 'removed' && <span className="text-muted line-through">− {l.text}</span>}
                          {l.kind === 'changed' && (
                            <>
                              {l.from} → {l.to}
                            </>
                          )}
                          {l.kind === 'formatting' && (
                            <span className="text-muted">
                              formatting changed in {l.count} block{l.count === 1 ? '' : 's'}
                            </span>
                          )}
                        </span>
                          ))}
                        </>
                      );
                    })()}
                  </span>
                ))}
              </>
            ) : event.type.startsWith('relation.') ? (
              <>
                {EVENT_LABELS[event.type]}{' '}
                <span className="font-medium">
                  {(event.payload.other as { title?: string })?.title ?? 'a record'}
                </span>
              </>
            ) : event.type === 'document.edited' ? (
              <>
                {EVENT_LABELS[event.type]}
                {/* Ticket #1524: one sitting is one entry; with several saves it says how many and when, in the reader's own time. */}
                {(() => {
                  const span = editingSpan(event.payload, dates);
                  return span ? <span className="text-muted"> · {span}</span> : null;
                })()}
              </>
            ) : (
              (EVENT_LABELS[event.type] ?? event.type)
            )}
          </span>
        </div>
      ))}
      {activity.isSuccess && !runs.isPending && activity.data.length === 0 && !hasRuns && <EmptyState variant="list" title="No activity yet." />}
    </div>
  );
}

interface Backlink {
  id: string;
  title: string;
  number: number | null;
  database_id: string;
  database_name: string;
}

/** #513 — the paged shape #512 shipped: total is the TRUE count, not the
 *  length of any one page; has_more/next_cursor follow the same keyset
 *  convention inbox-panel.tsx already uses for notifications. */
interface BacklinksPage {
  data: Backlink[];
  total: number;
  has_more: boolean;
  next_cursor: string | null;
}

/**
 * "Mentioned in" (MN-205): the records whose document #-mentions this one. A one-way
 * mention is half a relation — this is the other half, so you can traverse back. The
 * list is permission-scoped server-side (a title you can't open never appears here).
 *
 * #513 — #512 paged the endpoint (it silently truncated at 100 with no total and
 * no way to reach the rest). Mirrors inbox-panel.tsx's useInfiniteQuery +
 * "Load more" pattern for the same {data, next_cursor} cursor shape, rather than
 * inventing a second pagination convention.
 */
export function MentionedIn({ ws, db, rec }: { ws: string; db: string; rec: string }) {
  const backlinks = useInfiniteQuery({
    queryKey: ['backlinks', ws, db, rec],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam }) => {
      const query: Record<string, string> = {};
      if (pageParam) query.cursor = pageParam;
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/backlinks',
        { params: { path: { ws, db, rec }, query } } as never,
      );
      if (error) throw error;
      return data as unknown as BacklinksPage;
    },
    getNextPageParam: (last) => last.next_cursor ?? undefined,
  });

  const pages = backlinks.data?.pages ?? [];
  const items = pages.flatMap((p) => p.data);
  // #513 — MUST KEEP WORKING: zero backlinks (or the query not yet resolved)
  // renders nothing at all, not an empty heading with a zero.
  if (items.length === 0) return null;
  const total = pages[0]!.total;
  // #484 — display-only grouping over whatever pages are already loaded; the
  // server's rows/order/permission-scoping are untouched, so a group's count
  // is only ever "how many of the loaded rows", not a second source of truth
  // for the database's real total (that's the panel-wide `total` above, and
  // it stays keyed to the endpoint's own count either way). Groups keep the
  // order their database first appears in `items`, not re-sorted.
  const groups: { databaseId: string; databaseName: string; items: Backlink[] }[] = [];
  const groupByDbId = new Map<string, (typeof groups)[number]>();
  for (const item of items) {
    let group = groupByDbId.get(item.database_id);
    if (!group) {
      group = { databaseId: item.database_id, databaseName: item.database_name, items: [] };
      groupByDbId.set(item.database_id, group);
      groups.push(group);
    }
    group.items.push(item);
  }

  return (
    <div className="mt-6">
      <h2 className="mb-2 text-label font-medium uppercase tracking-wider text-muted">
        Mentioned in{' '}
        {/* #513 — the TRUE total from the server, not items.length (which is
            only how many pages have been loaded so far). */}
        {/* #669 — counts STAY faint, here and on the group headers below. A number
            beside a label you can already read is #326's textbook decorative
            case, and it is the same call #665 made for the sidebar's three
            counts. The header next to it moved; the count did not, so the pair
            keeps its label-then-count reading. Not an oversight. */}
        <span className="normal-case tracking-normal text-faint">({total})</span>
      </h2>
      <div className="flex flex-col gap-3">
        {groups.map((group) => (
          <div key={group.databaseId}>
            <p className="mb-1 text-meta font-medium text-muted">
              {group.databaseName} <span className="text-faint">({group.items.length})</span>
            </p>
            <ul className="flex flex-col gap-1">
              {group.items.map((b) => (
                <li key={b.id}>
                  <Link
                    href={`/w/${ws}/d/${b.database_id}/r/${b.id}`}
                    className="flex items-baseline gap-2 rounded px-2 py-1 text-body hover:bg-hover"
                  >
                    <span className="truncate text-ink">{b.title || 'Untitled'}</span>
                    <span className="shrink-0 text-meta text-muted">{b.database_name}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      {backlinks.hasNextPage && (
        <button
          type="button"
          onClick={() => backlinks.fetchNextPage()}
          disabled={backlinks.isFetchingNextPage}
          className="w-full py-2 text-center text-label text-muted hover:bg-hover disabled:opacity-50"
        >
          {backlinks.isFetchingNextPage ? 'Loading…' : 'Load more'}
        </button>
      )}
    </div>
  );
}

interface WatchersResponse {
  watching: boolean;
  /** User ids only (#236's API shape) — resolved to name/image via `members`. */
  watchers: string[];
}

/** #780 — exported so the header's Watch button and the status strip's
 * "N watching" chip can share this fetch/mutation rather than each
 * defining their own; the About panel below was its only caller before. */
export function useWatchers(ws: string, db: string, rec: string) {
  const qc = useQueryClient();
  const key = ['watchers', ws, db, rec];
  const query = useQuery({
    queryKey: key,
    // #780 regression fix — `rec` must be the resolved record id: neither the
    // controller (`records.controller.ts`'s `:rec/watchers`/`:rec/watch`) nor
    // the service (`RecordsService.watch`/`listWatchers`) resolves a pretty
    // slug to a uuid the way the main record GET does, so a slug here 500s on
    // every poll. `enabled` guards the callers that call this before their own
    // resolved id exists yet (record-detail.tsx's pre-fetch, above its early
    // returns) rather than ever firing with the raw route param.
    enabled: rec.length > 0,
    queryFn: async () => {
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/watchers',
        { params: { path: { ws, db, rec } } },
      );
      if (error) throw error;
      return data as unknown as WatchersResponse;
    },
  });
  const toggle = useMutation({
    mutationFn: async (watching: boolean) => {
      if (watching) {
        const { error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/watch', {
          params: { path: { ws, db, rec } },
        });
        if (error) throw error;
      } else {
        const { error } = await api.DELETE('/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/watch', {
          params: { path: { ws, db, rec } },
        });
        if (error) throw error;
      }
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });
  return { query, toggle };
}

/**
 * #740 AC2 — the "About" tab: watchers, "Mentioned in" (unchanged, just moved
 * off the main column into here), and a Details block of record metadata that
 * previously had nowhere to live. Version count is intentionally NOT here —
 * the version-history initiative (docs/architecture/version-history.md) has
 * no count endpoint yet, and adding one is out of this ticket's decided AC.
 */
export function AboutPanel({
  ws,
  db,
  rec,
  members,
  databaseName,
  spaceName,
  recordHandle,
  createdAt,
  updatedAt,
  myAccess,
}: {
  ws: string;
  db: string;
  rec: string;
  members: Array<{ id: string; name: string; image: string | null }>;
  databaseName: string;
  spaceName?: string;
  /** `ISSUE-5201` or `#17` (lib/records.ts recordHandle), null when the record has no number yet. */
  recordHandle: string | null;
  createdAt: string;
  updatedAt: string;
  myAccess?: string;
}) {
  const fmt = useDateFormat();
  const { query, toggle } = useWatchers(ws, db, rec);
  const memberById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  const watching = query.data?.watching ?? false;
  const watcherIds = query.data?.watchers ?? [];

  return (
    <div className="flex flex-col gap-5">
      <section>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="text-label font-medium uppercase tracking-wider text-muted">Watchers</h3>
          <button
            type="button"
            onClick={() => toggle.mutate(!watching)}
            disabled={toggle.isPending}
            className="flex items-center gap-1 text-label text-info hover:underline disabled:opacity-50"
          >
            {watching ? <BellOff className="h-3.5 w-3.5" /> : <Bell className="h-3.5 w-3.5" />}
            {watching ? 'Stop watching' : 'Watch'}
          </button>
        </div>
        <div className="flex flex-wrap gap-2">
          {watcherIds.length === 0 && <EmptyState variant="list" title="Nobody is watching this item." className="px-0" />}
          {watcherIds.map((id) => {
            const m = memberById.get(id);
            return (
              <span
                key={id}
                className="flex items-center gap-1.5 rounded-full border border-border-default px-2 py-1 text-label text-ink"
              >
                <Avatar userId={id} name={m?.name ?? 'Unknown'} image={m?.image ?? null} size={16} />
                {m?.name ?? 'Unknown'}
              </span>
            );
          })}
        </div>
      </section>

      <MentionedIn ws={ws} db={db} rec={rec} />

      <section>
        <h3 className="mb-2 text-label font-medium uppercase tracking-wider text-muted">Details</h3>
        <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1.5 text-body">
          <dt className="text-muted">Database</dt>
          <dd className="text-ink">{databaseName}</dd>
          {spaceName && (
            <>
              <dt className="text-muted">Space</dt>
              <dd className="text-ink">{spaceName}</dd>
            </>
          )}
          {recordHandle !== null && (
            <>
              <dt className="text-muted">Item</dt>
              <dd className="tabular-nums text-ink">{recordHandle}</dd>
            </>
          )}
          <dt className="text-muted">Created</dt>
          <dd className="text-ink">{fmt.dateTime(createdAt)}</dd>
          <dt className="text-muted">Updated</dt>
          <dd className="text-ink">{fmt.dateTime(updatedAt)}</dd>
          {myAccess && (
            <>
              <dt className="text-muted">Your access</dt>
              <dd className="capitalize text-ink">{myAccess}</dd>
            </>
          )}
        </dl>
      </section>
    </div>
  );
}

export interface Attachment {
  id: string;
  filename: string;
  size: number;
  mime: string;
  has_thumbnail: boolean;
  created_at: string;
}

/** A record's attachments. One query, shared by the strip below and by anything that needs to pick one (ticket #1440: the PDF to sign). */
export function useRecordAttachments(ws: string, db: string, rec: string, enabled = true) {
  return useQuery({
    queryKey: ['attachments', ws, db, rec],
    enabled,
    queryFn: async () => {
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/attachments',
        { params: { path: { ws, db, rec } } },
      );
      if (error) throw error;
      return (data as unknown as { data: Attachment[] }).data;
    },
  });
}

export function AttachmentsStrip({
  ws,
  db,
  rec,
  readOnly,
  hasAttachmentField,
}: {
  ws: string;
  db: string;
  rec: string;
  readOnly: boolean;
  /**
   * #740 AC1 — attachments stop being a DEFAULT block: most databases sampled
   * had zero attachments and no reason to reserve the space. But the upload
   * endpoint below is record-level (no `?field=`), so a record can already
   * hold real, uploaded attachments in a database with no attachment-type
   * field configured at all — gating on schema alone would hide/orphan them
   * (a real AC5 violation, not a hypothetical one). So this only skips
   * rendering when BOTH the schema has no attachment field AND the record's
   * own attachments actually come back empty — never on schema alone.
   */
  hasAttachmentField: boolean;
}) {
  const qc = useQueryClient();
  const key = ['attachments', ws, db, rec];
  const [dragOver, setDragOver] = useState(false);
  const base = `${API_URL}/api/v1/workspaces/${ws}/databases/${db}/records/${rec}/attachments`;

  const attachments = useRecordAttachments(ws, db, rec);

  const upload = useMutation({
    mutationFn: async (file: File) => {
      const form = new FormData();
      form.append('file', file);
      const res = await fetch(base, { method: 'POST', credentials: 'include', body: form });
      if (!res.ok) throw new Error(await res.text());
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
    onError: () => toast.error('Upload failed — too large?'),
  });

  const remove = useMutation({
    mutationFn: async (att: string) => {
      const { error } = await api.DELETE(
        '/api/v1/workspaces/{ws}/databases/{db}/records/{rec}/attachments/{att}',
        { params: { path: { ws, db, rec, att } } },
      );
      if (error) throw error;
    },
    onSuccess: () => void qc.invalidateQueries({ queryKey: key }),
  });

  // Schema says yes → always show (the ordinary, common case). Schema says no
  // → show only once we've confirmed this record is a genuine exception, not
  // before (a flash of an empty box while loading is worse than a half-second
  // delay for content that, per the measured findings, usually isn't there).
  // Placed after every hook, same early-return-after-hooks discipline the
  // rest of this codebase already follows (table-view.tsx's own #346 note).
  const hasExisting = (attachments.data ?? []).length > 0;
  if (!hasAttachmentField && (attachments.isLoading || !hasExisting)) return null;

  return (
    <div
      className={cn(
        'mb-6 mt-5 rounded-[var(--radius-card)] border border-dashed border-border-strong p-3',
        dragOver && 'border-primary-text bg-active',
      )}
      onDragOver={(e) => {
        if (readOnly) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(e) => {
        if (readOnly) return;
        e.preventDefault();
        setDragOver(false);
        for (const file of Array.from(e.dataTransfer.files)) upload.mutate(file);
      }}
    >
      <div className="mb-2 flex items-center justify-between">
        <span className="flex items-center gap-1.5 text-label font-medium text-muted">
          <Paperclip className="h-3.5 w-3.5" /> Attachments
        </span>
        {!readOnly && (
          <label className="cursor-pointer text-label text-info underline">
            {upload.isPending ? 'Uploading…' : 'Upload'}
            <input
              type="file"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) upload.mutate(file);
                e.target.value = '';
              }}
            />
          </label>
        )}
      </div>
      <div className="flex flex-wrap gap-2">
        {(attachments.data ?? []).map((att) => (
          <div key={att.id} className="group relative w-36">
            <a
              href={`${base}/${att.id}/download`}
              title={att.filename}
              className="flex w-36 cursor-pointer flex-col rounded-[var(--radius-control)] border border-border-default bg-card p-2 transition-colors hover:border-info hover:bg-hover"
            >
              {att.has_thumbnail ? (
                <img
                  src={`${base}/${att.id}/thumbnail`}
                  alt={att.filename}
                  className="mb-1 h-20 w-full rounded object-cover"
                />
              ) : (
                <div className="mb-1 flex h-20 items-center justify-center rounded bg-hover text-meta uppercase text-muted">
                  {att.filename.split('.').pop()}
                </div>
              )}
              <span className="truncate text-label text-ink">{att.filename}</span>
              {/* #669 — file SIZE stays faint: metadata beside a filename you can already
                read. The extension placeholder above it moved, because when no
                thumbnail renders that is the only thing telling you what the
                file IS. */}
              <span className="text-meta text-faint">{(att.size / 1024).toFixed(0)} KB</span>
            </a>
            {!readOnly && (
              <button
                type="button"
                aria-label="Delete attachment"
                className="absolute right-1 top-1 rounded bg-card/80 p-0.5 text-faint opacity-0 hover:text-error group-hover:opacity-100"
                onClick={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  remove.mutate(att.id);
                }}
              >
                <Trash2 className="h-3 w-3" />
              </button>
            )}
          </div>
        ))}
        {(attachments.data ?? []).length === 0 && (
          /* #669 — one of the four sites ticket #637 named BY NAME as faint-but-
             not-decorative, and the last of them to still be faint. It is the
             only instruction telling you how to attach a file; if you cannot
             read it the panel offers no other clue. */
          <p className="text-label text-muted">Drop files here or use Upload.</p>
        )}
      </div>
    </div>
  );
}
