import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { INVITE_ERROR_CODES, joinFailureFrom } from './invite-api';
import { joinFailureMessage } from './invite-screen';

/**
 * Ticket #1402 — `invite_email_unverified` (ticket #1347) was added to the API with no entry in the web's code table, so the one
 * message that tells a person what to DO fell through to "Could not join the workspace". This pins the table to the API.
 *
 * HOW THE LIST IS DERIVED (honestly): a text scan of `InvitesService.accept` in apps/api/src/workspaces/invites.service.ts for every
 * `codedException(<status>, '<code>', …)`. POST /invites/accept calls accept() directly and POST /workspaces with `invite_token`
 * calls the same accept() (workspaces.controller.ts), so that one method is the whole coded surface of both routes. It is a
 * regex over source, not a runtime enumeration: a code raised from a helper accept() calls, or built from a variable, is invisible
 * to it. The floor assertion below fails if the scan ever finds fewer than the six codes known today, so a broken scan cannot
 * pass as "nothing to check".
 */
const here = fileURLToPath(new URL('.', import.meta.url));
const source = readFileSync(join(here, '../../../api/src/workspaces/invites.service.ts'), 'utf8');

function acceptMethodBody(): string {
  const start = source.indexOf('async accept(');
  expect(start, 'InvitesService.accept not found: the scan is stale').toBeGreaterThan(-1);
  // The method ends where the next class member begins: a line indented two spaces that opens a method.
  const next = source.slice(start + 1).search(/\n {2}(?:async |private |public |protected )?[a-zA-Z]+\(.*\{\n/);
  return next === -1 ? source.slice(start) : source.slice(start, start + 1 + next);
}

const codesAcceptCanReturn = [...new Set([...acceptMethodBody().matchAll(/codedException\(\s*\d+\s*,\s*'([a-z_]+)'/g)].map((m) => m[1]!))];

describe('every coded refusal of an invite accept has its own entry in the web table', () => {
  it('the scan still finds the known codes (a broken scan must not pass as nothing to check)', () => {
    expect(codesAcceptCanReturn).toEqual(
      expect.arrayContaining([
        'invite_not_found',
        'invite_revoked',
        'invite_expired',
        'invite_email_mismatch',
        'invite_email_unverified',
        'already_a_member',
      ]),
    );
  });

  it.each(codesAcceptCanReturn)('%s is in the table and is not the generic failure', (code) => {
    expect(Object.keys(INVITE_ERROR_CODES), `${code} is raised by InvitesService.accept but the web has no entry for it`).toContain(code);
    expect(joinFailureFrom({ error: { code } })).not.toBe('other');
  });

  it('the table names no code the API no longer raises', () => {
    for (const code of Object.keys(INVITE_ERROR_CODES)) expect(codesAcceptCanReturn).toContain(code);
  });

  it('every failure the table can produce has its own sentence, not the generic retry', () => {
    const generic = joinFailureMessage('other', null);
    for (const failure of new Set(Object.values(INVITE_ERROR_CODES))) expect(joinFailureMessage(failure, 'Maple Ridge')).not.toBe(generic);
  });
});

describe('the unverified refusal (ticket #1402)', () => {
  it('maps to unverified and says to verify the address, not "try again"', () => {
    expect(joinFailureFrom({ error: { code: 'invite_email_unverified' } })).toBe('unverified');
    const msg = joinFailureMessage('unverified', null);
    expect(msg).toMatch(/verify your email address/i);
    expect(msg).not.toMatch(/try again/i);
  });
});
