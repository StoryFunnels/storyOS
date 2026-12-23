import { AGENT_AVATAR_KEYS, AGENT_PERSONALITY_LIMITS } from '@storyos/schemas';
import type { AgentAvatar, AgentPersonality, AgentPersonalityResponse, AgentTraitKey } from '@storyos/schemas';

/**
 * Ticket #1519 - what the web does with an agent's personality and avatar (the API is ticket #1515).
 *
 * THREE dials are stored, not the design's four: the ticket says three, so the fourth (Plain to Playful) is not drawn and nothing
 * pretends it is saved. A dial that was never moved is ABSENT, never 50: the API does not say it to the model, so the screen
 * says "Not set" rather than drawing a knob in the middle that would read as a choice nobody made.
 */
export type AgentAvatarValue = AgentAvatar;
export type PersonalityRead = AgentPersonalityResponse;

export const DIALS: ReadonlyArray<{ key: AgentTraitKey; low: string; high: string; label: string }> = [
  { key: 'formality', low: 'Warm', high: 'Formal', label: 'Tone' },
  { key: 'detail', low: 'Brief', high: 'Thorough', label: 'Detail' },
  { key: 'initiative', low: 'Asks first', high: 'Decides', label: 'Initiative' },
];

/** The five stops a dial snaps to, as the design draws them. The API takes any 0 to 100, so a value set elsewhere is shown as it is and only snapped when touched. */
export const DIAL_STOPS = [0, 25, 50, 75, 100] as const;

/** Where a value sits in words, for the one line under a closed dial and the screen reader. */
export function dialWord(dial: (typeof DIALS)[number], value: number | undefined): string {
  if (value === undefined) return 'Not set';
  if (value <= 12) return dial.low;
  if (value >= 88) return dial.high;
  if (value >= 38 && value <= 62) return `Between ${dial.low.toLowerCase()} and ${dial.high.toLowerCase()}`;
  return value < 50 ? `Leans ${dial.low.toLowerCase()}` : `Leans ${dial.high.toLowerCase()}`;
}

export type PersonalityDraft = {
  traits: Partial<Record<AgentTraitKey, number>>;
  voice: string;
  always: string[];
  never: string[];
};

export function draftFrom(p: AgentPersonality | undefined): PersonalityDraft {
  return { traits: { ...(p?.traits ?? {}) }, voice: p?.voice ?? '', always: [...(p?.always ?? [])], never: [...(p?.never ?? [])] };
}

/** Blank lines are dropped and the rest trimmed (the API refuses an empty line), so what is saved is what is shown back. */
export function cleanLines(lines: readonly string[]): string[] {
  return lines.map((l) => l.replace(/[\r\n]+/g, ' ').trim()).filter((l) => l !== '');
}

/** The body of a PATCH from a draft: each part is replaced whole, which is exactly what the editor shows. Examples are not touched here. */
export function patchFrom(d: PersonalityDraft) {
  const traits: Partial<Record<AgentTraitKey, number>> = {};
  for (const dial of DIALS) {
    const v = d.traits[dial.key];
    if (v !== undefined) traits[dial.key] = v;
  }
  return { traits, voice: d.voice.trim(), always: cleanLines(d.always), never: cleanLines(d.never) };
}

/** The first thing wrong with a draft, in words, or null. Mirrors the API's limits so the form says it before the server has to. */
export function draftProblem(d: PersonalityDraft): string | null {
  const L = AGENT_PERSONALITY_LIMITS;
  if (d.voice.trim().length > L.voiceChars) return `How it works can be at most ${L.voiceChars} characters; this is ${d.voice.trim().length}.`;
  for (const [name, list] of [['Always', d.always], ['Never', d.never]] as const) {
    const lines = cleanLines(list);
    if (lines.length > L.linesPerList) return `${name} can hold at most ${L.linesPerList} lines.`;
    if (lines.some((l) => l.length > L.lineChars)) return `A line under ${name} can be at most ${L.lineChars} characters.`;
  }
  return null;
}

export function sameDraft(a: PersonalityDraft, b: PersonalityDraft): boolean {
  return JSON.stringify(patchFrom(a)) === JSON.stringify(patchFrom(b));
}

/** Nothing to show: no dial, no voice, no line. The page then offers to set one up instead of drawing empty rows. */
export function isBlank(d: PersonalityDraft): boolean {
  const p = patchFrom(d);
  return Object.keys(p.traits).length === 0 && p.voice === '' && p.always.length === 0 && p.never.length === 0;
}

export const BUILTIN_AVATARS: readonly string[] = AGENT_AVATAR_KEYS;
