import { describe, expect, it } from 'vitest';
import {
  ALL_STRIPE_ROLES,
  buildSetupBody,
  classifyStripeKey,
  keyResourcesFor,
  STRIPE_KEY_ALWAYS_READ,
  lowerFirst,
  matchLine,
  matchStatsOf,
  matchableEmailFields,
  setupBlocker,
  setupHeadline,
  sourceFailures,
  syncSummary,
  syncableSources,
  syncNote,
  visibleNotes,
  type SetupResult,
  type StripeSetupForm,
} from './model';

const base: StripeSetupForm = {
  spaceId: 'space-1',
  connectionId: 'conn-1',
  objects: ALL_STRIPE_ROLES,
  customerMode: 'create',
  matchDatabaseId: '',
  matchEmailFieldId: '',
  namePrefix: '',
  displayCurrency: '',
  recurrence: { kind: 'daily', hour: 9, minute: 0 },
};

describe('classifyStripeKey', () => {
  it('accepts a restricted key and names its mode', () => {
    expect(classifyStripeKey('rk_test_51AbCdEfGhIj')).toEqual({ ok: true, mode: 'test' });
    expect(classifyStripeKey('  rk_live_51AbCdEfGhIj  ')).toEqual({ ok: true, mode: 'live' });
  });
  it('refuses a secret key, a publishable key, junk and nothing — each with its own reason', () => {
    expect(classifyStripeKey('sk_live_51AbCdEfGhIj')).toEqual({ ok: false, reason: 'secret' });
    expect(classifyStripeKey('pk_test_51AbCdEfGhIj')).toEqual({ ok: false, reason: 'publishable' });
    expect(classifyStripeKey('whsec_abc')).toEqual({ ok: false, reason: 'unrecognised' });
    expect(classifyStripeKey('rk_test_short')).toEqual({ ok: false, reason: 'unrecognised' });
    expect(classifyStripeKey('   ')).toEqual({ ok: false, reason: 'empty' });
  });
});

describe('STRIPE_KEY_ALWAYS_READ (ticket #1475)', () => {
  it('names Account: a key that cannot read its account is refused by the server whatever objects were chosen', () => {
    expect(STRIPE_KEY_ALWAYS_READ).toEqual(['Account']);
    expect(keyResourcesFor(ALL_STRIPE_ROLES)).not.toContain('Account');
  });
});

describe('keyResourcesFor', () => {
  it('lists Read resources for exactly the chosen objects, deduplicated and sorted', () => {
    expect(keyResourcesFor(['payments', 'customers'])).toEqual(['Charges', 'Customers']);
    expect(keyResourcesFor(ALL_STRIPE_ROLES)).toEqual(['Charges', 'Customers', 'Invoices', 'Prices', 'Products', 'Refunds', 'Subscriptions']);
  });
});

describe('buildSetupBody', () => {
  it('leaves objects out when all seven are chosen, so the server default (all seven) applies', () => {
    expect(buildSetupBody(base)).toEqual({ space_id: 'space-1', connection_id: 'conn-1', recurrence: { kind: 'daily', hour: 9, minute: 0 } });
  });
  it('sends the list when only some are chosen, in display order', () => {
    expect(buildSetupBody({ ...base, objects: ['invoices', 'customers'] })['objects']).toEqual(['customers', 'invoices']);
  });
  it('matching onto an existing database drops customers from the list and sends match_customers', () => {
    const body = buildSetupBody({ ...base, objects: ['customers', 'invoices'], customerMode: 'match', matchDatabaseId: 'db-clients', matchEmailFieldId: 'f-email' });
    expect(body['objects']).toEqual(['invoices']);
    expect(body['match_customers']).toEqual({ database_id: 'db-clients', email_field_id: 'f-email' });
  });
  it('matching with every other object chosen leaves objects out (the server adds the matched side itself)', () => {
    const body = buildSetupBody({ ...base, customerMode: 'match', matchDatabaseId: 'd', matchEmailFieldId: 'f' });
    expect(body).not.toHaveProperty('objects');
  });
  it('matching with nothing else chosen still sends a list — left out, the server default would create all seven', () => {
    const body = buildSetupBody({ ...base, objects: ['customers'], customerMode: 'match', matchDatabaseId: 'd', matchEmailFieldId: 'f' });
    expect(body['objects']).toEqual(['customers']);
  });
  it('carries the prefix and an upper-cased currency only when set', () => {
    const body = buildSetupBody({ ...base, namePrefix: ' Test ', displayCurrency: 'usd' });
    expect(body['name_prefix']).toBe('Test');
    expect(body['display_currency']).toBe('USD');
    expect(buildSetupBody(base)).not.toHaveProperty('name_prefix');
    expect(buildSetupBody(base)).not.toHaveProperty('display_currency');
  });
  it('carries the chosen schedule', () => {
    expect(buildSetupBody({ ...base, recurrence: { kind: 'hourly', minute: 15 } })['recurrence']).toEqual({ kind: 'hourly', minute: 15 });
  });
});

describe('setupBlocker', () => {
  it('is null for a complete form', () => expect(setupBlocker(base)).toBeNull());
  it('names each missing piece', () => {
    expect(setupBlocker({ ...base, connectionId: '' })).toMatch(/Connect Stripe/);
    expect(setupBlocker({ ...base, spaceId: '' })).toMatch(/space/);
    expect(setupBlocker({ ...base, objects: [] })).toMatch(/at least one/);
    expect(setupBlocker({ ...base, customerMode: 'match' })).toMatch(/email field/);
    expect(setupBlocker({ ...base, displayCurrency: 'US' })).toMatch(/three letters/);
  });
  it('matching with only Customers ticked is complete once the database and field are chosen', () => {
    expect(setupBlocker({ ...base, objects: ['customers'], customerMode: 'match', matchDatabaseId: 'd', matchEmailFieldId: 'f' })).toBeNull();
  });
});

describe('matchableEmailFields', () => {
  it('offers the email fields, drops system, deprecated and other types', () => {
    const fields = [
      { id: 'a', type: 'email', isSystem: false },
      { id: 'b', type: 'text', isSystem: false },
      { id: 'c', type: 'email', isSystem: true },
      { id: 'd', type: 'number', isSystem: false },
      { id: 'e', type: 'email', isSystem: false, deprecated: true },
    ];
    expect(matchableEmailFields(fields).map((f) => f.id)).toEqual(['a']);
  });
  it('falls back to text fields only when there is no email field', () => {
    const fields = [
      { id: 'n', type: 'title', isSystem: false },
      { id: 't1', type: 'text', isSystem: false },
      { id: 't2', type: 'text', isSystem: false },
      { id: 's', type: 'text', isSystem: true },
    ];
    expect(matchableEmailFields(fields).map((f) => f.id)).toEqual(['t1', 't2']);
  });
  it('is empty when the database has neither', () => {
    expect(matchableEmailFields([{ id: 'n', type: 'title', isSystem: false }])).toEqual([]);
  });
});

const result = (sources: SetupResult['sources']): SetupResult => ({
  space_id: 's',
  databases: { customers: 'd1', invoices: 'd2' },
  relations: [],
  sources,
  recurrence: { kind: 'daily', hour: 9, minute: 0 },
  customer_match: null,
  notes: [],
});

describe('setup result', () => {
  const ok = result([
    { role: 'customers', source_id: 'x1', attached: true },
    { role: 'invoices', source_id: 'x2', attached: true },
  ]);
  const partial = result([
    { role: 'customers', source_id: 'x1', attached: true },
    { role: 'invoices', source_id: null, attached: false, error: 'boom' },
  ]);
  it('says success only when every source attached', () => {
    expect(setupHeadline(ok)).toBe('Stripe is set up: 2 databases, 2 sources on their schedule.');
    expect(setupHeadline(partial)).toBe('2 databases created, but only 1 of 2 sources attached. The databases are kept.');
  });
  it('syncs only the sources that attached and reports the ones that did not', () => {
    expect(syncableSources(partial).map((s) => s.role)).toEqual(['customers']);
    expect(sourceFailures(partial).map((s) => s.error)).toEqual(['boom']);
  });
  it('summarises a sync run honestly when one source fails', () => {
    expect(syncSummary([{ role: 'customers', status: 'ok', created: 3, updated: 1 }])).toBe('Synced 1 source: 3 created, 1 updated.');
    expect(syncSummary([{ role: 'customers', status: 'ok', created: 3, updated: 0 }, { role: 'invoices', status: 'error', error: 'x' }])).toBe(
      '1 of 2 sources synced (3 created, 0 updated). 1 failed.',
    );
  });
});

describe('customer match tally and wording helpers', () => {
  it('names skipped customers instead of folding them into synced', () => {
    expect(matchLine({ matched: 2, ambiguous: 0, unmatched: 0 })).toBe('2 matched');
    expect(matchLine({ matched: 2, ambiguous: 1, unmatched: 3 })).toBe(
      '2 matched · 1 skipped (more than one record with that email) · 3 skipped (no record with that email)',
    );
  });
  it('reads match_existing off a run, and returns nothing for any other run', () => {
    expect(matchStatsOf({ match_existing: { matched: 2, ambiguous: 0, unmatched: 1 } })).toEqual({ matched: 2, ambiguous: 0, unmatched: 1 });
    expect(matchStatsOf({ other: 1 })).toBeUndefined();
    expect(matchStatsOf(null)).toBeUndefined();
  });
  it('lowers only the first letter, so UTC stays UTC', () => {
    expect(lowerFirst('Daily at 09:00 UTC')).toBe('daily at 09:00 UTC');
  });
  it('drops the note that names an API parameter, keeps the rest', () => {
    expect(visibleNotes(['a', 'Set display_currency to format them', 'b'])).toEqual(['a', 'b']);
  });
  it('drops the API note that says nothing has synced, which the page words itself', () => {
    expect(visibleNotes(['Nothing has synced yet: each source runs on its schedule.', 'keep me'])).toEqual(['keep me']);
  });
  it('says the scheduler backfills before a sync, and nothing after one', () => {
    expect(syncNote(false)).toMatch(/first sync starts within about a minute/);
    expect(syncNote(true)).toBeNull();
  });
});
