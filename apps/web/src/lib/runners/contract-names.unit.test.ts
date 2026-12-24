import { describe, expect, it } from 'vitest';
import { entryWord, groupChanges, UNNAMED_TARGET } from './contract';
import type { NameOf } from './contract';

const names: Record<string, string> = { 'db-1': 'Orders', 'sp-1': 'Studio' };
const nameOf: NameOf = (_s, id) => names[id] ?? null;

describe('contract rows name what they point at', () => {
  it('a database or space is its name, never its id; an unknown one is said plainly', () => {
    expect(entryWord('databases', 'db-1', nameOf)).toBe('Orders');
    expect(entryWord('spaces', 'sp-1', nameOf)).toBe('Studio');
    expect(entryWord('databases', 'gone', nameOf)).toBe(UNNAMED_TARGET.databases);
    // asks-first words and plain lists are untouched
    expect(entryWord('ask_first', 'delete', nameOf)).not.toBe('delete'.toUpperCase());
    expect(entryWord('always', 'db-1', nameOf)).toBe('db-1');
  });

  it('a Works in change lists names kept, added (+) and removed', () => {
    const change = { section: 'access', setting: 'databases', label: 'Works in', kind: 'mixed', signed: ['db-1', 'db-2'], live: ['db-1', 'db-3'], added: ['db-3'], removed: ['db-2'] };
    names['db-2'] = 'Invoices';
    names['db-3'] = 'Quotes';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { waits, force } = groupChanges([change as any], nameOf);
    expect(waits[0]!.kept).toEqual(['Orders']);
    expect(waits[0]!.added).toEqual(['Quotes']);
    expect(force[0]!.removed).toEqual(['Invoices']);
  });
});
