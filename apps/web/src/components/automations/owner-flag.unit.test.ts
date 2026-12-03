import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { QueryClient } from '@tanstack/react-query';
import {
  canTakeOver,
  ownerFlagSentence,
  OwnerFlag,
  TAKE_OVER_PATH,
  takeOverAutomation,
  withTakenOver,
} from './owner-flag';
import type { OwnerFlagRule, TakeOverClient } from './owner-flag';

/**
 * Ticket #1361 (AC6) — the Take over action next to the "needs a new owner" flag. Static renders (react-dom/server, no jsdom in this
 * repo, see vitest.config.ts) for what is drawn, and the pure pieces the panel wires together for the call and the cache update.
 */

const flagged: OwnerFlagRule = {
  id: 'rule-1',
  enabled: true,
  createdBy: 'old-owner',
  needsNewOwner: true,
  needsNewOwnerReason: 'lacks_access',
};

const render = (props: Partial<Parameters<typeof OwnerFlag>[0]>) =>
  renderToStaticMarkup(createElement(OwnerFlag, { rule: flagged, allowed: false, onTakeOver: () => {}, ...props }));

describe('canTakeOver — who is shown the button', () => {
  it('a creator on the database sees it on a flagged rule', () => {
    expect(canTakeOver({ rule: flagged, myAccess: 'creator', currentUserId: 'me' })).toBe(true);
  });

  it('an admin sees it', () => {
    expect(canTakeOver({ rule: flagged, myAccess: 'admin', currentUserId: 'me' })).toBe(true);
  });

  it.each(['viewer', 'commenter', 'contributor', 'editor'] as const)('%s on the database does not (the API refuses below creator)', (access) => {
    expect(canTakeOver({ rule: flagged, myAccess: access, currentUserId: 'me' })).toBe(false);
  });

  it('unknown access (database not loaded yet) does not', () => {
    expect(canTakeOver({ rule: flagged, myAccess: undefined, currentUserId: 'me' })).toBe(false);
  });

  it('nobody sees it on a rule that does not need a new owner', () => {
    expect(canTakeOver({ rule: { ...flagged, needsNewOwner: false, needsNewOwnerReason: null }, myAccess: 'admin', currentUserId: 'me' })).toBe(
      false,
    );
  });

  it('the current owner is not offered it (taking over your own rule changes nothing)', () => {
    expect(canTakeOver({ rule: flagged, myAccess: 'admin', currentUserId: 'old-owner' })).toBe(false);
  });

  it('a rule with no owner recorded can be taken over', () => {
    expect(
      canTakeOver({ rule: { ...flagged, createdBy: null, needsNewOwnerReason: 'missing' }, myAccess: 'creator', currentUserId: 'me' }),
    ).toBe(true);
  });
});

describe('OwnerFlag — what is drawn', () => {
  it('shows the flag and the Take over button to an allowed person', () => {
    const html = render({ allowed: true });
    expect(html).toContain('Needs a new owner.');
    expect(html).toContain(ownerFlagSentence('lacks_access'));
    expect(html).toContain('data-testid="owner-flag-take-over"');
    expect(html).toContain('Take over');
  });

  it('shows the flag but NO button to someone who is not allowed', () => {
    const html = render({ allowed: false });
    expect(html).toContain('Needs a new owner.');
    expect(html).not.toContain('owner-flag-take-over');
    expect(html).not.toContain('Take over');
  });

  it('draws nothing at all once the flag is cleared', () => {
    expect(render({ allowed: true, rule: { ...flagged, needsNewOwner: false, needsNewOwnerReason: null } })).toBe('');
  });

  it('AC4: on a switched-off rule it says taking over leaves it off, and never says it turns it on', () => {
    const html = render({ allowed: true, rule: { ...flagged, enabled: false } });
    expect(html).toContain('Taking it over leaves it off');
    expect(html).not.toMatch(/re-?enables?|turns? it on/i);
  });

  it('an enabled rule carries no "stays off" note', () => {
    expect(render({ allowed: true })).not.toContain('leaves it off');
  });

  it('shows the refusal message under the button', () => {
    const msg = 'You cannot take this rule over: its create_record action needs access you do not have.';
    const html = render({ allowed: true, error: msg });
    expect(html).toContain('role="alert"');
    expect(html).toContain(msg);
  });

  it('disables the button while the call is in flight', () => {
    const html = render({ allowed: true, busy: true });
    expect(html).toContain('Taking over…');
    expect(html).toMatch(/<button[^>]*disabled/);
  });

  it.each([
    ['missing', 'no owner'],
    ['left', 'left the workspace'],
    ['lacks_access', 'no longer has the access'],
  ] as const)('reason %s reads "%s"', (reason, words) => {
    expect(ownerFlagSentence(reason)).toContain(words);
  });
});

describe('takeOverAutomation — the call', () => {
  it('POSTs the take-over route with the workspace, database and rule, and no body', async () => {
    const saved = { ...flagged, createdBy: 'me', needsNewOwner: false, needsNewOwnerReason: null };
    const POST = vi.fn(async () => ({ data: saved }));
    const result = await takeOverAutomation({ POST } as TakeOverClient, 'ws-1', 'db-1', 'rule-1');
    expect(POST).toHaveBeenCalledOnce();
    expect(POST).toHaveBeenCalledWith('/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/take-over', {
      params: { path: { ws: 'ws-1', db: 'db-1', id: 'rule-1' } },
    });
    expect(TAKE_OVER_PATH).toBe('/api/v1/workspaces/{ws}/databases/{db}/automations/{id}/take-over');
    expect(result).toEqual(saved);
  });

  it('throws the API error envelope on a refusal, so the panel can show its message', async () => {
    const envelope = { error: { code: 'automation_takeover_no_access', message: 'You cannot take this rule over.' } };
    const POST = vi.fn(async () => ({ error: envelope }));
    await expect(takeOverAutomation({ POST } as TakeOverClient, 'ws-1', 'db-1', 'rule-1')).rejects.toBe(envelope);
  });
});

describe('withTakenOver — the flag clears after success', () => {
  it('swaps the taken-over rule for the API answer in the cached list, leaving the others', () => {
    const other = { ...flagged, id: 'rule-2' };
    const qc = new QueryClient();
    const key = ['automations', 'ws-1', 'db-1'];
    qc.setQueryData(key, [flagged, other]);
    const saved = { ...flagged, createdBy: 'me', needsNewOwner: false, needsNewOwnerReason: null };
    qc.setQueryData<OwnerFlagRule[]>(key, (prev) => withTakenOver(prev, saved));
    const after = qc.getQueryData<OwnerFlagRule[]>(key)!;
    expect(after[0]).toMatchObject({ id: 'rule-1', createdBy: 'me', needsNewOwner: false });
    expect(after[1]).toBe(other);
    expect(renderToStaticMarkup(createElement(OwnerFlag, { rule: after[0]!, allowed: true, onTakeOver: () => {} }))).toBe('');
  });

  it('keeps a switched-off rule off (AC4: the answer carries enabled as it was)', () => {
    const off = { ...flagged, enabled: false };
    const saved = { ...off, createdBy: 'me', needsNewOwner: false, needsNewOwnerReason: null };
    expect(withTakenOver([off], saved)![0]!.enabled).toBe(false);
  });

  it('leaves an empty cache empty', () => {
    expect(withTakenOver(undefined, flagged)).toBeUndefined();
  });
});

/** The panel is a client component with queries and a dialog, not statically renderable here; pin the wiring it owns instead. */
describe('automations panel wiring', () => {
  const src = readFileSync(fileURLToPath(new URL('../automations-panel.tsx', import.meta.url)), 'utf8');

  it('gates the button with canTakeOver on the database access and the signed-in user', () => {
    expect(src).toContain('canTakeOver({ rule, myAccess: database.data?.my_access, currentUserId: session?.user.id })');
  });

  it('on success updates the cached list and invalidates it', () => {
    const block = src.slice(src.indexOf('const takeOver = useMutation'), src.indexOf('const remove = useMutation'));
    expect(block).toContain("qc.setQueryData<Rule[]>(['automations', ws, db], (prev) => withTakenOver(prev, saved))");
    expect(block).toContain('invalidate()');
    expect(block).toContain('apiErrorMessage(e,');
  });

  it('draws the flag in each rule row', () => {
    expect(src).toMatch(/<OwnerFlag\s+rule=\{rule\}/);
  });
});
