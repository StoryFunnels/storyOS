'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Dial } from '@/components/ui/dial';
import Link from 'next/link';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { useDatabase } from '@/components/table-view/use-table-data';
import { api, apiErrorMessage } from '@/lib/api';
import { useDatabases, useSpaces, useWorkspace } from '@/lib/queries';
import { ASKS, executeHire, hireOutcomeMessage, hireProblem, holdsSpaceTargets, initialHireDraft, targetSpaceIds } from '@/lib/runners/hire';
import type { AskKey, HireContext, HireDraft, HireField, HireIO, WorkTarget } from '@/lib/runners/hire';
import { canDeclareWriteGates, canSetupAgents } from '@/lib/runners/access';
import { HIRE_API_CAPABILITIES } from '@/lib/runners/hire-capabilities';
import type { Caps } from '@/lib/runners/hire-capabilities';
import { watchableDatabases } from '@/lib/runners/works-in';
import { runnerKeys, useAgents, useDatabaseFields, useMyUserId, useRunnerMutations, useRunners } from '@/lib/runners/queries';
import { hireState, ownerRunners } from '@/lib/runners/runs-on';
import { browserTimeZone, rebaseRules } from '@/lib/runners/wake-rules';
import type { WakeRule } from '@/lib/runners/wake-rules';
import { DIALS, dialWord, draftFrom, patchFrom } from '@/lib/runners/personality';
import type { AgentAvatarValue } from '@/lib/runners/personality';
import { uploadAgentAvatar } from '@/lib/runners/personality-queries';
import { canHireAgents } from '@/lib/runners/access';
import { AgentMark } from './agent-mark';
import { AvatarPicker } from './avatar-picker';
import type { AvatarChoice } from './avatar-picker';
import { RunsOnLine } from './runs-on-line';
import { WakeRulesEditor } from './wake-rules-editor';
import { WorksInPicker } from './works-in-picker';

function unwrap(result: { data?: unknown; error?: unknown }): unknown {
  if (result.error) throw result.error;
  return result.data;
}

/**
 * Tickets #1139 AC3 and #1196, now a PAGE (ticket #1519, the design's "Adjust"): the name, its picture, its job, how it comes across (three
 * dials and a few words), when it wakes, where it works, what it asks before, and where it runs, all on one screen, ending in Hire. It
 * shows the same "Runs on" line as the agent page and, with no Runner, says so in a sentence and carries on: hiring is NEVER blocked by
 * the lack of a Runner (the agent waits). What the page offers is what the API accepts today (`hire-capabilities.ts`), and what Hire does
 * is `executeHire` (`lib/runners/hire.ts`) and then, when a picture or a personality was set, one personality save: if a step after the
 * agent exists fails, the toast names exactly which settings did not apply.
 *
 * Pick (choosing a candidate, `pick-page.tsx`) is the page before this one; "start from blank" is this page, at `/agents/hire/blank`.
 * A picked candidate has its own page (`candidate-hire-page.tsx`), because hiring one goes through `candidates/{key}/hire`.
 */
export function HirePage({ ws }: { ws: string }) {
  const role = useWorkspace(ws).data?.role;
  const { dbId, loading } = useAgents(ws);
  const back = (
    <Link href={`/w/${ws}/agents`} className="w-fit text-label font-semibold text-primary-text hover:underline" data-testid="hire-back">
      ← Agents
    </Link>
  );
  if (loading || role === undefined) return <p className="p-6 text-body text-muted">Loading…</p>;
  // Nobody a guest or viewer: the same predicate as the button that leads here. And no Agents database yet means the list's own setup comes first.
  if (!canHireAgents(role) || !dbId) {
    return (
      <div className="mx-auto flex max-w-[780px] flex-col gap-3 p-4 sm:px-7 sm:py-8">
        {back}
        <p className="m-0 text-body text-muted" data-testid="hire-unavailable">
          {!canHireAgents(role) ? 'Hiring an agent is for members. Ask an admin to hire one for you.' : 'Agents are not set up in this workspace. Set them up from the Agents page first.'}
        </p>
      </div>
    );
  }
  return (
    <div className="mx-auto flex max-w-[780px] flex-col gap-[18px] p-4 sm:px-7 sm:py-8" data-testid="hire-page">
      {back}
      <div>
        <h1 className="m-0 text-[20px] font-bold leading-[24px] tracking-[-0.02em] text-ink">Hire an agent</h1>
        <p className="mt-0.5 text-body leading-normal text-muted">Shape who they are and how they work. Everything here can be changed on their page later.</p>
      </div>
      <HireCard ws={ws} agentsDbId={dbId} />
    </div>
  );
}

function HireCard({ ws, agentsDbId }: { ws: string; agentsDbId: string }) {
  const router = useRouter();
  const qc = useQueryClient();
  const me = useMyUserId();
  const role = useWorkspace(ws).data?.role;
  const db = useDatabase(ws, agentsDbId);
  const runners = useRunners(ws);
  const m = useRunnerMutations(ws);
  const spaces = useSpaces(ws);
  const databases = useDatabases(ws);
  const timeZone = useMemo(() => browserTimeZone(), []);

  const [initial] = useState(() => initialHireDraft());
  const [name, setName] = useState(initial.name);
  const [job, setJob] = useState(initial.job);
  const [wakes, setWakes] = useState<WakeRule[]>(initial.wakes);
  const [works, setWorks] = useState<WorkTarget[]>(initial.works);
  const [asks, setAsks] = useState<Record<AskKey, boolean>>(initial.asks);
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Ticket #1519: the picture and how it comes across. Nothing here is required: an untouched dial is absent, never 50.
  const [avatar, setAvatar] = useState<AvatarChoice | null>(null);
  const [look, setLook] = useState(() => draftFrom(undefined));
  const onClose = () => router.push(`/w/${ws}/agents`);

  // The person hiring becomes the agent's owner, so the menu is exactly their own Runners.
  const mine = ownerRunners(runners.data ?? [], me, me);
  const chosenId = picked === undefined ? (mine[0]?.id ?? null) : picked;
  const chosen = mine.find((r) => r.id === chosenId) ?? null;
  const state = hireState(chosen);

  // What a wake rule may watch: the databases named AND those inside a whole-space chip (ticket #1289 item 7).
  const workDbs = watchableDatabases(works, databases.data ?? []);
  const agentFields = (db.data?.fields ?? []) as unknown as HireField[];
  // A whole space is offered when the Agents database can hold it: it has `target_spaces`, or the person is an admin and the
  // hire call adds it first (`POST /agents/ensure` is admin-only). Never a row the API would refuse.
  const caps: Caps = { ...HIRE_API_CAPABILITIES, wholeSpaceTargets: holdsSpaceTargets(agentFields) || canSetupAgents(role) };
  const fieldsByDb = useDatabaseFields(ws, workDbs.map((w) => w.id));

  const draft: HireDraft = { name, job, wakes, works, asks, runnerId: chosen?.id ?? null };
  const ctx: HireContext = {
    fields: agentFields,
    agentsDatabaseId: agentsDbId,
    role,
    caps,
    spaceDatabaseIds: workDbs.map((w) => w.id),
    timeZone,
    databaseName: (id) => databases.data?.find((d) => d.id === id)?.name ?? 'record',
    fieldName: (dbId, fieldId) => fieldsByDb[dbId]?.find((f) => f.id === fieldId)?.displayName ?? 'field',
  };
  const problem = hireProblem(draft, ctx);
  const mayGate = canDeclareWriteGates(role);

  function setWorksAndRules(next: WorkTarget[]) {
    setWorks(next);
    setWakes((rules) => rebaseRules(rules, watchableDatabases(next, databases.data ?? []).map((w) => w.id)));
  }

  const io: HireIO = {
    createAgent: async (values) =>
      unwrap(await api.POST('/api/v1/workspaces/{ws}/databases/{db}/records', { params: { path: { ws, db: agentsDbId } }, body: { values } } as never)) as { id: string },
    createGate: async (body) => unwrap(await api.POST('/api/v1/workspaces/{ws}/agent-write-gates', { params: { path: { ws } }, body } as never)),
    createAutomation: async (databaseId, body) =>
      unwrap(await api.POST('/api/v1/workspaces/{ws}/databases/{db}/automations', { params: { path: { ws, db: databaseId } }, body } as never)),
    createBinding: async (body) => unwrap(await api.POST('/api/v1/workspaces/{ws}/agents/triggers', { params: { path: { ws } }, body } as never)),
    assignRunner: async (agentId, runnerId) => m.assign.mutateAsync({ agentId, runnerId }),
    describe: (e) => apiErrorMessage(e, 'it was refused'),
  };

  /** Only what was chosen: an untouched dial is absent, a blank box says nothing. null when there is nothing to save. */
  function personalityBody() {
    const p = patchFrom(look);
    const body: Record<string, unknown> = {};
    if (Object.keys(p.traits).length > 0) body.traits = p.traits;
    if (p.voice !== '') body.voice = p.voice;
    if (avatar) body.avatar = avatar.kind === 'builtin' ? { kind: 'builtin', key: avatar.key } : { kind: 'upload', file_id: avatar.file_id };
    return Object.keys(body).length > 0 ? body : null;
  }

  async function hire() {
    setBusy(true);
    try {
      // An Agents database that predates whole-space targets gets its `target_spaces` field first (idempotent, admin-only: the
      // picker only offered a space to someone who may do this).
      if (targetSpaceIds(works, caps).length > 0 && !holdsSpaceTargets(agentFields)) {
        unwrap(await api.POST('/api/v1/workspaces/{ws}/agents/ensure', { params: { path: { ws } } } as never));
        await qc.invalidateQueries({ queryKey: ['database', ws, agentsDbId] });
      }
      const outcome = await executeHire(draft, ctx, io);
      // Ticket #1519: the picture and personality are saved once the agent exists (the route needs its id). A failure here is named like
      // any other setting that did not apply, never a reason to undo a hire that worked.
      const body = personalityBody();
      if (body) {
        try {
          unwrap(await api.PATCH('/api/v1/workspaces/{ws}/agents/{agent}/personality', { params: { path: { ws, agent: outcome.agentId } }, body } as never));
        } catch (e) {
          outcome.failed.push({ what: 'Picture and personality', reason: apiErrorMessage(e, 'it was refused') });
        }
      }
      await qc.invalidateQueries({ queryKey: runnerKeys.agents(ws) });
      await qc.invalidateQueries({ queryKey: runnerKeys.summary(ws) });
      const message = hireOutcomeMessage(name, outcome);
      if (outcome.failed.length === 0) toast.success(message);
      else toast.warning(message, { duration: 20_000 });
      router.push(`/w/${ws}/agents/${outcome.agentId}`);
    } catch (e) {
      // Only the record itself throws: nothing was created.
      toast.error(apiErrorMessage(e, 'Could not hire it. Nothing was created. Try again.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-[18px]" data-testid="hire-card">
      <section className="flex flex-col gap-3 rounded-[var(--radius-card)] border border-border-default bg-card p-3.5" aria-label="Who they are">
        <div className="flex items-start gap-3">
          <AgentMark name={name.trim() || 'New agent'} avatar={avatar as AgentAvatarValue | null} size="lg" />
          <div className="min-w-0 flex-1">
            <label htmlFor="hire-name" className="text-body text-ink">
              Name
            </label>
            <Input id="hire-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Sales assistant" autoFocus />
          </div>
        </div>
        <div>
          <h2 className="m-0 mb-1.5 text-label font-semibold text-muted">Picture</h2>
          <AvatarPicker
            name={name.trim() || 'New agent'}
            value={avatar}
            onPick={setAvatar}
            onUpload={async (f) => {
              const id = await uploadAgentAvatar(ws, f);
              return { kind: 'upload', file_id: id, url: URL.createObjectURL(f) };
            }}
          />
        </div>
        <div>
          <label htmlFor="hire-job" className="text-body text-ink">
            Its job
          </label>
          <Textarea id="hire-job" rows={2} className="min-h-[52px]" value={job} onChange={(e) => setJob(e.target.value)} placeholder="Follow up on deals that went quiet and draft the next email for me" />
        </div>
        <div>
          <h2 className="m-0 mb-1 text-label font-semibold text-muted">How they come across</h2>
          <div className="flex flex-col gap-1.5">
            {DIALS.map((d) => (
              <div key={d.key} className="flex items-center gap-2">
                <div className="min-w-0 flex-1">
                  <Dial low={d.low} high={d.high} label={d.label} value={look.traits[d.key]} onChange={(v) => setLook((s) => ({ ...s, traits: { ...s.traits, [d.key]: v } }))} valueText={dialWord(d, look.traits[d.key])} />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={look.traits[d.key] === undefined}
                  aria-label={`Clear ${d.label}`}
                  onClick={() =>
                    setLook((s) => {
                      const traits = { ...s.traits };
                      delete traits[d.key];
                      return { ...s, traits };
                    })
                  }
                >
                  Clear
                </Button>
              </div>
            ))}
          </div>
          <p className="m-0 mt-1 text-label text-muted">A dial you leave alone is not said to them at all.</p>
        </div>
        <div>
          <label htmlFor="hire-voice" className="mb-1 block text-label font-semibold text-muted">
            How they work, in their own words
          </label>
          <Textarea id="hire-voice" rows={3} value={look.voice} onChange={(e) => setLook((s) => ({ ...s, voice: e.target.value }))} placeholder="I keep follow-ups to three lines. I never promise a start date." />
        </div>
      </section>
      <section className="flex flex-col gap-2.5 rounded-[var(--radius-card)] border border-border-default bg-card p-3.5" aria-label="When and where">
      <div>
        <div className="mb-1 text-body text-ink">Wakes when</div>
        <WakeRulesEditor
          rules={wakes}
          onChange={setWakes}
          works={workDbs}
          fieldsByDb={fieldsByDb}
          agentsDbId={agentsDbId}
          role={role}
          timeZone={timeZone}
        />
      </div>
      <div>
        <div className="mb-1 text-body text-ink">Works in</div>
        <WorksInPicker works={works} onChange={setWorksAndRules} spaces={spaces.data ?? []} databases={databases.data ?? []} caps={caps} />
      </div>
      <div>
        <div className="mb-1 text-body text-ink">Asks before</div>
        <div className="flex flex-col gap-1" data-testid="asks-before">
          {ASKS.filter((a) => !a.gate || mayGate).map((a) => (
            <label key={a.key} className="flex items-center gap-2 text-body text-ink">
              <input type="checkbox" checked={asks[a.key]} onChange={(e) => setAsks((s) => ({ ...s, [a.key]: e.target.checked }))} />
              {a.label}
            </label>
          ))}
        </div>
        {!mayGate && role !== undefined && <p className="mb-0 mt-1 text-label text-muted">Holding changes to records for approval is set by a workspace admin.</p>}
      </div>
      <p className="m-0 text-label text-muted">Reports to you. Its page shows all of this; wake rules are changed per database, in Automations.</p>
      <div>
        <RunsOnLine
          assigned={chosen ? { id: chosen.id, name: chosen.name } : null}
          runners={mine}
          canChange
          now={new Date()}
          onPick={(id) => setPicked(id)}
          onAdd={() => {
            router.push(`/w/${ws}/settings/runners?add=1`);
          }}
        />
        {state.note && <p className="mb-0 mt-1.5 text-label text-muted">{state.note}</p>}
      </div>
      </section>
      {problem && (
        <p role="status" className="m-0 text-label text-warning-text" data-testid="hire-problem">
          {problem}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" size="sm" disabled={busy || problem !== null} onClick={() => void hire()}>
          Hire
        </Button>
      </div>
    </div>
  );
}
