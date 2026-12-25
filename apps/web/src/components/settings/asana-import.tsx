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
  ASANA_START_FAILURE_WORDS,
  DEFAULT_MAX_CALLS,
  MAX_MAX_CALLS,
  MIN_MAX_CALLS,
  SEVERAL_PROJECTS_NOTE,
  asanaHeadline,
  asanaOutcomeLine,
  asanaPreviewBlocker,
  asanaPreviewMatches,
  asanaReportFacts,
  asanaRunningLine,
  callLimitWords,
  chooserRows,
  coveredByChoice,
  parseCallLimit,
  sectionsNote,
  sizeWords,
  type AsanaItem,
  type AsanaPreview,
  type AsanaReport,
  type AsanaRunStatus,
  type PreviewedChoice,
} from '@/lib/asana-import';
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
 * Ticket #1505 (web half) — move Asana workspaces, teams and projects in: choose, preview, import, follow it, read what did not come across.
 *
 * The same screen as ClickUp's and Notion's, on the same shared import routes (ticket #1503) and the same shared run and report view
 * (`import-run.tsx`): nothing is written until a preview has been looked at, the preview lists everything that will NOT come across BEFORE the
 * Import button, and the Import button is never hidden: until it can work it is disabled and a sentence under it says what is missing.
 * What is Asana's own: a task in several chosen projects arrives once (said before the list and again in the preview), and the report counts
 * the sections that were not used as Status.
 *
 * The Asana token is entered on the connection card above and nowhere here: this screen never holds, sends or shows it.
 */
export function AsanaImport({ ws }: { ws: string }) {
  const { runId, follow, status, report, liveRun } = useImportRun<AsanaRunStatus, AsanaReport>(ws, 'asana');

  const [chosen, setChosen] = useState<string[]>([]);
  const [comments, setComments] = useState(true);
  const [files, setFiles] = useState(true);
  const [limitText, setLimitText] = useState(String(DEFAULT_MAX_CALLS));
  const limit = parseCallLimit(limitText);
  const [preview, setPreview] = useState<AsanaPreview | null>(null);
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
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'asana') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const items = useQuery({
    queryKey: ['import-asana-items', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'asana' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: AsanaItem[] }).items;
    },
  });
  const rows = chooserRows(items.data ?? []);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'asana', items: chosen, options: { comments, files, max_api_calls: limit } } as never,
      } as never);
      if (error) throw error;
      return data as unknown as AsanaPreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewed({ items: chosen, comments, files, limit: limit ?? DEFAULT_MAX_CALLS });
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
        body: { preview_id: preview!.preview_id, source: 'asana' } as never,
      } as never);
      return { data: data as unknown as { run_id: string } | undefined, error, status: response?.status ?? null };
    },
    onSuccess: ({ data, error, status: code }) => {
      if (error || !data) {
        const message = apiErrorMessage(error, 'Could not start the import');
        const words = ASANA_START_FAILURE_WORDS[classifyStartFailure(code, message)];
        setStartNote(words ?? message);
        return;
      }
      setStartNote(null);
      follow(data.run_id);
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const fresh = asanaPreviewMatches(previewed, { items: chosen, comments, files, limit });
  const pBlock = asanaPreviewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending, limitOk: limit !== null });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose what to import">
        <p className="text-body text-muted">Only an admin can import from Asana{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  return (
    <>
      <Section step={1} title="Choose what to import">
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect Asana above and your workspaces, teams and projects are listed here.'}</p>}
        {connected && items.isLoading && <p className="text-body text-muted">Reading your workspaces from Asana…</p>}
        {connected && items.error && <Problem>{apiErrorMessage(items.error, 'Asana would not list your workspaces. Check the token and try again.')}</Problem>}
        {connected && items.data && items.data.length === 0 && <p className="text-body text-muted">This token can see no workspaces. In Asana, make sure the person who made the token can open the project you want, then reload.</p>}
        {connected && rows.length > 0 && (
          <>
            <p className="mb-2 text-label text-muted">Choose a whole workspace, a team, or single projects. A workspace brings every team and project in it. {SEVERAL_PROJECTS_NOTE}</p>
            <ul className="flex flex-col gap-1" data-testid="asana-items">
              {rows.map((r) => {
                const covered = coveredByChoice(r, chosen);
                const bringsBelow = !covered && chosen.includes(r.item.id) && rows.some((x) => x.coveredBy.includes(r.item.id));
                return (
                  <li key={r.item.id} style={{ paddingLeft: `${r.depth * 20}px` }}>
                    <label className="flex cursor-pointer items-center gap-2 text-body text-ink [@media(hover:none)_and_(pointer:coarse)]:min-h-11">
                      <input type="checkbox" checked={covered || chosen.includes(r.item.id)} onChange={() => toggle(r.item.id)} disabled={liveRun || covered} />
                      <span className="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-2">
                        <span className={r.depth === 0 ? 'font-semibold' : undefined}>{r.label}</span>
                        <span className="text-label text-muted">
                          {r.item.kind === 'workspace' ? 'Workspace' : r.item.kind === 'team' ? 'Team' : 'Project'} · {sizeWords(r.item, preview)}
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
            <span className="block text-label text-muted">Asana can only give a task&apos;s comments one task at a time, so this costs one Asana call per task. Without comments the import is much shorter.</span>
          </span>
        </label>
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={files} onChange={(e) => setFiles(e.target.checked)} />
          <span>
            Bring the files
            <span className="block text-label text-muted">Also one Asana call per task. Files Asana hosts are copied into StoryOS; files kept at another service are listed in the report, not copied.</span>
          </span>
        </label>
        <div className="mt-3 flex flex-col gap-1">
          <label htmlFor="asana-max-calls" className="text-body text-ink">
            Most Asana calls this import may use
          </label>
          <Input id="asana-max-calls" inputMode="numeric" className="w-32" value={limitText} onChange={(e) => setLimitText(e.target.value)} aria-invalid={limit === null} data-testid="asana-max-calls" />
          <p className="text-label text-muted">
            Asana limits the calls a token may make each minute, so the import is paced. If it reaches this number it stops before the call that would pass it, keeps what it copied, and carries on from there when you start it again. From {MIN_MAX_CALLS} to {MAX_MAX_CALLS.toLocaleString('en-US')}; {DEFAULT_MAX_CALLS.toLocaleString('en-US')} is the default.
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

function PreviewView({ preview, stale, now }: { preview: AsanaPreview; stale: boolean; now: number }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="asana-preview">
      {stale && <Problem>You changed the choice or the options after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {asanaHeadline(preview).join(' · ')}
      </p>
      {preview.detail?.task_counts && <p className="text-label text-muted">{preview.detail.task_counts}</p>}
      <p className="text-body text-ink-secondary">{SEVERAL_PROJECTS_NOTE}</p>
      {calls && (
        <div className="flex flex-col gap-1" data-testid="asana-call-limit">
          {callLimitWords(calls).map((line, i) => (
            <p key={i} className="text-body text-ink-secondary">
              {line}
            </p>
          ))}
        </div>
      )}
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({preview.will_not_come_across.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="asana-wont-come">
          {preview.will_not_come_across.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">How each project, section and field maps ({preview.mapping.length} {preview.mapping.length === 1 ? 'line' : 'lines'})</summary>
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

function RunView({ ws, status, statusError, report, onAgain }: { ws: string; status: AsanaRunStatus | undefined; statusError: unknown; report: AsanaReport | undefined; onAgain: () => void }) {
  return (
    <ImportRunView<AsanaRunStatus, AsanaReport>
      ws={ws}
      testId="asana"
      status={status}
      statusError={statusError}
      report={report}
      runningLine={asanaRunningLine}
      outcomeLine={asanaOutcomeLine}
      spacesLine={(r) => <ImportSpacesLine ws={ws} report={r} label="Each Asana workspace became its own space." one="The workspace became its own space:" many="Each workspace became its own space:" />}
      body={(r) => {
        const projects = r.detail?.projects ?? [];
        const sections = sectionsNote(r);
        return (
          <>
            {projects.length > 0 && (
              <ul className="flex flex-col gap-0.5 text-body text-ink-secondary">
                {projects.map((p, i) => (
                  <li key={i}>
                    {[p.space, p.folder, p.project].filter(Boolean).join(' / ')}: {p.tasks.toLocaleString('en-US')} tasks
                    {p.asana_count !== null && p.asana_count !== p.tasks ? ` (Asana said ${p.asana_count.toLocaleString('en-US')})` : ''}
                  </li>
                ))}
              </ul>
            )}
            {sections && (
              <div data-testid="asana-sections">
                <p className="text-body text-ink-secondary">{sections.line}</p>
                {sections.examples.length > 0 && (
                  <ul className="mt-1 flex list-disc flex-col gap-0.5 pl-5 text-label text-muted">
                    {sections.examples.map((e, i) => (
                      <li key={i}>{e}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        );
      }}
      facts={asanaReportFacts}
      onAgain={onAgain}
    />
  );
}
