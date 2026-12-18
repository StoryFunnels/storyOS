// Ticket #1462 — the words and choices behind the daily "Out today" message (ticket #1435), kept out of the page so they are testable.
import type { IntegrationFacts } from '@/lib/provider-pages';

/** The server's own rule for "this morning": 08:00 in this zone (`WHOS_OUT_HOUR`), UTC until an admin picks one. */
export const WHOS_OUT_DEFAULT_ZONE = 'UTC';

/** Every zone the runtime knows, UTC first; the server checks the name again with the same database, so a name from here is always accepted. */
export function timeZoneOptions(): string[] {
  const all = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [WHOS_OUT_DEFAULT_ZONE, ...all.filter((z) => z !== WHOS_OUT_DEFAULT_ZONE)];
}

/** A stored zone the list does not carry (an older name) is still shown, so the select never reads as a different zone than the one saved. */
export const withCurrentZone = (zones: string[], current: string): string[] => (zones.includes(current) ? zones : [current, ...zones]);

/** Where the message goes: the Slack connection when there is one, otherwise each person's Inbox (the server also falls back to the Inbox when a post fails). */
export function whosOutDestination(slack: IntegrationFacts | undefined): { where: 'slack' | 'inbox'; text: string } {
  if (slack?.connected) return { where: 'slack', text: `${slack.detail ?? 'Slack'}. If a post fails it goes to the Inbox instead.` };
  return { where: 'inbox', text: "Slack isn't connected, so it goes to people's Inbox. Connect Slack to post it in a channel." };
}
