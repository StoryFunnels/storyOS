'use client';

import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, apiErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { reportSpaces, runIdFromSearch, shouldPollRun, type RunState } from '@/lib/airtable-import';
import { ImportProblem as Problem } from './import-parts';

/** What every import source's run status and report share (the shell, ticket #1503, fixes this shape). */
export interface RunStatusBase {
  run_id: string;
  state: RunState;
  error?: string | null;
}
export interface ReportBase {
  state: RunState;
  problems: string[];
  did_not_come_across: Array<{ what: string; why: string }>;
  detail?: { spaces?: Array<{ id: string; name: string }> };
}

/**
 * Following a run, for any source on the shared import routes (ticket #1503): the run id lives in `?run=<id>`, so a reload or opening the
 * page again shows the same import; the status is polled while it runs; the report is read once it has finished. Ticket #258 took this
 * out of the ClickUp screen so Notion (and the sources after it) follow a run the same way instead of copying it.
 */
export function useImportRun<S extends RunStatusBase, R extends ReportBase>(ws: string, source: string) {
  const qc = useQueryClient();
  const router = useRouter();
  const pathname = usePathname();
  const search = useSearchParams();
  const runId = runIdFromSearch(search.get('run'));
  const follow = (id: string | null) => router.replace(id ? `${pathname}?run=${encodeURIComponent(id)}` : pathname, { scroll: false });

  const status = useQuery({
    queryKey: ['import-run', source, ws, runId],
    enabled: Boolean(runId),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}', { params: { path: { ws, source, run: runId! } } } as never);
      if (error) throw error;
      return data as unknown as S;
    },
    refetchInterval: (q) => (shouldPollRun(q.state.data as never) ? 2000 : false),
  });
  const finished = status.data && status.data.state !== 'running';
  const report = useQuery({
    queryKey: ['import-report', source, ws, runId],
    enabled: Boolean(runId) && Boolean(finished),
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/runs/{source}/{run}/report', { params: { path: { ws, source, run: runId! } } } as never);
      if (error) throw error;
      return data as unknown as R;
    },
  });
  // The sidebar shows the new spaces once the run is over.
  const state = status.data?.state;
  useEffect(() => {
    if (state === 'done') void qc.invalidateQueries();
  }, [state, qc]);

  return { runId, follow, status, report, liveRun: state === 'running' };
}

/** How the report names the spaces the import made: one link each when the API lists them, the workspace home when it does not. */
export function ImportSpacesLine({ ws, report, label, one, many }: { ws: string; report: ReportBase; label: string; one: string; many: string }) {
  const spaces = reportSpaces(report);
  if (report.state !== 'done') return null;
  return spaces.length > 0 ? (
    <div className="flex flex-col gap-1" data-testid="import-report-spaces">
      <p className="text-body text-muted">{spaces.length === 1 ? one : many}</p>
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
      {label} Find it in the sidebar, or <Link href={`/w/${ws}`} className="text-ink underline underline-offset-2">open the workspace</Link>.
    </p>
  );
}

/**
 * The run, as one block under the Import button: the running line, or the failure and how to resume, or the outcome and the report. What
 * differs per source comes in as props (the running and outcome sentences, the source's own lines `body`, the facts), so the order and
 * the honesty rules stay in one place: problems first, then everything that did not come across.
 */
export function ImportRunView<S extends RunStatusBase, R extends ReportBase>({
  ws,
  testId,
  status,
  statusError,
  report,
  runningLine,
  outcomeLine,
  spacesLine,
  body,
  facts,
  hiddenProblem,
  skipped,
  onAgain,
}: {
  ws: string;
  testId: string;
  status: S | undefined;
  statusError: unknown;
  report: R | undefined;
  runningLine: (s: S) => string;
  outcomeLine: (r: R) => string;
  spacesLine: (r: R) => React.ReactNode;
  body?: (r: R) => React.ReactNode;
  facts: (r: R) => string[];
  /** A problem line the source shows in its own list instead (so it is not said twice). */
  hiddenProblem?: (r: R, line: string) => boolean;
  /** The source's own wording for the "did not come across" list, when the API's lines are not what a person reads. */
  skipped?: (r: R) => Array<{ what: string; why: string }>;
  onAgain: () => void;
}) {
  void ws;
  if (statusError) return <div className="mt-4"><Problem>{apiErrorMessage(statusError, 'Could not read this import. Reload the page to try again.')}</Problem></div>;
  if (!status) return <p className="mt-4 text-body text-muted">Reading the import…</p>;
  if (status.state === 'running') {
    return (
      <p className="mt-4 text-body text-ink" role="status" data-testid={`${testId}-run-line`}>
        {runningLine(status)}
      </p>
    );
  }
  const problems = report ? report.problems.filter((p) => !(hiddenProblem?.(report, p) ?? false)) : [];
  const lines = report ? facts(report) : [];
  const notCome = report ? (skipped?.(report) ?? report.did_not_come_across) : [];
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid={`${testId}-report`}>
      {status.state === 'failed' ? (
        <>
          <Problem>{status.error ?? 'The import failed.'}</Problem>
          <p className="text-body text-ink-secondary">What was already copied stays. Starting again for the same choice carries on from where it stopped and never duplicates anything.</p>
          <div>
            <Button variant="secondary" onClick={onAgain}>
              Preview again to resume
            </Button>
          </div>
        </>
      ) : (
        <p className="text-body text-ink">{report ? outcomeLine(report) : 'Reading the report…'}</p>
      )}
      {report && (
        <>
          {spacesLine(report)}
          {body?.(report)}
          {lines.length > 0 && (
            <ul className="flex flex-col gap-0.5 text-body text-ink-secondary">
              {lines.map((f, i) => (
                <li key={i}>{f}</li>
              ))}
            </ul>
          )}
          {problems.length > 0 && (
            <div className="flex flex-col gap-1">
              <h3 className="text-body font-semibold text-ink">What went wrong</h3>
              {problems.map((p, i) => (
                <Problem key={i}>{p}</Problem>
              ))}
            </div>
          )}
          {notCome.length > 0 && (
            <div>
              <h3 className="mb-1 text-body font-semibold text-ink">What did not come across ({notCome.length})</h3>
              <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid={`${testId}-report-skipped`}>
                {notCome.map((l, i) => (
                  <li key={i}>
                    <span className="text-ink">{l.what}</span>: {l.why}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </div>
  );
}
