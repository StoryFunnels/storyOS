'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';
import { useDateFormat } from '@/lib/preferences';
import { Button } from '@/components/ui/button';
import { ImportProblem as Problem, ImportSection as Section } from './import-parts';
import {
  START_FAILURE_WORDS,
  classifyStartFailure,
  outcomeLine,
  previewBlocker,
  previewHeadline,
  previewMatches,
  previewExpired,
  runIdFromSearch,
  runningLine,
  shouldPollRun,
  startBlocker,
  type TrelloItem,
  type TrelloPreview,
  countWords,
  type TrelloOptions,
  DEFAULT_OPTIONS,
  connectionLine,
  itemLine,
  optionsBody,
  type RunReport,
  reportSpaces,
  type RunStatus,
} from '@/lib/trello-import';

interface SourceRow {
  source: string;
  label: string;
  allowed: boolean;
  connected?: boolean;
  requires_role?: string;
}

/**
 * Ticket #1491 — move a board in from Trello: choose boards, preview, import, follow it, read what did not come across.
 *
 * It is the screen for the shared import routes (ticket #1503), so the order is the rule the API enforces: nothing is written until a
 * preview has been looked at, and the preview lists everything that will NOT come across BEFORE the Import button. The Import button is
 * never hidden: until it can work it is disabled and a sentence under it says what is missing.
 *
 * The run is followed through `?run=<id>`, so a reload, or opening the page again, shows the same import instead of a blank form.
 */
export function TrelloImport({ ws }: { ws: string }) {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const runId = runIdFromSearch(search.get('run'));

  const [chosen, setChosen] = useState<string[]>([]);
  const [options, setOptions] = useState<TrelloOptions>(DEFAULT_OPTIONS);
  const [preview, setPreview] = useState<TrelloPreview | null>(null);
  const [previewed, setPreviewed] = useState<{ items: string[]; options: TrelloOptions } | null>(null);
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
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'trello') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const items = useQuery({
    queryKey: ['import-trello-items', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'trello' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: TrelloItem[] }).items;
    },
  });

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'trello', items: chosen, options: optionsBody(options) } as never,
      } as never);
      if (error) throw error;
      return data as unknown as TrelloPreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewed({ items: chosen, options });
      setStartNote(null);
    },
    // A failed preview must not leave the last one on screen: it would read as the current numbers.
    onError: (e) => {
      setPreview(null);
      setPreviewed(null);
      toast.error(apiErrorMessage(e, 'Could not preview this board'));
    },
  });

  const follow = (id: string | null) => router.replace(id ? `${pathname}?run=${encodeURIComponent(id)}` : pathname, { scroll: false });

  const start = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await api.POST('/api/v1/workspaces/{ws}/imports', {
        params: { path: { ws } },
        body: { preview_id: preview!.preview_id, source: 'trello' } as never,
      } as never);
      return { data: data as unknown as { run_id: string } | undefined, error, status: response?.status ?? null };
    },
    onSuccess: ({ data, error, status }) => {
      if (error || !data) {
        const message = apiErrorMessage(error, 'Could not start the import');
        const words = START_FAILURE_WORDS[classifyStartFailure(status, message)];
        setStartNote(words ?? message);
        return;
      }
      setStartNote(null);
      follow(data.run_id);
      void qc.invalidateQueries({ queryKey: ['import-trello-run', ws] });
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const status = useQuery({
    queryKey: ['import-trello-run', ws, runId],
    enabled: Boolean(runId),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}', { params: { path: { ws, source: 'trello', run: runId! } } } as never);
      if (error) throw error;
      return data as unknown as RunStatus;
    },
    refetchInterval: (q) => (shouldPollRun(q.state.data) ? 2000 : false),
  });
  const finished = status.data && status.data.state !== 'running';
  const report = useQuery({
    queryKey: ['import-trello-report', ws, runId],
    enabled: Boolean(runId) && Boolean(finished),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}/report', { params: { path: { ws, source: 'trello', run: runId! } } } as never);
      if (error) throw error;
      return data as unknown as RunReport;
    },
  });
  // The sidebar shows the new spaces once the run is over.
  const state = status.data?.state;
  useEffect(() => {
    if (state === 'done') void qc.invalidateQueries();
  }, [state, qc]);

  const liveRun = state === 'running';
  const fresh = previewMatches(previewed, chosen, options);
  const pBlock = previewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose the boards to import">
        <p className="text-body text-muted">Only an admin can import from Trello{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  return (
    <>
      <Section step={1} title="Choose the boards to import">
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect Trello above and your boards are listed here.'}</p>}
        {connected && items.isLoading && <p className="text-body text-muted">Reading your boards from Trello…</p>}
        {connected && items.error && <Problem>{apiErrorMessage(items.error, 'Trello would not list your boards. Check the key and the token, and that the token has read access.')}</Problem>}
        {connected && items.data && items.data.length === 0 && <p className="text-body text-muted">This token can see no boards. Use a token from the Trello account that owns the board, then reload.</p>}
        {connected && items.data && items.data.length > 0 && (
          <ul className="flex flex-col gap-1" data-testid="trello-items">
            {items.data.map((b) => (
              <li key={b.id}>
                <label className="flex cursor-pointer items-center gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
                  <input type="checkbox" checked={chosen.includes(b.id)} onChange={() => toggle(b.id)} disabled={liveRun} />
                  <span>{itemLine(b)}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <fieldset className="mt-3 flex flex-col gap-2" disabled={liveRun}>
          <legend className="text-label font-semibold text-muted">Bring along</legend>
          {(
            [
              ['comments', 'Comments', 'Each keeps its author name and date. Costs one Trello call per 1,000 comments.'],
              ['files', 'Files', 'Copied into StoryOS, not linked, so they keep opening after you leave Trello. One Trello call per file.'],
              ['archived', 'Archived cards and lists', 'Off: they are not read at all, and the preview says how many are left behind.'],
            ] as const
          ).map(([key, label, hint]) => (
            <label key={key} className="flex cursor-pointer items-start gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
              <input type="checkbox" className="mt-1" checked={options[key]} onChange={(e) => setOptions({ ...options, [key]: e.target.checked })} />
              <span>
                {label}
                <span className="block text-label text-muted">{hint}</span>
              </span>
            </label>
          ))}
        </fieldset>
      </Section>

      <Section step={2} title="Preview what will happen">
        <p className="mb-3 text-body text-muted">The preview reads your board and writes nothing. It shows where each part of a card lands and lists everything that will not come across.</p>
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

function PreviewView({ preview, stale, now }: { preview: TrelloPreview; stale: boolean; now: number }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="trello-preview">
      {stale && <Problem>You changed the choice after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {previewHeadline(preview).join(' · ')}
      </p>
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({preview.will_not_come_across.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="trello-wont-come">
          {preview.will_not_come_across.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">Where it goes ({preview.mapping.length} lines)</h3>
        <ul className="flex flex-col divide-y divide-border-default rounded-[var(--radius-card)] border border-border-default text-body" data-testid="trello-mapping">
          {preview.mapping.map((m, i) => (
            <li key={i} className="flex flex-col gap-0.5 px-3 py-2 sm:flex-row sm:gap-3">
              <span className="text-ink sm:w-2/5">{m.from}</span>
              <span className="text-ink-secondary sm:flex-1">
                {m.to}
                {m.note ? <span className="text-muted"> ({m.note})</span> : null}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {calls && (
        <p className="text-label text-muted">
          The import needs about {calls.import_estimate} Trello calls; its limit is {calls.limit_for_the_run}. {calls.note}
        </p>
      )}
      <p className="text-label text-muted">{expired ? 'This preview has run out. Preview again.' : `This preview is good until ${time(preview.expires_at)}.`}</p>
    </div>
  );
}

function RunView({ ws, status, statusError, report, onAgain }: { ws: string; status: RunStatus | undefined; statusError: unknown; report: RunReport | undefined; onAgain: () => void }) {
  if (statusError) return <div className="mt-4"><Problem>{apiErrorMessage(statusError, 'Could not read this import. Reload the page to try again.')}</Problem></div>;
  if (!status) return <p className="mt-4 text-body text-muted">Reading the import…</p>;
  if (status.state === 'running') {
    return (
      <p className="mt-4 text-body text-ink" role="status" data-testid="trello-run-line">
        {runningLine(status)}
      </p>
    );
  }
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="trello-report">
      {status.state === 'failed' ? (
        <>
          <Problem>{status.error ?? 'The import failed.'}</Problem>
          <p className="text-body text-ink-secondary">What was already copied stays. To carry on, connect Trello again and start it again. Nothing is copied twice, and a card you edited in StoryOS keeps your edit.</p>
          <div>
            <Button variant="secondary" onClick={onAgain}>
              Preview again to resume
            </Button>
          </div>
        </>
      ) : (
        <p className="text-body text-ink">{report ? outcomeLine(report) : 'Reading the report…'}</p>
      )}
      {report && <ReportView ws={ws} report={report} />}
    </div>
  );
}

function ReportView({ ws, report }: { ws: string; report: RunReport }) {
  const spaces = reportSpaces(report);
  return (
    <>
      {report.state === 'done' && (
        spaces.length > 0 ? (
          <div className="flex flex-col gap-1" data-testid="trello-report-spaces">
            <p className="text-body text-muted">{spaces.length === 1 ? 'The board became a database in this space:' : 'The boards became databases in these spaces:'}</p>
            <ul className="flex flex-col gap-0.5 text-body">
              {spaces.map((s) => (
                <li key={s.id}>
                  <Link href={`/w/${ws}/s/${s.id}`} className="text-ink underline underline-offset-2">{s.name}</Link>
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="text-body text-muted">
            Each board became a database. Find it in the sidebar, or <Link href={`/w/${ws}`} className="text-ink underline underline-offset-2">open the workspace</Link>.
          </p>
        )
      )}
      <ul className="flex flex-col gap-0.5 text-body text-ink-secondary" data-testid="trello-report-summary">
        {typeof report.counts.boards === 'number' && <li>{countWords(report.counts.boards, 'board')}</li>}
        {typeof report.counts.cards === 'number' && <li>{countWords(report.counts.cards, 'card')}</li>}
        {report.detail?.attachments && <li>{report.detail.attachments.stored.toLocaleString('en-US')} files copied into StoryOS{report.detail.attachments.kept_as_links > 0 ? `, ${report.detail.attachments.kept_as_links} links kept as links` : ''}</li>}
        {report.detail?.people && <li>{report.detail.people.matched_to_members} of {report.detail.people.seen} people matched to members; nobody was invited</li>}
      </ul>
      {connectionLine(report) && <p className="text-body text-muted" data-testid="trello-connection-line">{connectionLine(report)}</p>}
      {report.problems.length > 0 && (
        <div className="flex flex-col gap-1">
          <h3 className="text-body font-semibold text-ink">What went wrong</h3>
          {report.problems.map((p, i) => (
            <Problem key={i}>{p}</Problem>
          ))}
        </div>
      )}
      {report.did_not_come_across.length > 0 && (
        <div>
          <h3 className="mb-1 text-body font-semibold text-ink">What did not come across ({report.did_not_come_across.length})</h3>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="trello-report-skipped">
            {report.did_not_come_across.map((l, i) => (
              <li key={i}>
                <span className="text-ink">{l.what}</span>: {l.why}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
