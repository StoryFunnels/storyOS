import type { BlocknoteCommentBody, CommentBody, CommentSegment } from './comments.service';

/**
 * Ticket #1481 — a comment that SAYS "@John Benito" without being a mention.
 *
 * A mention is a node that carries a member's id; the words "@John Benito" are just words. A comment written through the API or the MCP
 * has no picker to turn them into one, so they were stored as plain text: nobody was notified and nothing reached the person's My work >
 * Waiting list (which is read from the comment's stored `mentions`). This module finds those words in the TEXT of a comment body (both
 * stored shapes) and, only when it is certain who is meant, turns them into the same mention a picker would have produced. Everything it is
 * not certain about is left exactly as written and reported back, so the writer is told instead of being silently ignored.
 *
 * The rules are deliberately narrow. A wrong mention pings a real person, while a missed one only costs a warning:
 *  - only a FULL display name converts (two or more words, matched whole, case-insensitively). "@John" does not: it is a first name, and
 *    which John is a guess;
 *  - two members with the same name never convert (ambiguous);
 *  - the caller, not this module, decides who can see the record: a person who cannot read it is not mentioned, and the warning for that
 *    is the same one a name nobody has gets, so it never confirms that somebody is, or is not, in the workspace;
 *  - an email address (`a@b.com`), a code span, a fenced block and a quoted line are never read as a mention;
 *  - an existing mention node, a link, a code-styled run and a quote/code block are untouched.
 *
 * Pure and synchronous: loading members and checking access is the service's job, so this is testable with plain objects.
 */

export interface MentionCandidate {
  userId: string;
  name: string;
}

/** What a typed name became: a conversion, or a reason it was left alone. `not_matched` covers "no such person" AND "cannot see this record". */
export type TypedMentionWarningReason = 'ambiguous' | 'not_matched';

export interface TypedMentionWarning {
  /** The text as written, e.g. "@John Benito". */
  text: string;
  reason: TypedMentionWarningReason;
  message: string;
}

export interface TypedMentionOutcome {
  body: CommentBody;
  /** Mentions this pass created from typed names (in order of appearance, one per person). */
  converted: Array<{ user_id: string; name: string }>;
  warnings: TypedMentionWarning[];
}

export interface NameIndex {
  /** null when no member has a multi-word name: nothing can convert. */
  regex: RegExp | null;
  byName: Map<string, MentionCandidate[]>;
}

const MAX_NAMES = 5000;
const MAX_WARNINGS = 10;

const normalize = (value: string): string => value.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The index of names that may convert: multi-word only, longest first so "John Benito Smith" wins over "John Benito". */
export function buildNameIndex(candidates: readonly MentionCandidate[]): NameIndex {
  const byName = new Map<string, MentionCandidate[]>();
  for (const candidate of candidates.slice(0, MAX_NAMES)) {
    const key = normalize(candidate.name ?? '');
    if (key.split(' ').filter(Boolean).length < 2) continue;
    const list = byName.get(key) ?? [];
    if (!list.some((c) => c.userId === candidate.userId)) list.push(candidate);
    byName.set(key, list);
  }
  if (byName.size === 0) return { regex: null, byName };
  const alternatives = [...byName.keys()]
    .sort((a, b) => b.length - a.length)
    .map((key) => key.split(' ').map(escapeRegex).join('[ \\t\\u00a0]+'));
  // Not preceded by a letter/digit/`_.%+-` (an email, "foo@bar"); not followed by a letter/digit (a longer word).
  const regex = new RegExp(`(?<![\\p{L}\\p{N}_.%+\\-])@(${alternatives.join('|')})(?![\\p{L}\\p{N}_])`, 'giu');
  return { regex, byName };
}

/** What a person means by "@First Last" and did not get: capital-initial words right after an `@` that is not part of an email. */
const LOOKALIKE = /(?<![\p{L}\p{N}_.%+@-])@(\p{Lu}[\p{L}'’-]*(?:[ \t\u00a0]+\p{Lu}[\p{L}'’-]*)?)/gu;

/** [start, end) ranges where an `@` is not a mention: fenced blocks, `code spans`, and lines quoted with `>`. */
function protectedRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (const m of text.matchAll(/```[\s\S]*?```|`[^`\n]*`|^[ \t]*>.*$/gm)) ranges.push([m.index!, m.index! + m[0].length]);
  return ranges;
}
const inside = (ranges: Array<[number, number]>, at: number): boolean => ranges.some(([s, e]) => at >= s && at < e);

type Piece = { kind: 'text'; text: string } | { kind: 'hit'; typed: string; candidates: MentionCandidate[] };

interface Scanned {
  pieces: Piece[];
  /** "@First Last"-shaped text that is not a hit (one a hit already covers is dropped). */
  lookalikes: string[];
}

function scanText(text: string, index: NameIndex): Scanned {
  if (!text.includes('@')) return { pieces: [{ kind: 'text', text }], lookalikes: [] };
  const zones = protectedRanges(text);
  const pieces: Piece[] = [];
  const spans: Array<[number, number]> = [];
  let cursor = 0;
  if (index.regex) {
    for (const m of text.matchAll(index.regex)) {
      const start = m.index!;
      if (inside(zones, start)) continue;
      const candidates = index.byName.get(normalize(m[1]!)) ?? [];
      if (candidates.length === 0) continue;
      if (start > cursor) pieces.push({ kind: 'text', text: text.slice(cursor, start) });
      pieces.push({ kind: 'hit', typed: m[0], candidates });
      spans.push([start, start + m[0].length]);
      cursor = start + m[0].length;
    }
  }
  if (cursor < text.length) pieces.push({ kind: 'text', text: text.slice(cursor) });
  const lookalikes: string[] = [];
  for (const m of text.matchAll(LOOKALIKE)) {
    const start = m.index!;
    if (inside(zones, start) || inside(spans, start)) continue;
    lookalikes.push(m[0]);
  }
  return { pieces, lookalikes };
}

interface Walk {
  /** Decides one hit: the person it becomes, or null to leave the words alone. */
  decide: (typed: string, candidates: MentionCandidate[]) => MentionCandidate | null;
  converted: Map<string, string>;
  warnings: TypedMentionWarning[];
  seenWarning: Set<string>;
}

const HOW_TO =
  'To mention someone, pick them with @ in the app, send a mention segment {"type":"mention","user_id":"<id>"} over the API, or over MCP write [@Full Name](user:<id>) with the id from list_members.';

function warn(walk: Walk, text: string, reason: TypedMentionWarningReason): void {
  const key = normalize(text);
  if (walk.seenWarning.has(key) || walk.warnings.length >= MAX_WARNINGS) return;
  walk.seenWarning.add(key);
  walk.warnings.push({
    text,
    reason,
    message:
      reason === 'ambiguous'
        ? `${text} was left as plain text, so nobody was mentioned: more than one member has that name. ${HOW_TO}`
        : `${text} was left as plain text, so nobody was mentioned: it is not the full name of exactly one person who can see this record. ${HOW_TO}`,
  });
}

/** One text string → the same string, or a run of pieces with mention markers. Reports what it did to `walk`. */
function rewriteText(text: string, index: NameIndex, walk: Walk): Array<{ text: string } | { mention: MentionCandidate }> {
  const { pieces, lookalikes } = scanText(text, index);
  const out: Array<{ text: string } | { mention: MentionCandidate }> = [];
  for (const piece of pieces) {
    if (piece.kind === 'text') {
      if (piece.text !== '') out.push({ text: piece.text });
      continue;
    }
    const person = piece.candidates.length === 1 ? walk.decide(piece.typed, piece.candidates) : null;
    if (person) {
      walk.converted.set(person.userId, person.name);
      out.push({ mention: person });
    } else {
      warn(walk, piece.typed, piece.candidates.length > 1 ? 'ambiguous' : 'not_matched');
      out.push({ text: piece.typed });
    }
  }
  for (const typed of lookalikes) warn(walk, typed, 'not_matched');
  return out;
}

const SKIPPED_BLOCKS = new Set(['codeBlock', 'quote']);

function rewriteBlocks(blocks: unknown, index: NameIndex, walk: Walk): unknown {
  if (!Array.isArray(blocks)) return blocks;
  return blocks.map((block) => {
    if (!block || typeof block !== 'object') return block;
    const b = block as { type?: unknown; content?: unknown; children?: unknown } & Record<string, unknown>;
    if (typeof b.type === 'string' && SKIPPED_BLOCKS.has(b.type)) return block;
    const next: Record<string, unknown> = { ...b };
    if (Array.isArray(b.content)) {
      const content: unknown[] = [];
      for (const node of b.content) {
        const n = node as { type?: unknown; text?: unknown; styles?: { code?: unknown } } | null;
        // Only a plain text run is read: a mention, a link and a code-styled run are left exactly as they are.
        if (!n || n.type !== 'text' || typeof n.text !== 'string' || n.styles?.code) {
          content.push(node);
          continue;
        }
        for (const part of rewriteText(n.text, index, walk)) {
          if ('text' in part) content.push({ ...(n as object), text: part.text });
          else content.push({ type: 'mention', props: { kind: 'user', id: part.mention.userId, label: part.mention.name } });
        }
      }
      next.content = content;
    }
    if (Array.isArray(b.children)) next.children = rewriteBlocks(b.children, index, walk);
    return next;
  });
}

function walkBody(body: CommentBody, index: NameIndex, walk: Walk): CommentBody {
  if (Array.isArray(body)) {
    const out: CommentSegment[] = [];
    for (const segment of body) {
      if (segment.type !== 'text') {
        out.push(segment);
        continue;
      }
      for (const part of rewriteText(segment.text, index, walk)) {
        out.push('text' in part ? { type: 'text', text: part.text } : { type: 'mention', user_id: part.mention.userId });
      }
    }
    return out;
  }
  if ((body as BlocknoteCommentBody)?.format === 'blocknote') {
    return { ...(body as BlocknoteCommentBody), doc: rewriteBlocks((body as BlocknoteCommentBody).doc, index, walk) as unknown[] };
  }
  return body;
}

/**
 * Pass one: whose names does this body spell out in full, exactly once each? The service checks that THESE people can read the record
 * before pass two converts anything. (Ambiguous names are not returned: they can never convert.)
 */
export function namedCandidateIds(body: CommentBody, index: NameIndex): string[] {
  const found = new Set<string>();
  const walk: Walk = {
    decide: (_typed, candidates) => {
      found.add(candidates[0]!.userId);
      return null;
    },
    converted: new Map(),
    warnings: [],
    seenWarning: new Set(),
  };
  walkBody(body, index, walk);
  return [...found];
}

/** Pass two: convert the hits whose person `canMention` allows; report the rest. */
export function applyTypedMentions(body: CommentBody, index: NameIndex, canMention: ReadonlySet<string>): TypedMentionOutcome {
  const walk: Walk = {
    decide: (_typed, candidates) => (canMention.has(candidates[0]!.userId) ? candidates[0]! : null),
    converted: new Map(),
    warnings: [],
    seenWarning: new Set(),
  };
  const next = walkBody(body, index, walk);
  return {
    body: walk.converted.size === 0 ? body : next,
    converted: [...walk.converted].map(([user_id, name]) => ({ user_id, name })),
    warnings: walk.warnings,
  };
}
