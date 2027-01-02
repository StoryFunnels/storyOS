'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';
import { useDateFormat } from '@/lib/preferences';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { classifyStartFailure, previewExpired, startBlocker } from '@/lib/airtable-import';
import {
  DEFAULT_MAX_CALLS,
  DEFAULT_MAX_PAGES,
  EMPTY_LIST_WORDS,
  MAX_MAX_CALLS,
  MAX_MAX_PAGES,
  MIN_MAX_CALLS,
  MIN_MAX_PAGES,
  NOTION_START_FAILURE_WORDS,
  NOTION_HELP_URL,
  SHARING_NOTE,
  SHARING_STEPS,
  blockLine,
  callLimitWords,
  chooserGroups,
  isKeptEditProse,
  keptEdits,
  keptPlace,
  notionHeadline,
  notionOptionsBody,
  notionOutcomeLine,
  notionPreviewBlocker,
  notionPreviewMatches,
  previewWontCome,
  reportSkipped,
  sizeWords,
  notionReportFacts,
  notionRunningLine,
  parseCallLimit,
  parsePageLimit,
  type NotionItem,
  type NotionPreview,
  type NotionReport,
  type NotionRunStatus,
  type PreviewedChoice,
} from '@/lib/notion-import';
import { ImportProblem as Problem, ImportSection as Section } from './import-parts';
import { ImportRunView, ImportSpacesLine, useImportRun } from './import-run';

interface SourceRow {
  source: string;
  label: string;
  allowed: boolean;
  connected?: boolean;
  requires_role?: string;
}

/**
 * Ticket #258 (web half) — move Notion databases and pages in: choose, preview, import, follow it, read what did not come across.
 *
 * The same screen as ClickUp's, on the same shared import routes (ticket #1503), and the run and the report are the same shared view
 * (`import-run.tsx`): nothing is written until a preview has been looked at, the preview lists everything that will NOT come across
 * BEFORE the Import button, and the Import button is never hidden: until it can work it is disabled and a sentence under it says what is
 * missing. What is Notion's own is said BEFORE the list: an integration only sees what was shared with it, and how to share.
 *
 * The Notion token is entered on the connection card above and nowhere here: this screen never holds, sends or shows it.
 */
export function NotionImport({ ws }: { ws: string }) {
  const { runId, follow, status, report, liveRun } = useImportRun<NotionRunStatus, NotionReport>(ws, 'notion');

  const [chosen, setChosen] = useState<string[]>([]);
  const [countRows, setCountRows] = useState(true);
  const [pageBodies, setPageBodies] = useState(true);
  const [callsText, setCallsText] = useState(String(DEFAULT_MAX_CALLS));
  const [pagesText, setPagesText] = useState(String(DEFAULT_MAX_PAGES));
  const calls = parseCallLimit(callsText);
  const pages = parsePageLimit(pagesText);
  const [preview, setPreview] = useState<NotionPreview | null>(null);
  const [previewed, setPreviewed] = useState<PreviewedChoice | null>(null);
  const [startNote, setStartNote] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  const sources = useQuery({
    queryKey: ['import-sources', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources', { params: { path: { ws } } } as never);
      if (error) throw error;
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'notion') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const items = useQuery({
    queryKey: ['import-notion-items', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'notion' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: NotionItem[] }).items;
    },
  });
  const groups = chooserGroups(items.data ?? []);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'notion', items: chosen, options: notionOptionsBody({ countRows, pageBodies, calls: calls ?? DEFAULT_MAX_CALLS, pages: pages ?? DEFAULT_MAX_PAGES }) } as never,
      } as never);
      if (error) throw error;
      return data as unknown as NotionPreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewed({ items: chosen, countRows, pageBodies, calls: calls ?? DEFAULT_MAX_CALLS, pages: pages ?? DEFAULT_MAX_PAGES });
      setStartNote(null);
    },
    // A failed preview must not leave the last one on screen: it would read as the current numbers.
    onError: (e) => {
      setPreview(null);
      setPreviewed(null);
      toast.error(apiErrorMessage(e, 'Could not preview this choice'));
    },
  });

  const start = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await api.POST('/api/v1/workspaces/{ws}/imports', {
        params: { path: { ws } },
        body: { preview_id: preview!.preview_id, source: 'notion' } as never,
      } as never);
      return { data: data as unknown as { run_id: string } | undefined, error, status: response?.status ?? null };
    },
    onSuccess: ({ data, error, status: code }) => {
      if (error || !data) {
        const message = apiErrorMessage(error, 'Could not start the import');
        const words = NOTION_START_FAILURE_WORDS[classifyStartFailure(code, message)];
        setStartNote(words ?? message);
        return;
      }
      setStartNote(null);
      follow(data.run_id);
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const fresh = notionPreviewMatches(previewed, { items: chosen, countRows, pageBodies, calls, pages });
  const pBlock = notionPreviewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending, callsOk: calls !== null, pagesOk: pages !== null });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose what to import">
        <p className="text-body text-muted">Only an admin can import from Notion{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  const row = (i: NotionItem) => (
    <li key={i.id}>
      <label className="flex cursor-pointer items-center gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
        <input type="checkbox" checked={chosen.includes(i.id)} onChange={() => toggle(i.id)} disabled={liveRun} />
        <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-2">
          <span>{i.name}</span>
          <span className="text-label text-muted">{sizeWords(i, preview)}</span>
        </span>
      </label>
    </li>
  );

  return (
    <>
      <Section step={1} title="Choose what to import">
        <div className="mb-3 flex flex-col gap-1" data-testid="notion-sharing">
          <p className="text-body text-ink">{SHARING_NOTE}</p>
          <ol className="list-decimal pl-5 text-body text-ink-secondary">
            {SHARING_STEPS.map((s) => (
              <li key={s}>{s}</li>
            ))}
          </ol>
          <p className="text-label text-muted">
            Not made a connection yet? <a href={NOTION_HELP_URL} target="_blank" rel="noreferrer" className="text-ink underline underline-offset-2">Notion&apos;s help</a> shows how.
          </p>
        </div>
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect Notion above and the databases and pages shared with the connection are listed here.'}</p>}
        {connected && items.isLoading && <p className="text-body text-muted">Reading what is shared with the connection…</p>}
        {connected && items.error && <Problem>{apiErrorMessage(items.error, 'Notion would not list your databases and pages. Check the token and try again.')}</Problem>}
        {connected && items.data && items.data.length === 0 && <p className="text-body text-ink" data-testid="notion-empty">{EMPTY_LIST_WORDS}</p>}
        {connected && groups.databases.length > 0 && (
          <>
            <p className="mb-1 text-label text-muted">Databases. Each becomes a database with its rows; relations between them are kept.</p>
            <ul className="mb-3 flex flex-col gap-1" data-testid="notion-databases">
              {groups.databases.map(row)}
            </ul>
          </>
        )}
        {connected && groups.pages.length > 0 && (
          <>
            <p className="mb-1 text-label text-muted">Pages. A page brings the pages under it, as documents in one space, if Notion lets the connection read them; any it cannot read are listed in the report.</p>
            <ul className="flex flex-col gap-1" data-testid="notion-pages">
              {groups.pages.map(row)}
            </ul>
          </>
        )}
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={countRows} onChange={(e) => setCountRows(e.target.checked)} />
          <span>
            Count the rows and pages in the preview
            <span className="block text-label text-muted">This costs about one Notion call per 100 rows and one per page. Without it the preview is quick but cannot say how big the import is or which blocks will not come across.</span>
          </span>
        </label>
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={pageBodies} onChange={(e) => setPageBodies(e.target.checked)} />
          <span>
            Bring each page&apos;s body
            <span className="block text-label text-muted">The text, lists, images and files on each row and page. It costs at least one Notion call per row. Without it only the properties come across, and you can run it again later with bodies.</span>
          </span>
        </label>
        <div className="mt-3 flex flex-col gap-1">
          <label htmlFor="notion-max-calls" className="text-body text-ink">
            Most Notion calls this import may use
          </label>
          <Input id="notion-max-calls" inputMode="numeric" className="w-32" value={callsText} onChange={(e) => setCallsText(e.target.value)} aria-invalid={calls === null} data-testid="notion-max-calls" />
          <p className="text-label text-muted">
            Notion allows about three calls a second, so the import is paced. If it reaches this number it stops before the call that would pass it, keeps what it copied, and carries on from there when you start it again. From {MIN_MAX_CALLS} to {MAX_MAX_CALLS.toLocaleString('en-US')}; {DEFAULT_MAX_CALLS.toLocaleString('en-US')} is the default.
          </p>
        </div>
        <div className="mt-3 flex flex-col gap-1">
          <label htmlFor="notion-max-pages" className="text-body text-ink">
            Most pages to take under one page
          </label>
          <Input id="notion-max-pages" inputMode="numeric" className="w-32" value={pagesText} onChange={(e) => setPagesText(e.target.value)} aria-invalid={pages === null} data-testid="notion-max-pages" />
          <p className="text-label text-muted">
            A page with more pages under it than this stops there, and the preview and the report say how many were left out. From {MIN_MAX_PAGES} to {MAX_MAX_PAGES.toLocaleString('en-US')}; {DEFAULT_MAX_PAGES.toLocaleString('en-US')} is the default.
          </p>
        </div>
      </Section>

      <Section step={2} title="Preview what will happen">
        <p className="mb-3 text-body text-muted">The preview reads what you chose and writes nothing. It lists everything that will not come across.</p>
        <Button variant="secondary" disabled={pBlock !== null} onClick={() => runPreview.mutate()}>
          {runPreview.isPending ? 'Previewing…' : preview ? 'Preview again' : 'Preview import'}
        </Button>
        {pBlock && <p className="mt-2 text-label text-muted">{pBlock}</p>}
        {preview && <PreviewView preview={preview} stale={!fresh} now={now} />}
      </Section>

      <Section step={3} title="Import">
        <Button disabled={sBlock !== null} onClick={() => start.mutate()}>
          {start.isPending ? 'Starting…' : 'Import'}
        </Button>
        {sBlock && <p className="mt-2 text-label text-muted">{sBlock}</p>}
        {startNote && <div className="mt-3"><Problem>{startNote}</Problem></div>}
        {runId && (
          <RunView
            ws={ws}
            status={status.data}
            statusError={status.error}
            report={report.data}
            onAgain={() => {
              follow(null);
              if (chosen.length > 0) runPreview.mutate();
            }}
          />
        )}
      </Section>
    </>
  );
}

function PreviewView({ preview, stale, now }: { preview: NotionPreview; stale: boolean; now: number }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  const blocks = blockLine(preview);
  const wont = previewWontCome(preview);
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="notion-preview">
      {stale && <Problem>You changed the choice or the options after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {notionHeadline(preview).join(' · ')}
      </p>
      {blocks && <p className="text-body text-ink-secondary">{blocks}</p>}
      {calls && (
        <div className="flex flex-col gap-1" data-testid="notion-call-limit">
          {callLimitWords(calls).map((line, i) => (
            <p key={i} className="text-body text-ink-secondary">
              {line}
            </p>
          ))}
        </div>
      )}
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({wont.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="notion-wont-come">
          {wont.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">How each database, property and page maps ({preview.mapping.length} {preview.mapping.length === 1 ? 'line' : 'lines'})</summary>
        <ul className="mt-2 flex flex-col gap-1 text-body text-ink-secondary">
          {preview.mapping.map((m, i) => (
            <li key={i}>
              <span className="text-ink">{m.from}</span> → {m.to}
              {m.note ? <span className="text-muted"> ({m.note})</span> : null}
            </li>
          ))}
        </ul>
      </details>
      <p className="text-label text-muted">{expired ? 'This preview has run out. Preview again.' : `This preview is good until ${time(preview.expires_at)}.`}</p>
    </div>
  );
}

function RunView({ ws, status, statusError, report, onAgain }: { ws: string; status: NotionRunStatus | undefined; statusError: unknown; report: NotionReport | undefined; onAgain: () => void }) {
  return (
    <ImportRunView<NotionRunStatus, NotionReport>
      ws={ws}
      testId="notion"
      status={status}
      statusError={statusError}
      report={report}
      runningLine={notionRunningLine}
      outcomeLine={notionOutcomeLine}
      spacesLine={(r) => <ImportSpacesLine ws={ws} report={r} label="Everything became one space, Notion." one="Everything became one space:" many="Everything became these spaces:" />}
      body={(r) => {
        const kept = keptEdits(r);
        return kept.length > 0 ? (
          <div data-testid="notion-kept">
            <h3 className="mb-1 text-body font-semibold text-ink">Kept your edit ({kept.length})</h3>
            <p className="mb-1 text-label text-muted">These page bodies were changed in StoryOS since the last import, so this run left them as they are.</p>
            <ul className="flex list-disc flex-col gap-0.5 pl-5 text-body text-ink-secondary">
              {kept.map((k, i) => {
                const place = keptPlace(k.where);
                return (
                  <li key={i}>
                    {place.documentId ? (
                      <Link href={`/w/${ws}/doc/${place.documentId}`} className="text-ink underline underline-offset-2">{k.page}</Link>
                    ) : (
                      <span className="text-ink">{k.page}</span>
                    )}
                    {place.documentId ? '' : `, ${place.text}`}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null;
      }}
      facts={notionReportFacts}
      hiddenProblem={isKeptEditProse}
      skipped={reportSkipped}
      onAgain={onAgain}
    />
  );
}
