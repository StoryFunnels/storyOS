'use client';

import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MousePointerClick, Play, Zap } from 'lucide-react';
import { toast } from 'sonner';
import { AUTOMATION_TOP_N_LIMIT_CEILING } from '@storyos/schemas';
import { api, API_URL, apiErrorMessage } from '@/lib/api';
import { usePdfExportStatus } from '@/components/automations/attach-pdf-editor';
import { usesAttachPdf } from '@/lib/attach-pdf';
import { useSession } from '@/lib/auth-client';
import { useDateFormat } from '@/lib/preferences';
import { ButtonActionsEditor } from '@/components/table-view/button-actions-editor';
import type { ButtonAction } from '@/components/table-view/button-actions-editor';
import { useDatabase, useMailConnections, useMembers } from '@/components/table-view/use-table-data';
import { FlowDiagramEditor } from '@/components/automations/flow-diagram-editor';
import { availableRecipes } from '@/components/automation-recipes';
import type { Field } from '@/components/table-view/use-table-data';
import { DateOperandEditor, opsForField, SortButton } from '@/components/views/view-toolbar';
import type { SortSpec } from '@/components/views/sort-config';
import { FlowDiagram } from '@/components/automations/flow-diagram';
import { triggerLabel, weekdaysLabel } from '@/components/automations/flow-diagram-model';
import type { DiagramCondition, DiagramRule, DiagramTrigger } from '@/components/automations/flow-diagram-model';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { DialogContent } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { minutesDraft } from '@/lib/schedule-form';
import { ScheduleCadenceControls } from '@/components/automations/schedule-cadence-controls';
import { Label } from '@/components/ui/label';
import { Segmented } from '@/components/ui/segmented';
import { cn } from '@/lib/utils';
import { useBackLayer } from '@/lib/back-layers';
import { CATEGORY_CHOICES } from '@/components/views/category-filter';
import { EmptyState } from '@/components/ui/empty-state';
import { canTakeOver, OwnerFlag, takeOverAutomation, withTakenOver } from '@/components/automations/owner-flag';
import type { NeedsNewOwnerReason, TakeOverClient } from '@/components/automations/owner-flag';

/* #738 — stable identity across renders. */
const ACTIONS_VIEW_OPTIONS = [
  { value: 'list' as const, label: 'List' },
  { value: 'canvas' as const, label: 'Canvas' },
];

type ScheduleSettings = Pick<Rule['trigger'], 'minutes' | 'weekday' | 'weekdays' | 'between' | 'timezone'>;

interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  trigger: {
    type: string;
    field_id?: string;
    /** #270 — set only when trigger.type is 'record_linked'. */
    relation_field_id?: string;
    direction?: 'link' | 'unlink';
    every?: string;
    at?: string;
    weekday?: number;
    minutes?: number;
    timezone?: string;
    weekdays?: number[];
    between?: { from: string; to: string };
  };
  condition: { field: string; op: string; value?: unknown } | null;
  actions: ButtonAction[];
  failureStreak: number;
  /** #392/#583 — a schedule-only "top N" selection; null on every other trigger. */
  sort?: SortSpec[] | null;
  topNLimit?: number | null;
  /** MN-254: set only while trigger.type is "webhook_received". */
  hookToken?: string | null;
  hookSecret?: string | null;
  lastHookPayload?: unknown;
  lastHookAt?: string | null;
  /** Ticket #1361 — the owner every run acts as, and the API's read of whether that owner can still run it (never stored). */
  createdBy?: string | null;
  needsNewOwner?: boolean;
  needsNewOwnerReason?: NeedsNewOwnerReason | null;
}

interface Run {
  id: string;
  status: string;
  error: string | null;
  durationMs: number | null;
  createdAt: string;
}

/** Thin rule-level wrapper over the shared `triggerLabel` (#283): adds the
 * schedule-only top-N suffix, which is a rule fact, not a trigger fact. */
function triggerSentence(rule: Rule, fields: Field[]): string {
  const base = triggerLabel(rule.trigger, fields);
  if (rule.trigger.type === 'schedule' && rule.topNLimit) return `${base} — top ${rule.topNLimit}`;
  return base;
}

/** The public endpoint lives on the API host, not the web app's own origin. */
function hookUrl(ws: string, hookToken: string): string {
  return `${API_URL.replace(/\/$/, '')}/api/v1/hooks/${ws}/${hookToken}`;
}

/**
 * #703 — save()'s trigger-building ternary, extracted so it's unit-testable
 * without rendering the form: it previously had no `record_linked` branch at
 * all, silently falling through to `{ type: triggerType }` and dropping the
 * schema-required `relation_field_id` (plus the optional `direction`) on
 * every save, a 422 the server correctly rejected but the editor never
 * recovered from — a record_linked rule couldn't be re-saved at all.
 */
export function buildAutomationTrigger(params: {
  triggerType: string;
  triggerFieldId: string;
  relationFieldId: string;
  linkDirection: '' | 'link' | 'unlink';
  every: string;
  at: string;
  /** Ticket #1318 — the interval the editor's own box holds, for `every: 'minutes'`. Absent: the saved one is kept (#1317). */
  minutes?: number;
  /**
   * #1317 — schedule settings the editor has no control for (API/MCP-created
   * rules carry them). Passed back through so a save never widens the rule.
   * `weekday` only applies to a weekly cadence and `weekdays` never does
   * (schedule-cadence.ts rejects both combinations), `minutes` only to
   * every:'minutes'; the rest are cadence-independent.
   */
  preserved?: Pick<ScheduleSettings, 'minutes' | 'weekday' | 'weekdays' | 'between' | 'timezone'>;
}): DiagramTrigger & Record<string, unknown> {
  const { triggerType, triggerFieldId, relationFieldId, linkDirection, every, at, minutes, preserved } = params;
  if (triggerType === 'schedule') {
    return {
      type: 'schedule',
      every,
      // The editor hides the time for an hourly rule, and an hourly/minutes rule
      // saved without one must not gain a stray "09:00" from the form's default.
      ...(every === 'hour' || every === 'minutes' ? {} : { at }),
      ...(every === 'minutes' && (minutes ?? preserved?.minutes) !== undefined ? { minutes: minutes ?? preserved?.minutes } : {}),
      ...(preserved?.weekday !== undefined && every === 'week' ? { weekday: preserved.weekday } : {}),
      ...(preserved?.weekdays !== undefined && every !== 'week' ? { weekdays: preserved.weekdays } : {}),
      ...(preserved?.between !== undefined ? { between: preserved.between } : {}),
      ...(preserved?.timezone !== undefined ? { timezone: preserved.timezone } : {}),
    };
  }
  if (triggerType === 'record_updated') {
    return { type: 'record_updated', ...(triggerFieldId ? { field_id: triggerFieldId } : {}) };
  }
  if (triggerType === 'record_linked') {
    return {
      type: 'record_linked',
      relation_field_id: relationFieldId,
      ...(linkDirection ? { direction: linkDirection } : {}),
    };
  }
  return { type: triggerType };
}

/**
 * #1317 — read-only note for the schedule settings the editor has no control
 * for (interval, weekdays, active window, time zone). They are kept on save
 * (see `buildAutomationTrigger`'s `preserved`), so say they exist. The wording
 * is `triggerLabel`'s, not a second copy.
 */
export function SavedScheduleSettings({ trigger }: { trigger?: Rule['trigger'] }) {
  // Ticket #1318 — the interval has its own box now, so it is no longer listed here: only what the editor still has NO control for.
  if (
    !trigger ||
    trigger.type !== 'schedule' ||
    (trigger.weekdays === undefined && trigger.between === undefined && trigger.timezone === undefined)
  ) {
    return null;
  }
  const parts = [
    trigger.weekdays?.length ? weekdaysLabel(trigger.weekdays) : null,
    trigger.between ? `between ${trigger.between.from} and ${trigger.between.to}` : null,
    trigger.timezone ?? null,
  ].filter((p): p is string => p !== null);
  return (
    <span className="basis-full text-label text-muted" data-testid="saved-schedule-settings">
      Also set outside this editor, and kept when you save: {parts.join(' · ')}
    </span>
  );
}

/** Buttons & automations panel (MN-046/047) — per-database sections. */
export function AutomationsPanel({
  ws,
  db,
  onClose,
}: {
  ws: string;
  db: string;
  onClose: () => void;
}) {
  useBackLayer(true, onClose); // #962 — mounted only while open
  const qc = useQueryClient();
  const confirm = useConfirm();
  const database = useDatabase(ws, db);
  const [tab, setTab] = useState<'rules' | 'buttons'>('rules');
  const [editing, setEditing] = useState<Rule | 'new' | null>(null);

  const rules = useQuery({
    queryKey: ['automations', ws, db],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}/databases/{db}/automations', {
        params: { path: { ws, db } },
      } as never);
      if (error) throw error;
      return (data as unknown as { data: Rule[] }).data;
    },
  });

  const invalidate = () => void qc.invalidateQueries({ queryKey: ['automations', ws, db] });

  const toggle = useMutation({
    mutationFn: async ({ id, enabled }: { id: string; enabled: boolean }) => {
      const { error } = await api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/automations/{id}', {
        params: { path: { ws, db, id } },
        body: { enabled } as never,
      } as never);
      if (error) throw error;
    },
    onSuccess: invalidate,
    // Ticket #1349: turning a rule on can be refused (a PDF action with no renderer: 422 pdf_export_unavailable). Show the API's own sentence;
    // the switch is the rule's stored state, so it simply stays off.
    onError: (e) => toast.error(apiErrorMessage(e, 'Could not change the rule')),
  });

  // Ticket #1361 (AC6) — Take over. On success the cached rule is swapped for the API's answer (flag cleared, `enabled` as it was:
  // a switched-off rule stays off, AC4) and the list refetches; a refusal's own message is shown under that rule's button.
  const { data: session } = useSession();
  const [takeOverError, setTakeOverError] = useState<{ id: string; message: string } | null>(null);
  const takeOver = useMutation({
    mutationFn: (id: string) => takeOverAutomation<Rule>(api as unknown as TakeOverClient, ws, db, id),
    onMutate: () => setTakeOverError(null),
    onSuccess: (saved) => {
      qc.setQueryData<Rule[]>(['automations', ws, db], (prev) => withTakenOver(prev, saved));
      invalidate();
      toast.success(saved.enabled ? `You now own "${saved.name}"` : `You now own "${saved.name}". It is still off.`);
    },
    onError: (e, id) => setTakeOverError({ id, message: apiErrorMessage(e, 'Could not take this rule over — try again') }),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await api.DELETE(
        '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}',
        {
          params: { path: { ws, db, id } },
        } as never,
      );
      if (error) throw error;
    },
    onSuccess: invalidate,
  });

  const buttons = (database.data?.fields ?? []).filter((f) => f.type === 'button');
  const fields = database.data?.fields ?? [];

  return (
    <DialogContent
      title={`Buttons & automations — ${database.data?.name ?? ''}`}
      className="max-w-2xl"
    >
      <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto pr-1">
        {/* #767 — the second hand-rolled switcher #738 left in this file; the
            other one, `actionsView` below, already migrated to `Segmented`. */}
        <Segmented
          label="Buttons & automations view"
          value={tab}
          onChange={setTab}
          size="default"
          options={[
            {
              value: 'rules',
              label: (
                <span className="flex items-center gap-1.5">
                  <Zap className="h-3.5 w-3.5" />
                  Automation rules
                </span>
              ),
            },
            {
              value: 'buttons',
              label: (
                <span className="flex items-center gap-1.5">
                  <MousePointerClick className="h-3.5 w-3.5" />
                  Buttons
                </span>
              ),
            },
          ]}
        />

        {tab === 'buttons' && (
          <div className="flex flex-col gap-1.5">
            {buttons.length === 0 && (
              <EmptyState
                variant="list"
                title={
                  <>
                    No buttons yet — add a <strong>Button</strong> field from the table's "New field".
                  </>
                }
              />
            )}
            {buttons.map((b) => (
              <div
                key={b.id}
                className="rounded-[var(--radius-card)] border border-border-default p-3"
              >
                <p className="text-body font-medium text-ink">{b.displayName}</p>
                <p className="text-label text-muted">
                  {((b.config['actions'] as ButtonAction[]) ?? [])
                    .map((a) => a.type.replace('_', ' '))
                    .join(' → ')}
                </p>
              </div>
            ))}
          </div>
        )}

        {tab === 'rules' && !editing && (
          <>
            {(rules.data ?? []).map((rule) => (
              <RuleRow
                key={rule.id}
                ws={ws}
                db={db}
                rule={rule}
                fields={fields}
                onToggle={(enabled) => toggle.mutate({ id: rule.id, enabled })}
                takeOverAllowed={canTakeOver({ rule, myAccess: database.data?.my_access, currentUserId: session?.user.id })}
                takeOverBusy={takeOver.isPending && takeOver.variables === rule.id}
                takeOverError={takeOverError?.id === rule.id ? takeOverError.message : null}
                onTakeOver={async () => {
                  if (
                    await confirm({
                      title: `Take over "${rule.name}"?`,
                      message: rule.enabled
                        ? 'You become its owner, and every action it runs uses your access.'
                        : 'You become its owner, and every action it runs uses your access. It stays off until you turn it back on.',
                      confirmLabel: 'Take over',
                    })
                  )
                    takeOver.mutate(rule.id);
                }}
                onEdit={() => setEditing(rule)}
                onDelete={async () => {
                  if (
                    await confirm({
                      title: `Delete rule "${rule.name}"?`,
                      confirmLabel: 'Delete',
                      danger: true,
                    })
                  )
                    remove.mutate(rule.id);
                }}
              />
            ))}
            {(rules.data ?? []).length === 0 && (
              <EmptyState variant="list" title="No rules yet. Rules run actions when records change or on a schedule." />
            )}
            <Button size="sm" className="self-start" onClick={() => setEditing('new')}>
              New rule
            </Button>
          </>
        )}

        {tab === 'rules' && editing && (
          <RuleEditor
            // Remounts when a brand-new rule finishes saving (id goes from
            // absent to real) so its initial state picks up the freshly
            // minted hook token/secret instead of stale "new rule" state.
            key={editing === 'new' ? 'new' : editing.id}
            ws={ws}
            db={db}
            fields={fields}
            rule={editing === 'new' ? null : editing}
            onDone={(saved) => {
              // A just-created webhook_received rule has no visible URL until
              // this response — stay on it so the endpoint/secret show up,
              // instead of closing back to a list that hasn't refetched yet.
              if (saved && saved.trigger.type === 'webhook_received' && editing === 'new') {
                setEditing(saved);
              } else {
                setEditing(null);
              }
              invalidate();
            }}
          />
        )}

        <div className="flex justify-end">
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </DialogContent>
  );
}

function RuleRow({
  ws,
  db,
  rule,
  fields,
  onToggle,
  takeOverAllowed,
  takeOverBusy,
  takeOverError,
  onTakeOver,
  onEdit,
  onDelete,
}: {
  ws: string;
  db: string;
  rule: Rule;
  fields: Field[];
  onToggle: (enabled: boolean) => void;
  takeOverAllowed: boolean;
  takeOverBusy: boolean;
  takeOverError: string | null;
  onTakeOver: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const [showRuns, setShowRuns] = useState(false);
  const [showDiagram, setShowDiagram] = useState(false);
  const fmt = useDateFormat();
  const runs = useQuery({
    queryKey: ['automation-runs', ws, db, rule.id],
    queryFn: async () => {
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/runs',
        {
          params: { path: { ws, db, id: rule.id } },
        } as never,
      );
      if (error) throw error;
      return (data as unknown as { data: Run[] }).data;
    },
    enabled: showRuns,
  });

  return (
    <div className="rounded-[var(--radius-card)] border border-border-default p-3">
      <div className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={rule.enabled}
          onChange={(e) => onToggle(e.target.checked)}
          title="Enabled"
        />
        <button className="min-w-0 flex-1 text-left" onClick={onEdit}>
          <p className="truncate text-body font-medium text-ink">{rule.name}</p>
          <p className="truncate text-label text-muted">
            {triggerSentence(rule, fields)} →{' '}
            {rule.actions.map((a) => a.type.replace('_', ' ')).join(', ')}
          </p>
        </button>
        <button
          className="text-label text-muted hover:text-ink"
          onClick={() => setShowDiagram((s) => !s)}
        >
          Diagram
        </button>
        <button
          className="text-label text-muted hover:text-ink"
          onClick={() => setShowRuns((s) => !s)}
        >
          Runs
        </button>
        <button className="text-label text-error hover:underline" onClick={onDelete}>
          Delete
        </button>
      </div>
      <OwnerFlag
        rule={rule}
        allowed={takeOverAllowed}
        busy={takeOverBusy}
        error={takeOverError}
        onTakeOver={onTakeOver}
      />
      {!rule.enabled && rule.failureStreak >= 10 && (
        <p className="mt-1 text-label text-warning-text">
          Auto-disabled after repeated failures — fix the actions and re-enable.
        </p>
      )}
      {showDiagram && (
        <div className="mt-2 border-t border-border-default pt-2">
          <FlowDiagram rule={rule as DiagramRule} fields={fields} />
          <button
            className="mt-2 text-label text-muted hover:text-ink hover:underline"
            onClick={onEdit}
          >
            Edit in form
          </button>
        </div>
      )}
      {showRuns && (
        <div className="mt-2 border-t border-border-default pt-2">
          {(runs.data ?? []).length === 0 && <EmptyState variant="list" title="No runs yet." />}
          {(runs.data ?? []).slice(0, 10).map((run) => (
            <p key={run.id} className="text-label text-muted">
              <span
                className={cn(
                  'mr-1.5 inline-block h-1.5 w-1.5 rounded-full',
                  run.status === 'ok'
                    ? 'bg-success'
                    : run.status === 'error'
                      ? 'bg-error'
                      : 'bg-warning',
                )}
              />
              {fmt.dateTime(run.createdAt)} · {run.status}
              {/* Ticket #1349: the run's error is the API's sentence ("No PDF was made: … The email after it didn't send."), shown whole and as written. */}
              {run.error ? <span data-testid="run-error"> — {run.error}</span> : ''} · {run.durationMs}ms
            </p>
          ))}
        </div>
      )}
    </div>
  );
}

const NO_VALUE_OPS = new Set(['is_empty', 'not_empty']);
const RELATIVE_RANGES = [
  'today',
  'yesterday',
  'tomorrow',
  'last_7_days',
  'next_7_days',
  'this_month',
  'next_30_days',
];

function RuleEditor({
  ws,
  db,
  fields,
  rule,
  onDone,
}: {
  ws: string;
  db: string;
  fields: Field[];
  rule: Rule | null;
  /** Passed the saved rule on success — lets the parent stay on a freshly
   * created webhook_received rule so its URL/secret are visible immediately. */
  onDone: (saved?: Rule) => void;
}) {
  const [name, setName] = useState(rule?.name ?? '');
  const [triggerType, setTriggerType] = useState(rule?.trigger.type ?? 'record_updated');
  // #181: a new "record changes" rule defaults its scoped field to the database's
  // workflow (status) field when one exists — the canonical "when status changes"
  // flow. Only a default: an existing rule keeps its own field (incl. "any field"),
  // and the user can still switch to any field or back to "any field".
  const [triggerFieldId, setTriggerFieldId] = useState(
    rule ? (rule.trigger.field_id ?? '') : (fields.find((f) => f.type === 'workflow')?.id ?? ''),
  );
  // #703 — record_linked's own scoping field: WHICH relation, and optionally
  // link-only/unlink-only. Defaults to the database's first relation field so
  // a brand-new rule already names something real rather than an empty picker.
  const [relationFieldId, setRelationFieldId] = useState(
    rule?.trigger.relation_field_id ?? fields.find((f) => f.type === 'relation')?.id ?? '',
  );
  const [linkDirection, setLinkDirection] = useState<'' | 'link' | 'unlink'>(
    rule?.trigger.direction ?? '',
  );
  const [every, setEvery] = useState(rule?.trigger.every ?? 'day');
  const [at, setAt] = useState(rule?.trigger.at ?? '09:00');
  // Ticket #1318 — the interval box. Text, so it can be emptied while typing; `minutesCheck` is the API's own rule applied to it.
  const [minutesText, setMinutesText] = useState(rule?.trigger.minutes !== undefined ? String(rule.trigger.minutes) : '');
  const minutesCheck = minutesDraft(minutesText);
  const scheduleBlocked = triggerType === 'schedule' && every === 'minutes' && minutesCheck.error !== null;
  // #392/#583 — top-N selection, schedule-only. `limit` is a free-text string
  // so a user can clear it back to "no cap" (empty string), rather than a
  // number input silently coercing an empty field to 0.
  const [sort, setSort] = useState<SortSpec[]>(rule?.sort ?? []);
  const [limit, setLimit] = useState<string>(rule?.topNLimit != null ? String(rule.topNLimit) : '');
  const [actions, setActions] = useState<ButtonAction[]>(
    rule?.actions ?? [{ type: 'add_comment', body_template: '' }],
  );
  const [conditionField, setConditionField] = useState(rule?.condition?.field ?? '');
  const [conditionOp, setConditionOp] = useState(rule?.condition?.op ?? '');
  const [conditionValue, setConditionValue] = useState<string>(() => {
    const v = rule?.condition?.value;
    if (Array.isArray(v)) return String(v[0] ?? '');
    return v === undefined ? '' : String(v);
  });
  const [busy, setBusy] = useState(false);
  const [hookToken, setHookToken] = useState(rule?.hookToken ?? null);
  const [hookSecret, setHookSecret] = useState(rule?.hookSecret ?? null);
  const [regenBusy, setRegenBusy] = useState(false);
  const [showLastPayload, setShowLastPayload] = useState(false);
  // #156 — a NEW rule starts at the recipe gallery; editing an existing rule goes
  // straight to the form. "Start from scratch" is always one click away.
  const [showRecipes, setShowRecipes] = useState(!rule);
  // #285 — two views of the SAME `actions`/`setActions` state, not two
  // separate edit paths: "Canvas" (reorder/add/remove via the flow diagram)
  // and "List" (the existing per-action settings form). Switching does not
  // touch `actions` at all, so opening either view and saving with no
  // changes is byte-identical to not having opened it (#285's own AC).
  const [actionsView, setActionsView] = useState<'list' | 'canvas'>('list');
  const pdfStatus = usePdfExportStatus();
  const confirm = useConfirm();
  const membersQuery = useMembers(ws, true);
  const members = (membersQuery.data ?? []).map((m) => ({ id: m.user.id, name: m.user.name }));
  const isWebhookTrigger = triggerType === 'webhook_received';
  // #285 — the canvas's own "add action" needs the same defaults
  // ButtonActionsEditor's type-select already builds via defaultActionFor.
  const relationFields = fields.filter((f) => f.type === 'relation');
  const mailConnections = useMailConnections(ws);

  const lastPayloadQuery = useQuery({
    queryKey: ['automation-last-payload', ws, db, rule?.id],
    queryFn: async () => {
      const { data, error } = await api.GET(
        '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/last-payload',
        {
          params: { path: { ws, db, id: rule!.id } },
        } as never,
      );
      if (error) throw error;
      return data as unknown as { last_hook_payload: unknown; last_hook_at: string | null };
    },
    enabled: Boolean(rule?.id) && isWebhookTrigger && showLastPayload,
  });

  // The URL segment (workspaces/:ws in the API path) is the raw workspace id
  // everywhere else in this app, but the public hook URL is keyed on the
  // workspace's slug — fetch it once, only when there's a hook to show.
  const workspaceQuery = useQuery({
    queryKey: ['workspace-slug', ws],
    queryFn: async () => {
      const { data, error } = await api.GET('/api/v1/workspaces/{ws}', {
        params: { path: { ws } },
      } as never);
      if (error) throw error;
      return data as unknown as { slug: string };
    },
    enabled: isWebhookTrigger && Boolean(rule),
  });

  async function regenerateHook() {
    if (!rule) return;
    if (
      !(await confirm({
        title: 'Regenerate the webhook secret?',
        message:
          'The current URL and secret stop working immediately — update anywhere they were pasted.',
        confirmLabel: 'Regenerate',
        danger: true,
      }))
    ) {
      return;
    }
    setRegenBusy(true);
    const { data, error } = await api.POST(
      '/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/regenerate-hook',
      {
        params: { path: { ws, db, id: rule.id } },
      } as never,
    );
    setRegenBusy(false);
    if (error) {
      toast.error('Could not regenerate the webhook token');
      return;
    }
    const updated = data as unknown as Rule;
    setHookToken(updated.hookToken ?? null);
    setHookSecret(updated.hookSecret ?? null);
    toast.success('Webhook token regenerated');
  }

  const conditionable = fields.filter((f) => opsForField(f).length > 0);
  const selectedConditionField = fields.find((f) => f.apiName === conditionField);
  const conditionOps = selectedConditionField ? opsForField(selectedConditionField) : [];
  const currentOp = conditionOps.find((o) => o.op === conditionOp);
  const scopableFields = fields.filter((f) => !f.isSystem && f.type !== 'title');

  function buildCondition(): unknown {
    if (!conditionField || !conditionOp || !currentOp) return undefined;
    if (NO_VALUE_OPS.has(conditionOp)) return { field: conditionField, op: conditionOp };
    let value: unknown;
    switch (currentOp.input) {
      case 'options':
      case 'categories': // #1159 — one state category in the same one-element array
        value = conditionValue ? [conditionValue] : [];
        break;
      case 'number':
        value = Number(conditionValue);
        break;
      case 'boolean':
        value = conditionValue === 'true';
        break;
      default: // text | date | relative
        value = conditionValue;
    }
    if ((currentOp.input === 'options' || currentOp.input === 'categories') && (value as unknown[]).length === 0) return undefined;
    if (currentOp.input !== 'boolean' && (value === '' || value === undefined)) return undefined;
    return { field: conditionField, op: conditionOp, value };
  }

  async function save() {
    setBusy(true);
    const trigger = buildAutomationTrigger({
      triggerType,
      triggerFieldId,
      relationFieldId,
      linkDirection,
      every,
      at,
      minutes: every === 'minutes' ? (minutesCheck.value ?? undefined) : undefined,
      preserved: rule?.trigger,
    });
    // Webhook rules have no triggering record for a condition to evaluate
    // against — v1 rejects one server-side, so don't even build it here.
    // #392/#583 — sort/limit (top-N) only apply to a schedule trigger. On an
    // UPDATE, both are sent EXPLICITLY (sort/limit: null when not schedule, or
    // when cleared back to empty) rather than omitted — omitting means "leave
    // unchanged" server-side (see AutomationsService.update's "effective"
    // fallback), which would silently 422 a save that just switched the
    // trigger AWAY from schedule while an old top-N selection was still
    // stored. On a fresh CREATE there's no stale value to clear, so omitting
    // outside 'schedule' is fine (create's schema is optional, not nullable).
    const parsedLimit = limit.trim() === '' ? null : Number(limit);
    // CREATE's schema is optional-but-not-nullable (no prior value to clear);
    // UPDATE's is nullable (null is the explicit "clear" signal) — see above.
    const topN =
      triggerType === 'schedule'
        ? rule
          ? { sort: sort.length ? sort : null, limit: parsedLimit }
          : { sort: sort.length ? sort : undefined, limit: parsedLimit ?? undefined }
        : rule
          ? { sort: null, limit: null }
          : {};
    // Ticket #1349: with no renderer the API refuses a rule that is created ON when it holds an attach_pdf action (422 pdf_export_unavailable).
    // Saving it switched off is allowed, so a NEW rule is created off; an edit sends no `enabled` at all (an unrelated edit is not re-judged).
    const createOff = !rule && usesAttachPdf(actions) && pdfStatus.isSuccess && !pdfStatus.data.available;
    const body = {
      name,
      trigger,
      ...(createOff ? { enabled: false } : {}),
      condition: isWebhookTrigger ? undefined : buildCondition(),
      actions,
      ...topN,
    };
    const call = rule
      ? api.PATCH('/api/v1/workspaces/{ws}/databases/{db}/automations/{id}', {
          params: { path: { ws, db, id: rule.id } },
          body: body as never,
        } as never)
      : api.POST('/api/v1/workspaces/{ws}/databases/{db}/automations', {
          params: { path: { ws, db } },
          body: body as never,
        } as never);
    const { data, error } = await call;
    setBusy(false);
    if (error) {
      toast.error(
        (error as { error?: { message?: string } })?.error?.message ?? 'Could not save the rule',
      );
      return;
    }
    toast.success(rule ? 'Rule updated' : 'Rule created');
    onDone(data as unknown as Rule);
  }

  /** #156 — apply a recipe's prepared fill to the same state the manual path uses. */
  function applyRecipe(fill: ReturnType<typeof availableRecipes>[number]['fill']) {
    setName(fill.name);
    setTriggerType(fill.triggerType);
    setTriggerFieldId(fill.triggerFieldId ?? '');
    setConditionField(fill.condition?.field ?? '');
    setConditionOp(fill.condition?.op ?? '');
    const v = fill.condition?.value;
    setConditionValue(Array.isArray(v) ? String(v[0] ?? '') : v === undefined ? '' : String(v));
    setActions(fill.actions);
    setShowRecipes(false);
  }

  // #156 — the recipe gallery: pick a "When X → do Y" sentence instead of
  // assembling a trigger + condition + actions from scratch. Only recipes this
  // database can actually run are listed (a recipe needing a person field isn't
  // offered when there is none), so nothing here produces a broken rule.
  if (showRecipes) {
    const recipes = availableRecipes(fields);
    return (
      <div className="flex flex-col gap-3 rounded-[var(--radius-card)] border border-border-default p-3">
        <div>
          <p className="text-body font-medium text-ink">Start from a recipe</p>
          <p className="text-label text-muted">
            Pick one and edit it — every recipe fills in the same form you'd build by hand.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          {recipes.map(({ recipe, fill }) => (
            <button
              key={recipe.id}
              type="button"
              className="rounded-[var(--radius-card)] border border-border-default p-2 text-left hover:bg-hover"
              onClick={() => applyRecipe(fill)}
            >
              <p className="text-body text-ink">{recipe.title}</p>
              <p className="text-meta text-muted">{recipe.description}</p>
            </button>
          ))}
          {recipes.length === 0 && (
            <EmptyState variant="list" className="px-0" title="No recipes fit this database yet — build a rule from scratch below." />
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => setShowRecipes(false)}>
            Start from scratch
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onDone()}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-3 rounded-[var(--radius-card)] border border-border-default p-3">
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="rule-name">Name</Label>
        <Input
          id="rule-name"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. Escalate urgent tickets"
        />
      </div>

      <div className="flex flex-col gap-1.5">
        <Label>When</Label>
        <div className="flex flex-wrap gap-2">
          <Select
            size="sm"
            value={triggerType}
            onChange={(e) => setTriggerType(e.target.value)}
          >
            <option value="record_created">A record is created</option>
            <option value="record_updated">A record changes</option>
            <option value="record_linked">A record is linked/unlinked</option>
            <option value="schedule">On a schedule</option>
            <option value="webhook_received">A webhook is received</option>
          </Select>
          {triggerType === 'record_linked' &&
            (relationFields.length === 0 ? (
              <p className="text-label text-muted">
                This database has no relation fields yet — add one first.
              </p>
            ) : (
              <>
                <Select
                  size="sm"
                  value={relationFieldId}
                  onChange={(e) => setRelationFieldId(e.target.value)}
                >
                  {relationFields.map((f) => (
                    <option key={f.id} value={f.id}>
                      via "{f.displayName}"
                    </option>
                  ))}
                </Select>
                <Select
                  size="sm"
                  value={linkDirection}
                  onChange={(e) => setLinkDirection(e.target.value as '' | 'link' | 'unlink')}
                >
                  <option value="">linked or unlinked</option>
                  <option value="link">linked</option>
                  <option value="unlink">unlinked</option>
                </Select>
              </>
            ))}
          {triggerType === 'record_updated' && (
            <Select
              size="sm"
              value={triggerFieldId}
              onChange={(e) => setTriggerFieldId(e.target.value)}
            >
              <option value="">any field</option>
              {scopableFields.map((f) => (
                <option key={f.id} value={f.id}>
                  only "{f.displayName}"
                </option>
              ))}
            </Select>
          )}
          {triggerType === 'schedule' && (
            <>
              <ScheduleCadenceControls
                trigger={rule?.trigger}
                every={every}
                onEvery={setEvery}
                at={at}
                onAt={setAt}
                minutesText={minutesText}
                onMinutesText={setMinutesText}
              />
              <SavedScheduleSettings trigger={rule?.trigger} />
            </>
          )}
        </div>
        {/* #392/#583 — "top N" only exists for a schedule trigger: a single
            triggering record has no "top N" to pick from, so record-triggered
            rules get a short explanation instead of a silently absent control. */}
        {triggerType === 'schedule' ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-label text-muted">Select</span>
            <SortButton
              fields={fields}
              sorts={sort}
              onChange={setSort}
              onNullsChange={() => {}}
              showNulls={false}
            />
            <Input
              type="number"
              min={1}
              max={AUTOMATION_TOP_N_LIMIT_CEILING}
              className="h-8 w-20"
              placeholder="all"
              value={limit}
              onChange={(e) => setLimit(e.target.value)}
            />
            <span className="text-label text-muted">
              records (up to {AUTOMATION_TOP_N_LIMIT_CEILING}) — leave blank for no cap
            </span>
          </div>
        ) : (
          <p className="text-label text-muted">
            Top-N selection (sort + a record cap) is only available on a schedule trigger — a
            single triggering record has no "top N" to pick from.
          </p>
        )}
      </div>

      {isWebhookTrigger && (
        <div className="flex flex-col gap-1.5 rounded-[var(--radius-card)] border border-border-default bg-card/50 p-2.5">
          <Label>Webhook endpoint</Label>
          {!rule ? (
            <p className="text-label text-muted">
              Save this rule once to mint its URL and secret.
            </p>
          ) : (
            <>
              <div className="flex items-center gap-1.5">
                <Input
                  readOnly
                  className="h-7 font-mono text-label"
                  value={
                    hookToken && workspaceQuery.data
                      ? hookUrl(workspaceQuery.data.slug, hookToken)
                      : 'Loading…'
                  }
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!hookToken || !workspaceQuery.data}
                  onClick={() => {
                    if (!hookToken || !workspaceQuery.data) return;
                    void navigator.clipboard.writeText(
                      hookUrl(workspaceQuery.data.slug, hookToken),
                    );
                    toast.success('URL copied');
                  }}
                >
                  Copy
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Input readOnly className="h-7 font-mono text-label" value={hookSecret ?? ''} />
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard.writeText(hookSecret ?? '');
                    toast.success('Secret copied');
                  }}
                >
                  Copy
                </Button>
                <Button variant="secondary" size="sm" disabled={regenBusy} onClick={regenerateHook}>
                  Regenerate
                </Button>
              </div>
              {/* #158 — lead with what a non-technical user actually does: paste the
                  URL into the tool that will call it. Signing/tokens/raw payload are
                  developer concerns and move behind Advanced. */}
              <p className="text-meta text-muted">
                Paste this URL into the tool that should trigger this rule — in Typeform:
                <em> Connect → Webhooks → Add a webhook</em>; in Zapier or Make: choose a
                “Webhooks” action and paste it as the destination URL. Nothing else is
                required — send a test from that tool and this rule runs.
              </p>
              <details className="rounded border border-border-default">
                <summary className="cursor-pointer select-none px-2 py-1 text-meta text-muted hover:text-ink">
                  Advanced — signing, payload tokens &amp; last delivery
                </summary>
                <div className="flex flex-col gap-1.5 border-t border-border-default p-2">
                  <p className="text-meta text-muted">
                    Sign requests with the secret above (X-StoryOS-Signature: sha256=…,
                    X-StoryOS-Timestamp) to have them verified; unsigned requests are accepted
                    if no signature is sent.{' '}
                    {'{payload.path}'} tokens read the delivered body in any action field below —
                    e.g. {'{payload.email}'} or {'{payload.answers.0.value}'}.
                  </p>
                  <button
                    type="button"
                    className="self-start text-label text-muted hover:text-ink"
                    onClick={() => setShowLastPayload((s) => !s)}
                  >
                    {showLastPayload ? 'Hide' : 'Show'} last received payload
                  </button>
                  {showLastPayload && (
                    <pre className="max-h-40 overflow-auto rounded border border-border-default bg-card p-2 text-meta text-muted">
                      {lastPayloadQuery.isLoading
                        ? 'Loading…'
                        : lastPayloadQuery.data?.last_hook_payload
                          ? JSON.stringify(lastPayloadQuery.data.last_hook_payload, null, 2)
                          : 'No delivery received yet.'}
                    </pre>
                  )}
                </div>
              </details>
            </>
          )}
        </div>
      )}

      {!isWebhookTrigger && (
        <div className="flex flex-col gap-1.5">
          <Label>Only if (optional)</Label>
          <div className="flex flex-wrap gap-2">
            <Select
              size="sm"
              value={conditionField}
              onChange={(e) => {
                const next = e.target.value;
                setConditionField(next);
                const field = fields.find((f) => f.apiName === next);
                // Auto-pick the first operator so the dropdown never sits on a bare "op…".
                setConditionOp(field ? (opsForField(field)[0]?.op ?? '') : '');
                setConditionValue('');
              }}
            >
              <option value="">no condition</option>
              {conditionable.map((f) => (
                <option key={f.id} value={f.apiName}>
                  {f.displayName}
                </option>
              ))}
            </Select>
            {selectedConditionField && (
              <Select
                size="sm"
                value={conditionOp}
                onChange={(e) => {
                  const next = e.target.value;
                  setConditionOp(next);
                  // #1155 — a relative date is only valid on before/after; do not carry it onto `on`/`is not`, which the API refuses it on.
                  if (conditionValue.startsWith('$date:') && next !== 'before' && next !== 'after') setConditionValue('');
                }}
              >
                {conditionOps.map((o) => (
                  <option key={o.op} value={o.op}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
            {selectedConditionField &&
              currentOp &&
              currentOp.input !== 'none' &&
              (currentOp.input === 'options' || currentOp.input === 'categories' ? (
                <Select
                  size="sm"
                  value={conditionValue}
                  onChange={(e) => setConditionValue(e.target.value)}
                >
                  <option value="">
                    {currentOp.input === 'categories' ? 'category…' : selectedConditionField.type === 'user' ? 'person…' : 'option…'}
                  </option>
                  {(currentOp.input === 'categories'
                    ? CATEGORY_CHOICES
                    : selectedConditionField.type === 'user'
                    ? members.map((m) => ({ id: m.id, label: m.name }))
                    : (selectedConditionField.options ?? []).map((o) => ({
                        id: o.id,
                        label: o.label,
                      }))
                  ).map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.label}
                    </option>
                  ))}
                </Select>
              ) : currentOp.input === 'relative' ? (
                <Select
                  size="sm"
                  value={conditionValue || 'next_7_days'}
                  onChange={(e) => setConditionValue(e.target.value)}
                >
                  {RELATIVE_RANGES.map((r) => (
                    <option key={r} value={r}>
                      {r.replaceAll('_', ' ')}
                    </option>
                  ))}
                </Select>
              ) : currentOp.input === 'boolean' ? (
                <Select
                  size="sm"
                  value={conditionValue || 'true'}
                  onChange={(e) => setConditionValue(e.target.value)}
                >
                  <option value="true">checked</option>
                  <option value="false">unchecked</option>
                </Select>
              ) : currentOp.input === 'date' && (conditionOp === 'before' || conditionOp === 'after') ? (
                // #1155 — the one date operand the filter builder uses: an exact date OR a relative one ("90 days ago", stored as the API's
                // `$date:-90d` token, which a rule's condition compiles like any filter). Not a second editor for the same value.
                <DateOperandEditor
                  key={conditionOp}
                  nativeDate
                  value={conditionValue || null}
                  boxed="h-8 rounded-[var(--radius-control)] border border-border-default bg-card px-2 text-label text-ink"
                  onChange={(v) => setConditionValue(v ?? '')}
                />
              ) : (
                <Input
                  type={
                    currentOp.input === 'date'
                      ? 'date'
                      : currentOp.input === 'number'
                        ? 'number'
                        : 'text'
                  }
                  className="h-8 w-40"
                  value={conditionValue}
                  onChange={(e) => setConditionValue(e.target.value)}
                />
              ))}
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <Label>Then</Label>
          {/* #285 — List and Canvas are two views of the SAME `actions` state
              (declared once, above), not two edit paths: switching tabs never
              touches `actions`, so a rule opened and saved with no edits is
              byte-identical regardless of which view was last shown. */}
          {/* #738 — this site's selected tab was `bg-hover`, which read far
              fainter than the `bg-active` the other subtle groups use. Not a
              live bug (its unselected items had no hover background), but the
              primitive adds one, so `bg-hover` would now collide with it. */}
          <Segmented
            label="Actions view"
            value={actionsView}
            onChange={setActionsView}
            options={ACTIONS_VIEW_OPTIONS}
          />
        </div>
        {actionsView === 'canvas' ? (
          <FlowDiagramEditor
            trigger={buildAutomationTrigger({
              triggerType,
              triggerFieldId,
              relationFieldId,
              linkDirection,
              every,
              at,
              preserved: rule?.trigger,
            })}
            condition={isWebhookTrigger ? undefined : (buildCondition() as DiagramCondition | undefined)}
            actions={actions}
            onChange={setActions}
            onEditSettings={() => setActionsView('list')}
            fields={fields}
            db={db}
            relationFields={relationFields}
            mailConnectionId={mailConnections.data?.[0]?.id}
            restrictToWebhookSafe={isWebhookTrigger}
          />
        ) : (
          <ButtonActionsEditor
            ws={ws}
            db={db}
            fields={fields}
            actions={actions}
            onChange={setActions}
            restrictToWebhookSafe={isWebhookTrigger}
            ruleId={rule?.id}
            trigger={{ type: triggerType, hasFilter: Boolean(conditionField), anyField: triggerType === 'record_updated' && !triggerFieldId }}
          />
        )}
      </div>

      <div className="flex items-center justify-end gap-2">
        {/* Ticket #1056 — a "Run an agent" step with no agent chosen cannot be saved; say why instead of greying the button. */}
        {actions.some((a) => a.type === 'run_agent' && !(a as { agent?: string }).agent) && (
          <span className="mr-auto text-label text-muted">Choose the agent to run.</span>
        )}
        <Button variant="secondary" size="sm" onClick={() => onDone()}>
          Cancel
        </Button>
        <Button
          size="sm"
          disabled={
            busy ||
            scheduleBlocked ||
            !name.trim() ||
            actions.length === 0 ||
            actions.some((a) => a.type === 'run_agent' && !(a as { agent?: string }).agent) ||
            (triggerType === 'record_linked' && !relationFieldId)
          }
          onClick={save}
        >
          <Play className="mr-1 h-3.5 w-3.5" /> Save rule
        </Button>
      </div>
    </div>
  );
}
