'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { api, API_URL, apiErrorMessage } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { MenuSelect } from '@/components/ui/menu-select';
import { Segmented } from '@/components/ui/segmented';
import { SetupDisclosure } from '@/components/settings/setup-disclosure';
import { SettingsBox } from '@/components/settings/settings-chrome';
import { IntegrationSetupGuide } from '@/components/integration-setup-guide';
import { ProviderConnectionCard, ProviderPageHeader } from '@/components/settings/provider-card';
import { RecurrencePicker } from '@/components/recurrence-picker';
import { useConnections } from '@/components/connections/use-connections';
import { useDatabase } from '@/components/table-view/use-table-data';
import { useDatabases, useSpaces } from '@/lib/queries';
import { blankFirstOptions } from '@/lib/settings-menu-options';
import { DEFAULT_RECURRENCE, describeRecurrence, type SourceRecurrence } from '@/lib/source-recurrence';
import {
  ALL_STRIPE_ROLES,
  STRIPE_OBJECTS,
  buildSetupBody,
  keyResourcesFor,
  STRIPE_KEY_ALWAYS_READ,
  lowerFirst,
  matchLine,
  matchStatsOf,
  matchableEmailFields,
  roleLabel,
  setupBlocker,
  setupHeadline,
  sourceFailures,
  syncSummary,
  syncableSources,
  syncNote,
  visibleNotes,
  type CustomerMode,
  type SetupResult,
  type StripeRole,
  type SyncOutcome,
} from '@/components/stripe-setup/model';

/**
 * Ticket #1470 — the Stripe guided setup. Connect with a restricted read-only key, choose what to bring in, choose between a new
 * Customers database and matching onto an existing one by email, choose the schedule, and one call builds the databases, relations
 * and sources. The call does not sync: the result screen says so and offers "Sync now".
 */
export default function StripeIntegrationPage() {
  const { ws } = useParams<{ ws: string }>();
  const queryClient = useQueryClient();
  const spaces = useSpaces(ws);
  const databases = useDatabases(ws);
  const connections = useConnections(ws);
  const stripeConnections = (connections.data ?? []).filter((c) => c.provider === 'stripe' && c.status === 'active');
  const [chosenConnection, setChosenConnection] = useState('');
  const connectionId = stripeConnections.find((c) => c.id === chosenConnection)?.id ?? stripeConnections[0]?.id ?? '';
  const connected = stripeConnections.length > 0;

  const [spaceChoice, setSpaceChoice] = useState('');
  // A personal space holds documents and views only, never a database: it is not offered, and never the default.
  const sharedSpaces = (spaces.data ?? []).filter((sp) => !sp.personal);
  const spaceId = spaceChoice || sharedSpaces[0]?.id || '';
  const [objects, setObjects] = useState<StripeRole[]>([...ALL_STRIPE_ROLES]);
  const [customerMode, setCustomerMode] = useState<CustomerMode>('create');
  const [matchDatabaseId, setMatchDatabaseId] = useState('');
  const [matchEmailFieldId, setMatchEmailFieldId] = useState('');
  const [namePrefix, setNamePrefix] = useState('');
  const [displayCurrency, setDisplayCurrency] = useState('');
  const [recurrence, setRecurrence] = useState<SourceRecurrence>(DEFAULT_RECURRENCE);
  const [result, setResult] = useState<SetupResult | null>(null);
  const [outcomes, setOutcomes] = useState<SyncOutcome[] | null>(null);

  const matchDatabase = useDatabase(ws, matchDatabaseId);
  const emailFields = matchableEmailFields(matchDatabase.data?.fields ?? []);
  const ownDatabases = (databases.data ?? []).filter((d) => !d.isSystem);

  const form = { spaceId, connectionId, objects, customerMode, matchDatabaseId, matchEmailFieldId, namePrefix, displayCurrency, recurrence };
  const blocker = setupBlocker(form);
  const synced = Boolean(outcomes && outcomes.length > 0);
  const note = syncNote(synced);

  const setup = useMutation({
    mutationFn: async () => {
      const response = await fetch(`${API_URL}/api/v1/workspaces/${ws}/integrations/stripe/setup`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(buildSetupBody(form)),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        throw new Error(body?.error?.message ?? `Stripe setup failed (${response.status})`);
      }
      return (await response.json()) as SetupResult;
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ['databases', ws] });
      setResult(data);
      setOutcomes(null);
    },
    onError: (error) => toast.error(apiErrorMessage(error, 'Could not set up Stripe')),
  });

  const syncAll = useMutation({
    mutationFn: async (data: SetupResult) => {
      const done: SyncOutcome[] = [];
      setOutcomes([]);
      // One at a time: the sources share one Stripe key and its rate limit.
      for (const source of syncableSources(data)) {
        const db = data.databases[source.role];
        try {
          const { data: run, error } = await api.POST('/api/v1/workspaces/{ws}/databases/{db}/sources/{id}/sync-now', {
            params: { path: { ws, db: db!, id: source.source_id! } },
          } as never);
          if (error) throw error;
          const r = run as unknown as { status: string; created: number; updated: number; error?: string | null; stats?: Record<string, unknown> | null };
          done.push(
            r.status === 'ok'
              ? { role: source.role, status: 'ok', created: r.created, updated: r.updated, match: matchStatsOf(r.stats) }
              : { role: source.role, status: 'error', error: r.error ?? r.status },
          );
        } catch (error) {
          done.push({ role: source.role, status: 'error', error: apiErrorMessage(error, 'Sync failed') });
        }
        // Each source's outcome lands as its run finishes, so the screen fills in rather than waiting for the last one.
        setOutcomes([...done]);
      }
      return done;
    },
    onSuccess: (done) => {
      setOutcomes(done);
      void queryClient.invalidateQueries({ queryKey: ['records'] });
      void queryClient.invalidateQueries({ queryKey: ['sources'] });
    },
  });

  function toggle(role: StripeRole) {
    setObjects((prev) => (prev.includes(role) ? prev.filter((r) => r !== role) : [...prev, role]));
  }

  return (
    <div className="mx-auto max-w-3xl p-4 sm:p-8">
      <div className="flex flex-col gap-[18px]">
        <ProviderPageHeader ws={ws} id="stripe">
          Bring customers, subscriptions, invoices and payments into databases. StoryOS only reads from Stripe.
        </ProviderPageHeader>
        <ProviderConnectionCard ws={ws} id="stripe" />
      </div>

      <SetupDisclosure label="Stripe" connected={connected}>
        <IntegrationSetupGuide
          steps={[
            {
              label: 'Connect Stripe with a restricted key',
              description: 'A read-only key (it starts with rk_). A secret key is refused: it can also charge and refund.',
              complete: connected,
            },
            {
              label: 'Choose what to bring in',
              description: 'The objects, a new Customers database or an existing one matched by email, and how often to sync.',
              complete: Boolean(result),
            },
            {
              label: 'Sync and browse',
              description: 'The first run copies everything; later runs only what changed. Sync now runs it straight away.',
              complete: Boolean(outcomes),
            },
          ]}
        />
        <SettingsBox title="Create the restricted key">
          <ol className="list-decimal space-y-1.5 py-3 pl-9 pr-3.5 text-body text-ink-secondary">
            <li>
              In the Stripe dashboard open <strong>Developers → API keys</strong> and choose <strong>Create restricted key</strong>.
            </li>
            <li>
              Set these resources to <strong>Read</strong>: {[...STRIPE_KEY_ALWAYS_READ, ...keyResourcesFor(objects)].join(', ')}. Leave everything else on <strong>None</strong>.
            </li>
            <li>
              Create the key and copy the value that starts with <code className="font-mono">rk_live_</code> (or <code className="font-mono">rk_test_</code> for test mode).
            </li>
            <li>
              Choose <strong>Connect Stripe</strong> above and paste it. It is stored encrypted and never shown again.
            </li>
          </ol>
        </SettingsBox>
      </SetupDisclosure>

      {connected && !result && (
        <section className="mt-5 flex flex-col gap-5 rounded-[var(--radius-card)] border border-border-default bg-card p-5" data-testid="stripe-setup-form">
          <div>
            <h2 className="text-sm font-semibold text-ink">Set up Stripe</h2>
            <p className="mt-1 text-body text-muted">Creates the databases, links them to each other, and attaches a source to each. The first sync starts within about a minute; Sync now runs it straight away.</p>
          </div>

          {stripeConnections.length > 1 && (
            <div className="flex flex-col gap-1.5">
              <Label>Stripe connection</Label>
              <MenuSelect
                label="Stripe connection"
                value={connectionId}
                onChange={setChosenConnection}
                options={stripeConnections.map((c) => ({ value: c.id, label: c.name }))}
                className="h-9 w-full max-w-none"
                contentClassName="w-[var(--radix-dropdown-menu-trigger-width)]"
                align="start"
              />
            </div>
          )}

          <fieldset className="flex flex-col gap-1.5">
            <legend className="mb-1 text-label font-medium text-ink">What to bring in</legend>
            <div className="overflow-hidden rounded-[var(--radius-control)] border border-border-default">
              {STRIPE_OBJECTS.map((o) => (
                <label key={o.role} className="flex cursor-pointer items-center gap-2.5 border-t border-border-default px-3.5 py-2 text-body first:border-t-0 hover:bg-hover">
                  <input type="checkbox" checked={objects.includes(o.role)} onChange={() => toggle(o.role)} />
                  <span className="font-medium text-ink">{o.label}</span>
                  <span className="text-label text-muted">{o.hint}</span>
                </label>
              ))}
            </div>
          </fieldset>

          <div className="flex flex-col gap-2">
            <Label>Customers</Label>
            <Segmented
              label="Where Stripe customers go"
              value={customerMode}
              onChange={setCustomerMode}
              options={[
                { value: 'create', label: 'New Customers database' },
                { value: 'match', label: 'Match onto an existing database' },
              ]}
            />
            {customerMode === 'create' ? (
              <p className="text-meta text-muted">A Customers database is created, and invoices, subscriptions and payments link to it.</p>
            ) : (
              <div className="flex flex-col gap-3 rounded-[var(--radius-control)] border border-border-default bg-hover p-3">
                <div className="flex flex-wrap gap-3">
                  <div className="flex min-w-[12rem] flex-1 flex-col gap-1.5">
                    <Label>Database</Label>
                    <MenuSelect
                      label="Database to match customers onto"
                      value={matchDatabaseId}
                      onChange={(id) => {
                        setMatchDatabaseId(id);
                        setMatchEmailFieldId('');
                      }}
                      options={blankFirstOptions('Choose database', ownDatabases)}
                      className="h-9 w-full max-w-none"
                      contentClassName="w-[var(--radix-dropdown-menu-trigger-width)]"
                      align="start"
                    />
                  </div>
                  <div className="flex min-w-[12rem] flex-1 flex-col gap-1.5">
                    <Label>Email field</Label>
                    <MenuSelect
                      label="Email field to match on"
                      value={matchEmailFieldId}
                      onChange={setMatchEmailFieldId}
                      options={blankFirstOptions('Choose field', emailFields.map((f) => ({ id: f.id, name: f.displayName })))}
                      className="h-9 w-full max-w-none"
                      contentClassName="w-[var(--radix-dropdown-menu-trigger-width)]"
                      align="start"
                      disabled={!matchDatabaseId}
                    />
                  </div>
                </div>
                {matchDatabaseId && matchDatabase.data && emailFields.length === 0 && (
                  <p className="text-label text-warning-text" data-testid="stripe-no-email-field">
                    That database has no email or text field to match on. Add an Email field to it first, then come back.
                  </p>
                )}
                <ul className="list-disc space-y-1 pl-5 text-meta text-muted">
                  <li>A Stripe customer is matched to a record by email, ignoring case. One match: the record gets its Stripe customer ID. Your own columns are never changed.</li>
                  <li>More than one match, or none: that customer is skipped and counted in the run. No records are created, and nothing is guessed.</li>
                </ul>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Schedule</Label>
            <RecurrencePicker onChange={setRecurrence} />
            <p className="text-meta text-muted">Currently {describeRecurrence(recurrence, 'day')}. Daily keeps well inside Stripe&apos;s rate limits.</p>
          </div>

          <div className="flex flex-wrap gap-3">
            <div className="flex min-w-[12rem] flex-1 flex-col gap-1.5">
              <Label>Space</Label>
              <MenuSelect
                label="Space"
                value={spaceId}
                onChange={setSpaceChoice}
                options={blankFirstOptions('Choose space', sharedSpaces)}
                className="h-9 w-full max-w-none"
                contentClassName="w-[var(--radix-dropdown-menu-trigger-width)]"
                align="start"
              />
            </div>
            <div className="flex min-w-[10rem] flex-1 flex-col gap-1.5">
              <Label htmlFor="stripe-name-prefix">Name prefix (optional)</Label>
              <Input size="sm" id="stripe-name-prefix" value={namePrefix} maxLength={60} placeholder="e.g. Test" onChange={(e) => setNamePrefix(e.target.value)} />
            </div>
            <div className="flex w-32 flex-col gap-1.5">
              <Label htmlFor="stripe-currency">Display currency</Label>
              <Input size="sm" id="stripe-currency" value={displayCurrency} maxLength={3} placeholder="USD" onChange={(e) => setDisplayCurrency(e.target.value)} />
            </div>
          </div>
          <p className="-mt-2 text-meta text-muted">
            A prefix keeps a test-mode key&apos;s databases apart from live ones. Leave the currency empty if you bill in more than one: amounts stay plain numbers next to a Currency column.
          </p>

          <div className="flex items-center gap-3">
            <Button disabled={Boolean(blocker) || setup.isPending} onClick={() => setup.mutate()}>
              {setup.isPending ? 'Setting up…' : 'Set up Stripe'}
            </Button>
            {blocker && <span className="text-label text-muted">{blocker}</span>}
          </div>
          {setup.isError && (
            <p className="-mt-2 text-label text-error" role="alert" data-testid="stripe-setup-error">
              {apiErrorMessage(setup.error, 'Could not set up Stripe')}
            </p>
          )}
        </section>
      )}

      {result && (
        <SettingsBox title="Stripe setup" className="mt-5">
          <div className="flex flex-col gap-4 p-4" data-testid="stripe-setup-result">
            <p className="text-body text-ink">{setupHeadline(result)}</p>
            <ul className="overflow-hidden rounded-[var(--radius-control)] border border-border-default">
              {ALL_STRIPE_ROLES.filter((r) => result.databases[r]).map((role) => {
                const source = result.sources.find((s) => s.role === role);
                const outcome = outcomes?.find((o) => o.role === role);
                const matchedInto = role === 'customers' && result.customer_match ? ownDatabases.find((d) => d.id === result.customer_match!.database_id) : undefined;
                const status = !source?.attached
                  ? 'No source attached'
                  : outcome
                    ? outcome.status === 'ok'
                      ? `Synced: ${outcome.created} created, ${outcome.updated} updated`
                      : 'Sync failed'
                    : `Syncs ${lowerFirst(describeRecurrence(result.recurrence, 'day'))}`;
                return (
                  <li key={role} className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-border-default px-3.5 py-2 text-body first:border-t-0">
                    <Link href={`/w/${ws}/d/${result.databases[role]}`} className="font-medium text-ink underline underline-offset-2">
                      {matchedInto ? matchedInto.name : roleLabel(role)}
                    </Link>
                    {matchedInto && <span className="text-label text-muted">Stripe customers, matched by email</span>}
                    <span className="text-label text-muted">{status}</span>
                    {outcome?.match && <span className="w-full text-label text-muted">{matchLine(outcome.match)}</span>}
                    {source && !source.attached && source.error && <span className="w-full text-label text-error">{source.error}</span>}
                    {outcome?.status === 'error' && outcome.error && <span className="w-full text-label text-error">{outcome.error}</span>}
                  </li>
                );
              })}
            </ul>
            {result.customer_match && (
              <p className="text-label text-muted">Customers are matched onto your existing database by email. Nothing was created for them.</p>
            )}
            {sourceFailures(result).length > 0 && (
              <p className="text-label text-muted">A source that did not attach can be added from its database (Sources). The databases and the rest are unaffected.</p>
            )}
            {visibleNotes(result.notes).length > 0 && (
              <ul className="list-disc space-y-1 pl-5 text-label text-muted">
                {visibleNotes(result.notes).map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
            {note && <p className="text-label text-muted">{note}</p>}
            {synced && !syncAll.isPending && <p className="text-body text-ink">{syncSummary(outcomes!)}</p>}
            <div className="flex flex-wrap gap-2">
              <Button disabled={syncAll.isPending || syncableSources(result).length === 0} onClick={() => syncAll.mutate(result)}>
                {syncAll.isPending ? 'Syncing…' : synced ? 'Sync again' : 'Sync now'}
              </Button>
              <Button variant="ghost" onClick={() => setResult(null)}>
                Set up more
              </Button>
            </div>
          </div>
        </SettingsBox>
      )}
    </div>
  );
}
