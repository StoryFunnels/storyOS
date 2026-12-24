'use client';

import { entityGateView } from '@/components/quill/entity-gate';
import { DocCopyLinkButton } from '@/components/doc-private-link-dialog';
import { DOC_NOT_FOUND_HINT } from '@/lib/doc-link';
import { useReportOpened } from '@/lib/use-report-opened';
import { entityQueryOptions, entityState } from '@/lib/entity-state';
import { useParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCreateBlockNote } from '@blocknote/react';
import { BlockNoteView } from '@blocknote/mantine';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import { api } from '@/lib/api';
import { uploadEditorImage } from '@/lib/editor-upload';
import { useTheme } from '@/lib/theme';
import { editorNonceOptions, useStyleNonce } from '@/lib/style-nonce';
import { EditorMantine } from '@/components/entity/editor-mantine';
import { consumeNewDocument } from '@/lib/new-doc-focus';
import { MarkdownActions } from '@/components/entity/markdown-actions';
import { PrintAction } from '@/components/entity/print-action';
import { PdfExportAction } from '@/components/entity/pdf-export-action';
import {
  MentionScope,
  MentionSuggestionMenus,
  mentionSchema,
} from '@/components/entity/mentions';

interface SpaceDoc {
  id: string;
  space_id: string;
  title: string;
  icon: string | null;
  content: unknown;
  version: number;
}

export default function SpaceDocumentPage() {
  const { ws, doc } = useParams<{ ws: string; doc: string }>();
  const qc = useQueryClient();
  useReportOpened(ws, 'document', doc);

  const query = useQuery({
    queryKey: ['space-doc', ws, doc],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/documents/{doc}', {
        params: { path: { ws, doc } },
      } as never);
      if (error) throw error;
      return data as unknown as SpaceDoc;
    },
    staleTime: Infinity,
    ...entityQueryOptions,
  });

  // #1291 — 404/403 is the one not-found page; a failed load is a Retry; only a load in flight says Loading.
  const state = entityState(query);
  const blocked = entityGateView(state, () => void query.refetch(), DOC_NOT_FOUND_HINT);
  if (blocked) return blocked;
  if (state.kind === 'loading' || !query.data) return <p className="p-6 text-sm text-muted">Loading…</p>;
  return <DocEditor ws={ws} doc={doc} initial={query.data} onRenamed={() => qc.invalidateQueries({ queryKey: ['space-docs'] })} />;
}

function DocEditor({
  ws,
  doc,
  initial,
  onRenamed,
}: {
  ws: string;
  doc: string;
  initial: SpaceDoc;
  onRenamed: () => void;
}) {
  const versionRef = useRef(initial.version);
  const [title, setTitle] = useState(initial.title);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { resolved: theme } = useTheme();
  const nonce = useStyleNonce();
  const editor = useCreateBlockNote({
    ...editorNonceOptions(nonce),
    schema: mentionSchema,
    initialContent: Array.isArray(initial.content) && initial.content.length > 0 ? (initial.content as never) : undefined,
    uploadFile: (file: File) => uploadEditorImage(ws, file),
  });
  useEffect(() => () => (timer.current !== null ? clearTimeout(timer.current) : undefined), []);
  // #1090 — a document the person just made from a sidebar New opens with its title focused, once.
  const titleRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!consumeNewDocument(doc)) return;
    // The new document is titled "Untitled" (a real value, not the placeholder), so SELECT it: the first keystroke
    // replaces it instead of appending to it.
    titleRef.current?.focus();
    titleRef.current?.select();
  }, [doc]);

  const save = useMutation({
    mutationFn: async (body: { title?: string; content?: unknown; expected_version?: number }) => {
      const { data, error } = await api.PATCH('/api/v1/workspaces/{ws}/documents/{doc}', {
        params: { path: { ws, doc } },
        body: body as never,
      } as never);
      if (error) throw error;
      return data as unknown as SpaceDoc;
    },
    onSuccess: (d) => {
      versionRef.current = d.version;
    },
  });

  return (
    // #643 — design-system.md specifies 16px/1.6/narrow-centered for entity-page
    // prose; this page shipped at 14px/1.5/full-width instead. Widened from
    // max-w-3xl (768px) so a table or code block (which must stay full width,
    // not capped to the prose measure) has real room — the prose itself is
    // narrowed separately below, scoped to `.doc-prose` in globals.css so the
    // record panel's description (same BlockNote CSS) is untouched.
    <div className="doc-prose mx-auto max-w-5xl px-4 py-8 sm:px-8">
      {/* #262 — the title lives in an <input>, and an input's VALUE is not
          printed reliably across engines (WebKit drops it entirely). Mirrored
          into a print-only heading so a printed document is not untitled. */}
      <h1 data-print="title" className="hidden">
        {title || 'Untitled'}
      </h1>
      <div className="mb-4 flex items-start gap-2" data-print="hide">
        {/* #675 — this placeholder STAYS faint, and it is measured rather than
            a taste call. At text-3xl (30px) it is WCAG LARGE TEXT (>=24px), so the bar is
            3:1, not 4.5 — and this input is bg-transparent over --bg-app,
            where --text-faint measures 3.22:1 in light and 4.24:1 in dark
            (measured live, both themes). It already passes.

            Which leaves the design question, and it points the same way: the
            "Untitled" ghost is not an instruction, it is the ABSENCE of a
            title. Darkening it would make an untitled document look like one
            actually titled "Untitled" — trading a passing ratio for a worse
            product. The placeholder->muted rule (#637) is about instructions
            at body size; it is not about every string in a placeholder. */}
        <input
          ref={titleRef}
          className="w-full bg-transparent text-3xl font-bold text-ink outline-none placeholder:text-faint"
          placeholder="Untitled"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          onBlur={() => {
            if (title !== initial.title) save.mutate({ title }, { onSuccess: onRenamed });
          }}
        />
        <span className="mt-2 flex shrink-0 items-center gap-0.5">
          <DocCopyLinkButton ws={ws} docId={doc} spaceId={initial.space_id} title={title} />
          <MarkdownActions editor={editor} filename={title || 'document'} />
          <PdfExportAction ws={ws} doc={doc} title={title} />
          <PrintAction />
        </span>
      </div>
      <MentionScope ws={ws}>
        <EditorMantine>
        <BlockNoteView
          /* #338: BlockNote mounts its own "/" menu unless this is off, and
             it wins over ours — so the reordered menu in MentionSuggestionMenus
             never rendered until this was set. Verified in the browser: group
             order stayed BlockNote's default with Emoji last at 22 of 23. */
          slashMenu={false}
          editor={editor}
          theme={theme}
          onChange={() => {
            if (timer.current !== null) clearTimeout(timer.current);
            timer.current = setTimeout(() => {
              save.mutate({ content: editor.document, expected_version: versionRef.current });
            }, 800);
          }}
        >
          <MentionSuggestionMenus editor={editor as never} ws={ws} />
        </BlockNoteView>
        </EditorMantine>
      </MentionScope>
    </div>
  );
}
