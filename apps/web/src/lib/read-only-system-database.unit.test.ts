import { describe, expect, it } from 'vitest';
import { isReadOnlySystemDatabase } from './system-databases';

/**
 * Ticket #1421 — the UI's mirror of the server's READ_ONLY_SYSTEM_KEYS: a person cannot write the Time off database, its links
 * included, so a Members record must not offer "Add" on its Time off field. Keyed on the system key the API sends with every
 * database, never on the name (a person's own database called "Time off" stays an ordinary one).
 */
describe('isReadOnlySystemDatabase (ticket #1421)', () => {
  it('is true for the Time off system database', () => {
    expect(isReadOnlySystemDatabase({ name: 'Time off', isSystem: true, systemKey: 'time_off' })).toBe(true);
  });

  it('keeps every other database writable: a user database by that name, Members, the agent pack, unknown', () => {
    expect(isReadOnlySystemDatabase({ name: 'Time off', isSystem: false, systemKey: null })).toBe(false);
    expect(isReadOnlySystemDatabase({ name: 'Time off', isSystem: false, systemKey: 'time_off' })).toBe(false);
    expect(isReadOnlySystemDatabase({ name: 'Members', isSystem: true, systemKey: 'members' })).toBe(false);
    expect(isReadOnlySystemDatabase({ name: 'Agents', isSystem: true, systemKey: 'agents' })).toBe(false);
    expect(isReadOnlySystemDatabase({ name: 'Time off', isSystem: true })).toBe(false);
    expect(isReadOnlySystemDatabase(undefined)).toBe(false);
  });
});
