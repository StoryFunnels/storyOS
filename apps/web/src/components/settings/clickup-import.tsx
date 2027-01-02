'use client';

import { useEffect, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';
import { useDateFormat } from '@/lib/preferences';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { classifyStartFailure, previewExpired, startBlocker } from '@/lib/airtable-import';
import {
  CLICKUP_START_FAILURE_WORDS,
  DEFAULT_MAX_CALLS,
  MAX_MAX_CALLS,
  MIN_MAX_CALLS,
  callLimitWords,
  chooserRows,
  clickupHeadline,
  clickupOutcomeLine,
  clickupPreviewBlocker,
  clickupPreviewMatches,
  clickupReportFacts,
  clickupRunningLine,
  coveredByChoice,
  itemSize,
  parseCallLimit,
  type ClickUpItem,
  type ClickUpPreview,
  type ClickUpReport,
  type ClickUpRunStatus,
} from '@/lib/clickup-import';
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
 * Ticket #1504 (web half) — move spaces, folders and lists in from ClickUp: choose, preview, import, follow it, read what did not come across.
 *
 * The same screen as Airtable's, on the same shared import routes (ticket #1503), so the order is the rule the API enforces: nothing is
 * written until a preview has been looked at, and the preview lists everything that will NOT come across BEFORE the Import button. The
 * Import button is never hidden: until it can work it is disabled and a sentence under it says what is missing.
 *
 * The ClickUp API key is entered on the connection card above and nowhere here: this screen never holds, sends or shows it.
 * The run is followed through `?run=<id>`, so a reload, or opening the page again, shows the same import instead of a blank form.
 */
export function ClickUpImport({ ws }: { ws: string }) {
  const { runId, follow, status, report, liveRun } = useImportRun<ClickUpRunStatus, ClickUpReport>(ws, 'clickup');

  const [chosen, setChosen] = useState<string[]>([]);
  const [comments, setComments] = useState(true);
  const [limitText, setLimitText] = useState(String(DEFAULT_MAX_CALLS));
  const limit = parseCallLimit(limitText);
  const [preview, setPreview] = useState<ClickUpPreview | null>(null);
  const [previewed, setPreviewed] = useState<{ items: string[]; comments: boolean; limit: number } | null>(null);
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
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'clickup') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const items = useQuery({
    queryKey: ['import-clickup-items', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'clickup' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: ClickUpItem[] }).items;
    },
  });
  const rows = chooserRows(items.data ?? []);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'clickup', items: chosen, options: { comments, max_api_calls: limit } } as never,
      } as never);
      if (error) throw error;
      return data as unknown as ClickUpPreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewed({ items: chosen, comments, limit: limit ?? DEFAULT_MAX_CALLS });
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
        body: { preview_id: preview!.preview_id, source: 'clickup' } as never,
      } as never);
      return { data: data as unknown as { run_id: string } | undefined, error, status: response?.status ?? null };
    },
    onSuccess: ({ data, error, status }) => {
      if (error || !data) {
        const message = apiErrorMessage(error, 'Could not start the import');
        const words = CLICKUP_START_FAILURE_WORDS[classifyStartFailure(status, message)];
        setStartNote(words ?? message);
        return;
      }
      setStartNote(null);
      follow(data.run_id);
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const fresh = clickupPreviewMatches(previewed, { items: chosen, comments, limit });
  const pBlock = clickupPreviewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending, limitOk: limit !== null });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose what to import">
        <p className="text-body text-muted">Only an admin can import from ClickUp{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  return (
    <>
      <Section step={1} title="Choose what to import">
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect ClickUp above and your spaces, folders and lists are listed here.'}</p>}
        {connected && items.isLoading && <p className="text-body text-muted">Reading your spaces from ClickUp…</p>}
        {connected && items.error && <Problem>{apiErrorMessage(items.error, 'ClickUp would not list your spaces. Check the API key and try again.')}</Problem>}
        {connected && items.data && items.data.length === 0 && <p className="text-body text-muted">This key can see no spaces. In ClickUp, make sure the person who made the key can open the space you want, then reload.</p>}
        {connected && rows.length > 0 && (
          <>
            <p className="mb-2 text-label text-muted">Choose a whole space, a folder, or single lists. A space brings every folder and list in it.</p>
            <ul className="flex flex-col gap-1" data-testid="clickup-items">
              {rows.map((r) => {
                const covered = coveredByChoice(r, chosen);
                const partial = rows.some((x) => x.coveredBy.includes(r.item.id) && (x.item.counts?.tasks ?? null) === null);
                const bringsBelow = !covered && chosen.includes(r.item.id) && rows.some((x) => x.coveredBy.includes(r.item.id));
                return (
                  <li key={r.item.id} style={{ paddingLeft: `${r.depth * 20}px` }}>
                    <label className="flex cursor-pointer items-center gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
                      <input type="checkbox" checked={covered || chosen.includes(r.item.id)} onChange={() => toggle(r.item.id)} disabled={liveRun || covered} />
                      <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-2">
                        <span className={r.depth === 0 ? 'font-semibold' : undefined}>{r.label}</span>
                        <span className="text-label text-muted">
                          {r.item.kind === 'space' ? 'Space' : r.item.kind === 'folder' ? 'Folder' : 'List'} · {itemSize(r.item, partial)}
                          {bringsBelow ? ' · everything below it comes too' : ''}
                        </span>
                      </span>
                    </label>
                  </li>
                );
              })}
            </ul>
          </>
        )}
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={comments} onChange={(e) => setComments(e.target.checked)} />
          <span>
            Bring the comments
            <span className="block text-label text-muted">ClickUp can only give a task's comments one task at a time, so this costs one ClickUp call per task. Without comments the import is much shorter.</span>
          </span>
        </label>
        <div className="mt-3 flex flex-col gap-1">
          <label htmlFor="clickup-max-calls" className="text-body text-ink">
            Most ClickUp calls this import may use
          </label>
          <Input
            id="clickup-max-calls"
            inputMode="numeric"
            className="w-32"
            value={limitText}
            onChange={(e) => setLimitText(e.target.value)}
            aria-invalid={limit === null}
            data-testid="clickup-max-calls"
          />
          <p className="text-label text-muted">
            ClickUp allows 100 calls a minute for a key, so the import is paced. If it reaches this number it stops before the call that would pass it, keeps what it copied, and carries on from there when you start it again. From {MIN_MAX_CALLS} to {MAX_MAX_CALLS.toLocaleString('en-US')}; {DEFAULT_MAX_CALLS.toLocaleString('en-US')} is the default.
          </p>
        </div>
      </Section>

      <Section step={2} title="Preview what will happen">
        <p className="mb-3 text-body text-muted">The preview reads what you chose and writes nothing. It lists everything that will not come across.</p>
        <Button variant="secondary" disabled={pBlock !== null} onClick={() => runPreview.mutate()}>
          {runPreview.isPending ? 'Previewing…' : preview ? 'Preview again' : 'Preview import'}
        </Button>
        {pBlock && <p className="mt-2 text-label text-muted">{pBlock}</p>}
        {preview && <PreviewView preview={preview} stale={!fresh} now={now} comments={previewed?.comments ?? comments} />}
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

function PreviewView({ preview, stale, now, comments }: { preview: ClickUpPreview; stale: boolean; now: number; comments: boolean }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  const lists = preview.detail?.lists ?? [];
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="clickup-preview">
      {stale && <Problem>You changed the choice or the options after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {clickupHeadline(preview).join(' · ')}
      </p>
      {calls && (
        <div className="flex flex-col gap-1" data-testid="clickup-call-limit">
          {callLimitWords(calls, comments, preview.total).map((line, i) => (
            <p key={i} className="text-body text-ink-secondary">
              {line}
            </p>
          ))}
        </div>
      )}
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({preview.will_not_come_across.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="clickup-wont-come">
          {preview.will_not_come_across.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      {lists.length > 0 && (
        <details>
          <summary className="cursor-pointer text-body font-medium text-ink">Each list and how many tasks ClickUp says it holds ({lists.length})</summary>
          <ul className="mt-2 flex flex-col gap-1 text-body text-ink-secondary">
            {lists.map((l) => (
              <li key={l.id}>
                <span className="text-ink">{[l.space, l.folder, l.name].filter(Boolean).join(' / ')}</span>: {l.tasks === null ? 'task count not known yet' : `${l.tasks.toLocaleString('en-US')} tasks`}
              </li>
            ))}
          </ul>
        </details>
      )}
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">How each list and field maps ({preview.mapping.length} {preview.mapping.length === 1 ? 'line' : 'lines'})</summary>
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

function RunView({ ws, status, statusError, report, onAgain }: { ws: string; status: ClickUpRunStatus | undefined; statusError: unknown; report: ClickUpReport | undefined; onAgain: () => void }) {
  return (
    <ImportRunView<ClickUpRunStatus, ClickUpReport>
      ws={ws}
      testId="clickup"
      status={status}
      statusError={statusError}
      report={report}
      runningLine={clickupRunningLine}
      outcomeLine={clickupOutcomeLine}
      spacesLine={(r) => (
        <ImportSpacesLine ws={ws} report={r} label="Each ClickUp space became its own space." one="The space became its own space:" many="Each space became its own space:" />
      )}
      body={(r) => {
        const lists = r.detail?.lists ?? [];
        return lists.length > 0 ? (
          <ul className="flex flex-col gap-0.5 text-body text-ink-secondary">
            {lists.map((l, i) => (
              <li key={i}>
                {[l.space, l.folder, l.list].filter(Boolean).join(' / ')}: {l.tasks.toLocaleString('en-US')} tasks
                {l.clickup_count !== null && l.clickup_count !== l.tasks ? ` (ClickUp said ${l.clickup_count.toLocaleString('en-US')})` : ''}
              </li>
            ))}
          </ul>
        ) : null;
      }}
      facts={clickupReportFacts}
      onAgain={onAgain}
    />
  );
}
