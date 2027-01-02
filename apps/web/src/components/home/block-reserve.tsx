'use client';

import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import { heightKnown, layoutKey, rememberHeight, reservedHeight, TYPICAL_HEIGHT } from '@/lib/home-reserve';

const WIDE = '(min-width: 1024px)';

/**
 * Holds a Home block's place while it loads (ticket #1551). `placeholder` is what to draw while loading (nothing when the block was
 * empty last time); `ref` goes on the loaded card so its height is remembered, and `settle(false)` records an empty or failed block as
 * "hold nothing next time".
 */
export function useBlockReserve(id: keyof typeof TYPICAL_HEIGHT, loading: boolean) {
  const [wide, setWide] = useState(false);
  useEffect(() => setWide(window.matchMedia(WIDE).matches), []);
  const key = layoutKey(id, wide);
  // Read once, on the first render, so it is available before paint; the layout the server could not know is corrected right after.
  const [held, setHeld] = useState<number | null>(null);
  const [known, setKnown] = useState(false);
  useLayoutEffect(() => {
    const k = layoutKey(id, window.matchMedia(WIDE).matches);
    setHeld(reservedHeight(k, TYPICAL_HEIGHT[id]));
    setKnown(heightKnown(k));
  }, [id]);
  const ref = useCallback(
    (el: HTMLElement | null) => {
      if (!el) return;
      const record = () => rememberHeight(key, el.getBoundingClientRect().height);
      record();
      if (typeof ResizeObserver === 'undefined') return;
      const ro = new ResizeObserver(record);
      ro.observe(el);
      return () => ro.disconnect();
    },
    [key],
  );
  const settle = useCallback((shown: boolean) => { if (!shown) rememberHeight(key, 0); }, [key]);
  const placeholder = loading && held !== null && held > 0 ? <div aria-hidden className="rounded-[var(--radius-card)] border border-border-default bg-card" style={{ minHeight: held }} data-testid={`home-reserve-${id}`} /> : null;
  /** `known` is false on the first visit from this device: nothing says how tall the block will be, so the caller may hold the page back instead of guessing. */
  return { placeholder, ref, settle, known };
}
