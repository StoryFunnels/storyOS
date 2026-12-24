/**
 * Ticket #1551: Home loads without the page jumping. Each block that arrives late (Needs you, Due, Recently used, Who is out) holds its
 * place while it loads, so what is below it does not move when it lands.
 *
 * The height held is the one the block had the last time this person saw it, kept on this device and separately for a phone and a
 * wide screen (the same block is a different height in one column). A block that was empty or absent last time holds nothing, so there
 * is no gap where nothing will appear. The first time, a typical height stands in.
 */
const KEY = 'storyos-home-heights';

export type HeightStore = Pick<Storage, 'getItem' | 'setItem'>;

function safeStore(): HeightStore | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** A phone column and the two-column layout differ, so a height is remembered per layout. */
export function layoutKey(id: string, wide: boolean): string {
  return `${id}:${wide ? 'wide' : 'narrow'}`;
}

function read(store: HeightStore | null): Record<string, number> {
  if (!store) return {};
  try {
    const parsed: unknown = JSON.parse(store.getItem(KEY) ?? '{}');
    if (!parsed || typeof parsed !== 'object') return {};
    return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter(([, v]) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v < 5000)) as Record<string, number>;
  } catch {
    return {};
  }
}

/** True once this device has seen the block (even as empty), so what to hold is known rather than guessed. */
export function heightKnown(key: string, store: HeightStore | null = safeStore()): boolean {
  return read(store)[key] !== undefined;
}

/** What to hold, in px: what it was last time (0 means it was empty, so hold nothing), else the typical height. */
export function reservedHeight(key: string, fallback: number, store: HeightStore | null = safeStore()): number {
  const known = read(store)[key];
  return known === undefined ? fallback : known;
}

/** Remember how tall the block was (0 when it turned out empty or failed, so next time it holds nothing). */
export function rememberHeight(key: string, px: number, store: HeightStore | null = safeStore()): void {
  if (!store) return;
  const all = read(store);
  const next = Math.round(px);
  if (all[key] === next) return;
  try {
    store.setItem(KEY, JSON.stringify({ ...all, [key]: next }));
  } catch {
    /* storage full or blocked: the block just holds the typical height next time */
  }
}

/** What to hold on the very first visit, before anything is remembered. */
export const TYPICAL_HEIGHT: Record<'needs' | 'due' | 'recent' | 'out' | 'checklist' | 'favs' | 'places', number> = {
  // Needs you, Who is out and Getting started are usually absent, so the first visit holds nothing for them rather than a gap.
  needs: 0,
  due: 330,
  recent: 240,
  out: 0,
  checklist: 0,
  favs: 0,
  places: 0,
};
