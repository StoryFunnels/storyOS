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
  MONDAY_START_FAILURE_WORDS,
  DEFAULT_MAX_CALLS,
  MAX_MAX_CALLS,
  MIN_MAX_CALLS,
  complexityWords,
  DAILY_LIMITS,
  mondayHeadline,
  wontComeLine,
  skippedRow,
  mondayOutcomeLine,
  mondayPreviewBlocker,
  mondayPreviewMatches,
  mondayReportFacts,
  mondayRunningLine,
  callLimitWords,
  chooserRows,
  coveredByChoice,
  parseCallLimit,
  sizeWords,
  type MondayItem,
  type MondayPreview,
  type MondayReport,
  type MondayRunStatus,
  type PreviewedChoice,
} from '@/lib/monday-import';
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
 * Ticket #1506 (web half) — move monday.com workspaces and boards in: choose, preview, import, follow it, read what did not come across.
 *
 * The same screen as ClickUp's, Notion's and Asana's, on the same shared import routes (ticket #1503) and the same shared run and report view
 * (`import-run.tsx`): nothing is written until a preview has been looked at, the preview lists everything that will NOT come across BEFORE the
 * Import button, and the Import button is never hidden: until it can work it is disabled and a sentence under it says what is missing.
 * What is monday.com's own: a workspace takes every board in it, the daily call limit of the plan and the complexity cost are said in the
 * preview, and the complexity figure is drawn as "at least".
 *
 * The monday.com token is entered on the connection card above and nowhere here: this screen never holds, sends or shows it.
 */
export function MondayImport({ ws }: { ws: string }) {
  const { runId, follow, status, report, liveRun } = useImportRun<MondayRunStatus, MondayReport>(ws, 'monday');

  const [chosen, setChosen] = useState<string[]>([]);
  const [updates, setUpdates] = useState(true);
  const [subitems, setSubitems] = useState(true);
  const [limitText, setLimitText] = useState(String(DEFAULT_MAX_CALLS));
  const limit = parseCallLimit(limitText);
  const [preview, setPreview] = useState<MondayPreview | null>(null);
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
      return (data as unknown as { sources: SourceRow[] }).sources.find((s) => s.source === 'monday') ?? null;
    },
  });
  const allowed = sources.data?.allowed ?? true;
  const connected = Boolean(sources.data?.connected);

  const items = useQuery({
    queryKey: ['import-monday-items', ws],
    enabled: connected,
    retry: false,
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/imports/sources/{source}/items', { params: { path: { ws, source: 'monday' } } } as never);
      if (error) throw error;
      return (data as unknown as { items: MondayItem[] }).items;
    },
  });
  const rows = chooserRows(items.data ?? []);

  const toggle = (id: string) => setChosen((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  const runPreview = useMutation({
    mutationFn: async () => {
      const { data, error } = await api.POST('/api/v1/workspaces/{ws}/imports/previews', {
        params: { path: { ws } },
        body: { source: 'monday', items: chosen, options: { updates, subitems, max_api_calls: limit } } as never,
      } as never);
      if (error) throw error;
      return data as unknown as MondayPreview;
    },
    onSuccess: (p) => {
      setPreview(p);
      setPreviewed({ items: chosen, updates, subitems, limit: limit ?? DEFAULT_MAX_CALLS });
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
        body: { preview_id: preview!.preview_id, source: 'monday' } as never,
      } as never);
      return { data: data as unknown as { run_id: string } | undefined, error, status: response?.status ?? null };
    },
    onSuccess: ({ data, error, status: code }) => {
      if (error || !data) {
        const message = apiErrorMessage(error, 'Could not start the import');
        const words = MONDAY_START_FAILURE_WORDS[classifyStartFailure(code, message)];
        setStartNote(words ?? message);
        return;
      }
      setStartNote(null);
      follow(data.run_id);
    },
    onError: (e) => setStartNote(apiErrorMessage(e, 'Could not start the import')),
  });

  const fresh = mondayPreviewMatches(previewed, { items: chosen, updates, subitems, limit });
  const pBlock = mondayPreviewBlocker({ connected, chosen: chosen.length, busy: runPreview.isPending, limitOk: limit !== null });
  const sBlock = startBlocker({ preview, stale: preview !== null && !fresh, now, busy: start.isPending, liveRun });

  if (!allowed) {
    return (
      <Section step={1} title="Choose what to import">
        <p className="text-body text-muted">Only an admin can import from monday.com{sources.data?.requires_role ? ` (it needs the ${sources.data.requires_role} role)` : ''}. Ask one to do it, or to make you an admin.</p>
      </Section>
    );
  }

  return (
    <>
      <Section step={1} title="Choose what to import">
        {!connected && <p className="text-body text-muted">{sources.isLoading ? 'Checking the connection…' : 'Connect monday.com above and your workspaces and boards are listed here.'}</p>}
        {connected && items.isLoading && <p className="text-body text-muted">Reading your boards from monday.com…</p>}
        {connected && items.error && <Problem>{apiErrorMessage(items.error, 'monday.com would not list your boards. Check the token and try again.')}</Problem>}
        {connected && items.data && items.data.length === 0 && <p className="text-body text-muted">This token can see no boards. In monday.com, make sure the person who made the token can open the board you want, then reload.</p>}
        {connected && rows.length > 0 && (
          <>
            <p className="mb-2 text-label text-muted">Choose a whole workspace or single boards. A workspace brings every board in it.</p>
            <ul className="flex flex-col gap-1" data-testid="monday-items">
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
                          {r.item.kind === 'workspace' ? 'Workspace' : 'Board'} · {sizeWords(r.item, r.item.kind === 'workspace' ? rows.filter((x) => x.coveredBy.includes(r.item.id)).map((x) => x.item) : [])}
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
          <input type="checkbox" className="mt-1" checked={updates} onChange={(e) => setUpdates(e.target.checked)} />
          <span>
            Bring the updates
            <span className="block text-label text-muted">monday.com calls an item&apos;s comments updates; they come across as comments, with their replies. They are read 25 items a call, so this adds calls. Without updates the import is shorter.</span>
          </span>
        </label>
        <label className="mt-3 flex cursor-pointer items-start gap-2 text-body text-ink">
          <input type="checkbox" className="mt-1" checked={subitems} onChange={(e) => setSubitems(e.target.checked)} />
          <span>
            Bring the subitems
            <span className="block text-label text-muted">Each board with subitems gets a second database for them, linked to the parent item.</span>
          </span>
        </label>
        <div className="mt-3 flex flex-col gap-1">
          <label htmlFor="monday-max-calls" className="text-body text-ink">
            Most monday.com calls this import may use
          </label>
          <Input id="monday-max-calls" inputMode="numeric" className="w-32" value={limitText} onChange={(e) => setLimitText(e.target.value)} aria-invalid={limit === null} data-testid="monday-max-calls" />
          <p className="text-label text-muted">
            monday.com also limits the calls an account may make each day, by plan, and the preview says how many this import needs. If it reaches this number it stops before the call that would pass it, keeps what it copied, and carries on from there when you start it again. From {MIN_MAX_CALLS} to {MAX_MAX_CALLS.toLocaleString('en-US')}; {DEFAULT_MAX_CALLS.toLocaleString('en-US')} is the default.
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

function PreviewView({ preview, stale, now }: { preview: MondayPreview; stale: boolean; now: number }) {
  const { time } = useDateFormat();
  const expired = previewExpired(preview.expires_at, now);
  const calls = preview.detail?.api_calls;
  const complexity = preview.detail?.complexity;
  // The per-plan list is said once, in the disclosure above; the API's own line for it would repeat it.
  const wont = preview.will_not_come_across.filter((l) => !l.startsWith("monday.com limits each account's API calls per day")).map(wontComeLine);
  return (
    <div className="mt-4 flex flex-col gap-4" data-testid="monday-preview">
      {stale && <Problem>You changed the choice or the options after this preview, so it describes something else. Preview again before importing.</Problem>}
      <p className="text-body text-ink">
        <strong className="font-semibold">Would create:</strong> {mondayHeadline(preview).join(' · ')}
      </p>
      {preview.detail?.item_counts && <p className="text-label text-muted">{preview.detail.item_counts}</p>}
      {calls && (
        <div className="flex flex-col gap-1" data-testid="monday-call-limit">
          {callLimitWords(calls).map((line, i) => (
            <p key={i} className="text-body text-ink-secondary">
              {line}
            </p>
          ))}
        </div>
      )}
      {complexity && (
        <div className="flex flex-col gap-1" data-testid="monday-complexity">
          {complexityWords(complexity).map((line, i) => (
            <p key={i} className="text-body text-ink-secondary">
              {line}
            </p>
          ))}
        </div>
      )}
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">monday.com&apos;s limits by plan</summary>
        <p className="mt-2 text-body text-ink-secondary">Calls a day: {DAILY_LIMITS.map(([plan, n]) => `${plan} ${n.toLocaleString('en-US')}`).join(', ')}; the count resets at midnight UTC. Complexity: {complexity?.limits ?? 'a personal token has 10 million complexity points a minute, one query at most 5 million'}. From monday.com&apos;s developer pages on rate limits, as read by the import on 2026-12-24.</p>
      </details>
      <div>
        <h3 className="mb-1 text-body font-semibold text-ink">What will not come across ({wont.length})</h3>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-body text-ink-secondary" data-testid="monday-wont-come">
          {wont.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      </div>
      <details>
        <summary className="cursor-pointer text-body font-medium text-ink">How each board and column maps ({preview.mapping.length} {preview.mapping.length === 1 ? 'line' : 'lines'})</summary>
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

function RunView({ ws, status, statusError, report, onAgain }: { ws: string; status: MondayRunStatus | undefined; statusError: unknown; report: MondayReport | undefined; onAgain: () => void }) {
  return (
    <ImportRunView<MondayRunStatus, MondayReport>
      ws={ws}
      testId="monday"
      status={status}
      statusError={statusError}
      report={report}
      runningLine={mondayRunningLine}
      outcomeLine={mondayOutcomeLine}
      spacesLine={(r) => <ImportSpacesLine ws={ws} report={r} label="Each monday.com workspace became its own space." one="The workspace became its own space:" many="Each workspace became its own space:" />}
      body={(r) => {
        const boards = r.detail?.boards ?? [];
        return boards.length > 0 ? (
          <ul className="flex flex-col gap-0.5 text-body text-ink-secondary">
            {boards.map((b, i) => (
              <li key={i}>
                {[b.workspace, b.board].filter(Boolean).join(' / ')}: {b.items.toLocaleString('en-US')} items{b.subitems > 0 ? `, ${b.subitems.toLocaleString('en-US')} subitems` : ''}
                {b.monday_count !== null && b.monday_count !== b.items ? ` (monday.com said ${b.monday_count.toLocaleString('en-US')})` : ''}
              </li>
            ))}
          </ul>
        ) : null;
      }}
      skipped={(r) => r.did_not_come_across.map(skippedRow)}
      facts={mondayReportFacts}
      onAgain={onAgain}
    />
  );
}
