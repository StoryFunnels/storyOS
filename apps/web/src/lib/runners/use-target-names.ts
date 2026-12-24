'use client';

import { useMemo } from 'react';
import { useDatabases, useSpaces } from '@/lib/queries';
import type { NameOf } from './contract';

/** Database and space names for the contract screens: the API stores ids, a person reads names. Null for one that is gone or not theirs to open. */
export function useTargetNames(ws: string): NameOf {
  const dbs = useDatabases(ws);
  const spaces = useSpaces(ws);
  return useMemo(() => {
    const d = new Map((dbs.data ?? []).map((x) => [x.id, x.name]));
    const s = new Map((spaces.data ?? []).map((x) => [x.id, x.name]));
    return (setting, id) => (setting === 'databases' ? d : s).get(id) ?? null;
  }, [dbs.data, spaces.data]);
}
