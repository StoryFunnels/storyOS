'use client';

import { TEAMS_API_IS_STUB } from '@/lib/teams-api';

/** Ticket #1427 — shown while the Teams screens answer from the in-memory stub (the API of ticket #1425 has not landed). Disappears with the flag; never merge with it showing. */
export function StubBanner() {
  if (!TEAMS_API_IS_STUB) return null;
  return (
    <p role="status" data-testid="teams-stub-banner" className="rounded-[var(--radius-card)] border border-warning/40 bg-warning/10 px-3 py-2 text-label text-warning-text">
      Preview with sample data: changes on this screen are not saved to your workspace yet.
    </p>
  );
}
