import type { DatabaseSummary, Space } from './queries';

/**
 * Ticket #1551: the model behind Home's "All places". Databases grouped by the space they live in, in the order the spaces list gives
 * them. It decides nothing about WHICH databases are listed (the caller's list is the list), and it never invents a space the viewer
 * was not shown: a database whose space is not in the viewer's list goes in one trailing group, named for what it is.
 *
 * `sameName` is true when another database the viewer can see carries the same name (case ignored): the row then says which space it
 * is in, because the name alone does not tell two of them apart (ticket #1207, the reason the old list named the space on every row).
 */
export interface Place {
  id: string;
  name: string;
  icon: string | null;
  color: string | null;
  spaceName: string;
  sameName: boolean;
}

export interface PlaceGroup {
  /** The space id, or `other` for databases whose space the viewer's list does not contain. */
  id: string;
  name: string;
  places: Place[];
}

export const OTHER_PLACES = 'Other places';

export function groupPlaces(
  databases: ReadonlyArray<Pick<DatabaseSummary, 'id' | 'name' | 'icon' | 'color' | 'spaceId'>>,
  spaces: ReadonlyArray<Pick<Space, 'id' | 'name'>>,
): PlaceGroup[] {
  const key = (n: string) => n.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const d of databases) counts.set(key(d.name), (counts.get(key(d.name)) ?? 0) + 1);

  const known = new Set(spaces.map((s) => s.id));
  const place = (d: (typeof databases)[number], spaceName: string): Place => ({
    id: d.id,
    name: d.name,
    icon: d.icon ?? null,
    color: d.color ?? null,
    spaceName,
    sameName: (counts.get(key(d.name)) ?? 0) > 1,
  });

  const groups: PlaceGroup[] = spaces
    .map((s) => ({ id: s.id, name: s.name, places: databases.filter((d) => d.spaceId === s.id).map((d) => place(d, s.name)) }))
    .filter((g) => g.places.length > 0);
  const orphans = databases.filter((d) => !known.has(d.spaceId));
  if (orphans.length > 0) groups.push({ id: 'other', name: OTHER_PLACES, places: orphans.map((d) => place(d, OTHER_PLACES)) });
  return groups;
}
