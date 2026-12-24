import type { AgentCandidate, CandidateAdds } from '@storyos/schemas';

/**
 * Ticket #1519, Pick: the agents a person can hire (`GET .../agents/candidates`, ticket #1526), as the design's cards. Everything the
 * page says about a candidate comes from that response; nothing here is a copy of it. The kinds of work in the design (Sales, Clients,
 * ...) are NOT in the response, so the filters below are the ones the response can answer.
 */
export type PickFilter = 'all' | 'templates' | 'packs';

export const PICK_FILTERS: ReadonlyArray<{ key: PickFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'templates', label: 'Templates' },
  { key: 'packs', label: 'From packs' },
];

export function filterCandidates(list: readonly AgentCandidate[], filter: PickFilter): AgentCandidate[] {
  if (filter === 'templates') return list.filter((c) => c.source === 'template');
  if (filter === 'packs') return list.filter((c) => c.source === 'pack');
  return [...list];
}

/** The small label in a card's header: the pack it comes with, or "Template". */
export function candidateTag(c: AgentCandidate): string {
  return c.source === 'pack' ? (c.pack?.name ?? 'Pack') : 'Template';
}

const ADD_WORDS: ReadonlyArray<[keyof CandidateAdds, string, string]> = [
  ['databases', 'database', 'databases'],
  ['views', 'view', 'views'],
  ['automations', 'automation', 'automations'],
  ['agents', 'agent', 'agents'],
  ['triggers', 'trigger', 'triggers'],
];

/** "3 databases, 2 views and 1 automation": what installing a pack adds, only the kinds that are not empty. Null when it adds nothing. */
export function addsSummary(adds: CandidateAdds): string | null {
  const parts = ADD_WORDS.flatMap(([k, one, many]) => (adds[k].length === 0 ? [] : [`${adds[k].length} ${adds[k].length === 1 ? one : many}`]));
  if (parts.length === 0) return null;
  return parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** The one line under a card that is not ready to hire as it stands. Null for a ready one: a ready card says nothing extra. */
export function readinessLine(c: AgentCandidate): string | null {
  if (c.status === 'ready') return null;
  if (c.status === 'needs_pack') {
    const adds = c.pack ? addsSummary(c.pack.adds) : null;
    return `Comes with the ${c.pack?.name ?? 'pack'} pack${adds ? `, which adds ${adds}` : ''}.`;
  }
  const unmet = c.needs.find((n) => !n.met);
  // The API's `say` already reads "needs a database with ...".
  return unmet ? `${unmet.say.charAt(0).toUpperCase()}${unmet.say.slice(1)}` : 'Needs something set up first.';
}

/** The databases to send: only those the person ticked, and only ones the response offered for a need. Never a guess. */
export function chosenDatabaseIds(c: AgentCandidate, ticked: ReadonlySet<string>): string[] {
  const offered = new Set(c.needs.flatMap((n) => n.databases.map((d) => d.id)));
  return [...ticked].filter((id) => offered.has(id));
}

/**
 * The drawn ones first (a raven and sample work: the cards that look finished), then the rest in the order the API gave. A stable
 * sort, so two candidates that are alike keep the API's order.
 */
export function pickOrder(list: readonly AgentCandidate[]): AgentCandidate[] {
  const drawn = (c: AgentCandidate) => (c.raven ? 0 : 1);
  return list.map((c, i) => ({ c, i })).sort((a, b) => drawn(a.c) - drawn(b.c) || a.i - b.i).map((x) => x.c);
}

/** The palette colours a card may wear (never gold, `--c1`, which only means an agent is acting or waiting). */
const CARD_COLOURS = ['c2', 'c3', 'c4', 'c5', 'c6', 'c7'] as const;

/** A drawn candidate wears its raven's colour (the caller passes it); anyone else gets a stable colour from the pack they come in. */
export function fallbackColour(seed: string): string {
  let h = 0;
  for (const ch of seed) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return CARD_COLOURS[h % CARD_COLOURS.length]!;
}

/**
 * What the candidate page says about a pack that is not installed. The API's own sentences are written for a caller ("Send
 * confirm_pack_install: true to go ahead") and its warning repeats the pack's list; the page already has the checkbox that says it once,
 * in the person's words. So the person never reads an API instruction, and never the same list twice. (Vera, PR #1847.)
 */
export function personLines(lines: readonly string[], opts: { packSection: boolean }): string[] {
  return lines.filter((l) => {
    if (/confirm_pack_install/.test(l)) return false;
    if (opts.packSection && /^Hiring .+ installs the .+ pack first\./.test(l)) return false;
    return true;
  });
}

/** The API's sentence for "no database chosen" (HIRE_NO_DATABASE); the page matches it by this opening, never by a copy of the whole line. */
export const NO_DATABASE_LINE = /^Choose at least one database/;

/**
 * "Where it works" when the candidate lists no databases to tick. The page used to say "It does not need a database chosen" while the
 * blocking list under it said "Choose at least one database": both on screen, one of them false. Only the true one is shown:
 *  - the candidate comes with a pack that is not ticked yet: the pack is what adds the database, so say that, and drop the API's
 *    "choose a database" line (there is nothing to choose);
 *  - the API still wants a database and there is no pack to give one: say that none fits, and keep the API's line;
 *  - otherwise it truly needs none.
 */
export function whereItWorksEmpty(input: { needsPack: boolean; blocking: readonly string[] }): { title: string; blocking: string[] } {
  const wantsDatabase = input.blocking.some((l) => NO_DATABASE_LINE.test(l));
  if (input.needsPack) return { title: 'The pack below adds the database it works in. Tick it to hire.', blocking: input.blocking.filter((l) => !NO_DATABASE_LINE.test(l)) };
  if (wantsDatabase) return { title: 'No database here fits yet.', blocking: [...input.blocking] };
  return { title: 'It does not need a database chosen.', blocking: [...input.blocking] };
}
