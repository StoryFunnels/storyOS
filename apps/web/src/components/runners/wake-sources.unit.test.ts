import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { AgentWakeSourcesResponse } from '@storyos/schemas';
import { WakeSourcesValue } from './agent-wake-facts';
import { canReadWakeSources, scheduleWords, wakeSourcesView, withheldSourcesLine } from '@/lib/runners/wake-sources';

/** Ticket #1289 — "Wakes when" from the one wake-sources call. Fixtures are local test data only. */
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const clients = { id: U(1), name: 'Clients', exists: true, is_system: false };
const issues = { id: U(2), name: 'Issues', exists: true, is_system: false };
const gone = { id: U(3), name: null, exists: false, is_system: false };
const members = { id: U(4), name: 'Members', exists: true, is_system: true };
const trigger = (o: Record<string, unknown> = {}) => ({
  kind: 'agent_trigger' as const,
  id: U(10),
  binding: 'state' as const,
  database: clients,
  state_field: { id: 'f1', name: 'Status' },
  state_option: { id: 'o1', name: 'Onboarding' },
  relation_field: null,
  human_gate: false,
  condition: null,
  enabled: true,
  ...o,
});
const rule = (o: Record<string, unknown> = {}) => ({
  kind: 'automation' as const,
  id: U(20),
  name: 'Welcome new clients',
  label: 'Welcome new clients',
  enabled: true,
  database: clients,
  trigger: { type: 'record_created' as const, field: null, relation_field: null, direction: null, schedule: null },
  ...o,
});
const withheldRule = rule({ id: null, name: null, label: 'A rule in Clients', enabled: null, trigger: null });
const button = (o: Record<string, unknown> = {}) => ({ kind: 'button' as const, id: U(30), name: 'Send to client', database: clients, ...o });
const builtIn = (reason: string, title: string) => ({ kind: 'built_in' as const, reason, title, description: `${title} (description).` });
const BUILT_INS = [builtIn('mention', '@mention in a comment'), builtIn('manual', 'Run now, or delegate a record'), builtIn('catch_up', 'Catch-up')];
const res = (sources: unknown[], withheld_count = 0) => ({ agent_id: U(99), sources: [...sources, ...BUILT_INS], withheld_count }) as unknown as AgentWakeSourcesResponse;
const draw = (value: AgentWakeSourcesResponse, ws = 'w1') => renderToStaticMarkup(createElement(WakeSourcesValue, { state: { status: 'ready', value }, ws, onRetry: () => {} }) as never);
const lineTexts = (value: AgentWakeSourcesResponse) => wakeSourcesView(value).lines.map((l) => l.text);

describe('agent triggers', () => {
  it('a state trigger reads in words with its database linked', () => {
    const html = draw(res([trigger()]));
    expect(html).toContain('A client’s Status becomes Onboarding');
    expect(html).toContain(`href="/w/w1/d/${clients.id}"`);
    expect(html).not.toContain('>Off<');
  });
  it('an assignment trigger reads as one', () => {
    expect(lineTexts(res([trigger({ binding: 'relation', relation_field: { id: 'r', name: 'Owner' } })]))[0]).toBe('A client is assigned to it');
  });
  it('the article follows the noun', () => {
    expect(lineTexts(res([trigger({ database: issues, state_field: { id: 'a', name: 'State' }, state_option: { id: 'b', name: 'Triage' } })]))[0]).toBe('An issue’s State becomes Triage');
  });
  it('an Off trigger is listed and marked Off, never hidden', () => {
    const html = draw(res([trigger({ enabled: false })]));
    expect(html).toContain('data-state="off"');
    expect(html).toContain('>Off<');
    expect(html).toContain('A client’s Status becomes Onboarding');
  });
  it('a human-gated trigger says a person starts it', () => {
    expect(draw(res([trigger({ human_gate: true })]))).toContain('Starts only when you do');
  });
  it('an Off human-gated trigger says Off, not that you start it', () => {
    const html = draw(res([trigger({ human_gate: true, enabled: false })]));
    expect(html).toContain('>Off<');
    expect(html).not.toContain('Starts only when you do');
  });
  it('deleted field and option read as deleted, never an id', () => {
    const [opt, fld, rel] = lineTexts(res([trigger({ state_option: { id: 'o-gone-9f3', name: null } }), trigger({ state_field: { id: 'f-gone-9f3', name: null }, state_option: null }), trigger({ binding: 'relation', relation_field: { id: 'r-gone-9f3', name: null } })]));
    expect(opt).toBe('A client’s Status becomes a deleted option');
    expect(fld).toBe('A client enters a state on a deleted field');
    expect(rel).toBe('A client is assigned to it (a deleted field)');
    for (const t of [opt, fld, rel]) expect(t).not.toMatch(/-gone-|[0-9a-f]{8}-/);
  });
  it('a deleted database reads as deleted and is not linked', () => {
    const html = draw(res([trigger({ database: gone })]));
    expect(html).toContain('A trigger on a deleted database');
    expect(html).not.toContain('href=');
    expect(html).not.toContain(U(3));
  });
  it('a system database is only named, never described', () => {
    expect(lineTexts(res([trigger({ database: members, state_field: { id: 'x', name: null }, state_option: { id: 'y', name: null } })]))[0]).toBe('A trigger on Members');
  });
  it('a filtered trigger says so', () => {
    expect(lineTexts(res([trigger({ condition: { and: [] } })]))[0]).toContain('when the record matches its filter');
  });
});

describe('automation rules', () => {
  it('a readable rule: its trigger in words and its name, with its state', () => {
    const html = draw(res([rule()]));
    expect(html).toContain('A new client is added · rule “Welcome new clients”');
    expect(html).toContain('>On<');
  });
  it('a rule switched off is listed, marked Off', () => {
    const html = draw(res([rule({ enabled: false })]));
    expect(html).toContain('>Off<');
    expect(html).toContain('Welcome new clients');
  });
  it('a withheld rule (null name and trigger) reads the label "A rule in <database>", never blank or an id, and claims neither On nor Off', () => {
    const html = draw(res([withheldRule]));
    expect(html).toContain('A rule in Clients');
    expect(html).toContain('data-state="unknown"');
    expect(html).not.toContain('>On<');
    expect(html).not.toContain('>Off<');
    expect(html).not.toContain('null');
  });
  it('a withheld rule with a blank label still reads as a rule in its database', () => {
    expect(lineTexts(res([rule({ id: null, name: null, label: '  ', enabled: null, trigger: null })]))[0]).toBe('A rule in Clients');
    expect(lineTexts(res([rule({ id: null, name: null, label: '', enabled: null, trigger: null, database: gone })]))[0]).toBe('A rule in a deleted database');
  });
  it('each trigger type reads in words', () => {
    const t = (trigger: Record<string, unknown>) => lineTexts(res([rule({ trigger: { field: null, relation_field: null, direction: null, schedule: null, ...trigger } })]))[0];
    expect(t({ type: 'record_updated', field: { id: 'f', name: 'Status' } })).toContain('A client’s Status changes');
    expect(t({ type: 'record_updated' })).toContain('A client changes');
    expect(t({ type: 'record_updated', field: { id: 'f', name: null } })).toContain('A client’s a deleted field changes');
    expect(t({ type: 'record_linked', relation_field: { id: 'r', name: 'Owner' }, direction: 'link' })).toContain('A client’s Owner is linked');
    expect(t({ type: 'record_linked', relation_field: null })).toContain('A client’s a relation is linked or unlinked');
    expect(t({ type: 'webhook_received' })).toContain('A webhook is received');
    expect(t({ type: 'schedule', schedule: { every: 'day', at: '09:00' } })).toContain('Every day at 09:00');
  });
  it('a schedule reads in words', () => {
    expect(scheduleWords({ every: 'minutes', minutes: 15 })).toBe('Every 15 minutes');
    expect(scheduleWords({ every: 'hour' })).toBe('Every hour');
    expect(scheduleWords({ every: 'week', weekday: 1, at: '08:30' })).toBe('Every Monday at 08:30');
    expect(scheduleWords({ every: 'week', weekday: 0 })).toBe('Every Sunday');
    expect(scheduleWords({ every: 'day', at: '09:00', weekdays: [1, 5], timezone: 'Europe/Kyiv' })).toBe('Every day at 09:00 on Monday, Friday (Europe/Kyiv)');
  });
});

describe('buttons', () => {
  it('reads "Pressing <button> on <database>"', () => {
    expect(draw(res([button()]))).toContain('Pressing “Send to client” on Clients');
  });
  it('a button with no readable name says "a button", never an id', () => {
    const [text] = lineTexts(res([button({ name: null })]));
    expect(text).toBe('Pressing a button on Clients');
    expect(text).not.toContain(U(30));
  });
  it('a button on a deleted database reads as deleted', () => {
    expect(lineTexts(res([button({ database: gone })]))[0]).toBe('Pressing “Send to client” on a deleted database');
  });
});

describe('built-ins, withheld, empty', () => {
  it('lists the API\'s own built-in titles as one short group, after the configured sources', () => {
    const html = draw(res([trigger()]));
    expect(html).toContain('Also: @mention in a comment · Run now, or delegate a record · Catch-up');
    expect(html).toContain('Catch-up (description).');
    expect(html.indexOf('A client’s Status')).toBeLessThan(html.indexOf('Also:'));
  });
  it('built-ins are not drawn as lines', () => {
    expect(wakeSourcesView(res([trigger()])).lines).toHaveLength(1);
  });
  it('withheld_count shows one line, and nothing is named', () => {
    expect(draw(res([trigger()], 3))).toContain('3 more on databases you can’t open');
    expect(draw(res([], 1))).toContain('1 more on a database you can’t open');
    expect(draw(res([trigger()], 0))).not.toContain('can’t open');
    expect(withheldSourcesLine(0)).toBeNull();
  });
  it('empty (no source but the built-ins) says nothing is set up and still lists the built-ins; it never says nothing wakes it', () => {
    const html = draw(res([]));
    expect(html).toContain('Nothing set up for it yet.');
    expect(html).toContain('Also: @mention in a comment');
    expect(html).not.toMatch(/never wakes|nothing wakes|Wake rules are set per database/i);
  });
  it('the old "set per database, in Automations" line is gone', () => {
    expect(draw(res([trigger()]))).not.toContain('Automations');
  });
});

describe('states of the call', () => {
  const html = (state: unknown, onRetry = () => {}) => renderToStaticMarkup(createElement(WakeSourcesValue, { state, ws: 'w1', onRetry } as never));
  it('loading says so', () => expect(html({ status: 'loading' })).toContain('Loading…'));
  it('failed is a quiet line with Try again, never an empty list', () => {
    const h = html({ status: 'failed' });
    expect(h).toContain('Couldn’t load what wakes this agent');
    expect(h).toContain('Try again');
    expect(h).not.toContain('Nothing set up');
    expect(h).not.toContain('data-testid="agent-wakes-when"');
  });
  it('hidden draws nothing at all: no list, no claim', () => expect(html({ status: 'hidden' })).toBe(''));
});

describe('who sees the row', () => {
  it('an admin, or the agent\'s manager; nobody else (member who is not the manager, guest, unknown role)', () => {
    expect(canReadWakeSources({ role: 'admin', isManager: false })).toBe(true);
    expect(canReadWakeSources({ role: 'member', isManager: true })).toBe(true);
    expect(canReadWakeSources({ role: 'member', isManager: false })).toBe(false);
    expect(canReadWakeSources({ role: 'guest', isManager: true })).toBe(false);
    expect(canReadWakeSources({ role: undefined, isManager: true })).toBe(false);
    expect(canReadWakeSources({ role: 'viewer', isManager: false })).toBe(false);
  });
  it('the page gates the request on it, hides the row on a 404/403, and no longer reads triggers client-side', () => {
    const page = readFileSync(new URL('./agent-page.tsx', import.meta.url), 'utf8');
    expect(page).toContain('canReadWakeSources({ role, isManager: canChangeRunsOn(agent?.ownerId, me) })');
    expect(page).toContain('useAgentWakeSources(ws, agentId, readsWakeSources)');
    expect(page).toContain("wakeSources.state.status === 'hidden' ? null");
    expect(page).not.toContain('useAgentWakeLines');
    const hook = readFileSync(new URL('../../lib/runners/use-agent-facts.ts', import.meta.url), 'utf8');
    expect(hook).toContain("response?.status === 404 || response?.status === 403");
    expect(hook).toContain('enabled: enabled &&');
  });
});
