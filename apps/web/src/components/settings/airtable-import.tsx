'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle } from 'lucide-react';
import { toast } from 'sonner';
import { api, apiErrorMessage } from '@/lib/api';
import { useDateFormat } from '@/lib/preferences';
import { Button } from '@/components/ui/button';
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
  type AirtableBase,
  type AirtablePreview,
  type RunReport,
  reportSpaces,
  type RunStatus,
} from '@/lib/airtable-import';

interface SourceRow {
  source: string;
  label: string;
  allowed: boolean;
  connected?: boolean;
  requires_role?: string;
}

function Section({ step, title, children }: { step: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mt-6 border-t border-border-default pt-5">
      <h2 className="mb-2 text-body font-semibold text-ink">
        {step}. {title}
      </h2>
      {children}
    </section>
  );
}

/** A problem that must not be skimmed past: a marker and ink-coloured words, not coloured text (the same as the Linear page). */
function Problem({ children }: { children: React.ReactNode }) {
  return (
    <p role="alert" className="flex gap-2 text-body text-ink">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-error" aria-hidden />
      <span>{children}</span>
    </p>
  );
}

/**
 * Ticket #548 — move a base in from Airtable: choose bases, preview, import, follow it, read what did not come across.
 *
 * It is the screen for the shared import routes (ticket #1503), so the order is the rule the API enforces: nothing is written until a
 * preview has been looked at, and the preview lists everything that will NOT come across BEFORE the Import button. The Import button is
 * never hidden: until it can work it is disabled and a sentence under it says what is missing.
 *
 * The run is followed through `?run=<id>`, so a reload, or opening the page again, shows the same import instead of a blank form.
 */
export function AirtableImport({ ws }: { ws: string }) {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const runId = runIdFromSearch(search.get('run'));

  const [chosen, setChosen] = useState<string[]>([]);
  const [countRows, setCountRows] = useState(true);
  const [preview, setPreview] = useState<AirtablePreview | null>(null);
  const [previewedItems, setPreviewedItems] = useState<string[] | null>(null);
  const [previewedCount, setPreviewedCount] = useState(true);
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
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'airtable') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const bases = useQuery({
    queryKey: ['import-airtable-bases', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'airtable' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: AirtableBase[] }).items;
    },
  });

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'airtable', items: chosen, options: { count_rows: countRows } } as never,
      } as never);
      if (error) throw error;
      return data as unknown as AirtablePreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewedItems(chosen);
      setPreviewedCount(countRows);
      setStartNote(null);
    },
    // A failed preview must not leave the last one on screen: it would read as the current numbers.
    onError: (e) => {
      setPreview(null);
      setPreviewedItems(null);
      toast.error(apiErrorMessage(e, 'Could not preview this base'));
    },
  });

  const follow = (id: string | null) => router.replace(id ? `${pathname}?run=${encodeURIComponent(id)}` : pathname, { scroll: false });

  const start = useMutation({
    mutationFn: async () => {
      const { data, error, response } = await api.POST('/api/v1/workspaces/{ws}/imports', {
        params: { path: { ws } },
        body: { preview_id: preview!.preview_id, source: 'airtable' } as never,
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
      void qc.invalidateQueries({ queryKey: ['import-airtable-run', ws] });
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const status = useQuery({
    queryKey: ['import-airtable-run', ws, runId],
    enabled: Boolean(runId),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}', { params: { path: { ws, source: 'airtable', run: runId! } } } as never);
      if (error) throw error;
      return data as unknown as RunStatus;
    },
    refetchInterval: (q) => (shouldPollRun(q.state.data) ? 2000 : false),
  });
  const finished = status.data && status.data.state !== 'running';
  const report = useQuery({
    queryKey: ['import-airtable-report', ws, runId],
    enabled: Boolean(runId) && Boolean(finished),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}/report', { params: { path: { ws, source: 'airtable', run: runId! } } } as never);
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
  const fresh = previewMatches(previewedItems, chosen, countRows, previewedCount);
  const pBlock = previewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose the bases to import">
        <p className="text-body text-muted">Only an admin can import from Airtable{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  return (
    <>
      <Section step={1} title="Choose the bases to import">
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect Airtable above and your bases are listed here.'}</p>}
        {connected && bases.isLoading && <p className="text-body text-muted">Reading your bases from Airtable…</p>}
        {connected && bases.error && <Problem>{apiErrorMessage(bases.error, 'Airtable would not list your bases. Check the token has the schema.bases:read scope.')}</Problem>}
        {connected && bases.data && bases.data.length === 0 && <p className="text-body text-muted">This token can see no bases. In Airtable, give it access to the base you want, then reload.</p>}
        {connected && bases.data && bases.data.length > 0 && (
          <ul className="flex flex-col gap-1" data-testid="airtable-bases">
            {bases.data.map((b) => (
              <li key={b.id}>
                <label className="flex cursor-pointer items-center gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
                  <input type="checkbox" checked={chosen.includes(b.id)} onChange={() => toggle(b.id)} disabled={liveRun} />
                  <span>{b.name}</span>
                </label>
              </li>
            ))}
          </ul>
        )}
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={countRows} onChange={(e) => setCountRows(e.target.checked)} />
          <span>
            Count the rows in the preview
            <span className="block text-label text-muted">Reading every table once uses about one Airtable call per 100 rows. Without it the preview needs two calls and shows no row counts.</span>
          </span>
        </label>
      </Section>

      <Section step={2} title="Preview what will happen">
        <p className="mb-3 text-body text-muted">The preview reads your base and writes nothing. It lists every field that will not come across.</p>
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

function PreviewView({ preview, stale, now }: { preview: AirtablePreview; stale: boolean; now: number }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="airtable-preview">
      {stale && <Problem>You changed the choice after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {previewHeadline(preview).join(' · ')}
      </p>
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({preview.will_not_come_across.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="airtable-wont-come">
          {preview.will_not_come_across.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">How each table and field maps ({preview.mapping.length} lines)</summary>
        <ul className="mt-2 flex flex-col gap-1 text-body text-ink-secondary">
          {preview.mapping.map((m, i) => (
            <li key={i}>
              <span className="text-ink">{m.from}</span> → {m.to}
              {m.note ? <span className="text-muted"> ({m.note})</span> : null}
            </li>
          ))}
        </ul>
      </details>
      {calls && (
        <p className="text-label text-muted">
          The import needs about {calls.import_estimate} Airtable calls; its limit is {calls.limit_for_the_run}. {calls.note}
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
      <p className="mt-4 text-body text-ink" role="status" data-testid="airtable-run-line">
        {runningLine(status)}
      </p>
    );
  }
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="airtable-report">
      {status.state === 'failed' ? (
        <>
          <Problem>{status.error ?? 'The import failed.'}</Problem>
          <p className="text-body text-ink-secondary">What was already copied stays. Starting again for the same base carries on from where it stopped and never duplicates a row.</p>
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
  const tables = report.detail?.tables ?? [];
  const spaces = reportSpaces(report);
  return (
    <>
      {report.state === 'done' && (
        spaces.length > 0 ? (
          <div className="flex flex-col gap-1" data-testid="airtable-report-spaces">
            <p className="text-body text-muted">{spaces.length === 1 ? 'The base became its own space:' : 'Each base became its own space:'}</p>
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
            Each base became its own space. Find it in the sidebar, or <Link href={`/w/${ws}`} className="text-ink underline underline-offset-2">open the workspace</Link>.
          </p>
        )
      )}
      {tables.length > 0 && (
        <ul className="flex flex-col gap-0.5 text-body text-ink-secondary">
          {tables.map((t, i) => (
            <li key={i}>
              {t.base} / {t.table}: {t.records.toLocaleString('en-US')} records
            </li>
          ))}
        </ul>
      )}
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
          <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="airtable-report-skipped">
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
