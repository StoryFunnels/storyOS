/**
 * Ticket #1481 — the body of add_comment / update_comment.
 *
 * Until now both tools sent the whole string as ONE text segment, so the mention syntax the docs describe for agents
 * (`[@Name](user:<id>)`, the same link shape rich_text fields use) was stored as literal characters and nobody was mentioned. This
 * turns each such link into the API's `mention` segment; every other character stays text, in order. A bare "@Full Name" is NOT handled
 * here: the API resolves those (and reports what it could not), so every client gets the same behaviour, not just this one.
 *
 * Only a link whose id looks like an id is read, and never inside a `code span` or fenced block: a comment that QUOTES the syntax
 * (`[@Name](user:<id>)`) must stay a comment, not fail with "not a mentionable member".
 */
export type CommentSegmentInput = { type: 'text'; text: string } | { type: 'mention'; user_id: string };

const MENTION_LINK = /\[@([^\]\n]{1,200})\]\(user:([A-Za-z0-9_-]{8,64})\)/g;
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;

export function commentSegments(body: string): CommentSegmentInput[] {
  const code: Array<[number, number]> = [...body.matchAll(CODE)].map((m) => [m.index!, m.index! + m[0].length]);
  const out: CommentSegmentInput[] = [];
  let cursor = 0;
  for (const m of body.matchAll(MENTION_LINK)) {
    const start = m.index!;
    if (code.some(([s, e]) => start >= s && start < e)) continue;
    if (start > cursor) out.push({ type: 'text', text: body.slice(cursor, start) });
    out.push({ type: 'mention', user_id: m[2]! });
    cursor = start + m[0].length;
  }
  if (cursor < body.length || out.length === 0) out.push({ type: 'text', text: body.slice(cursor) });
  return out;
}

/** What a comment write answers with about mentions: only what the API returned, and only when it returned something. */
export function mentionAnswer(res: { mentions?: unknown; mention_warnings?: unknown } | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (Array.isArray(res?.mentions) && res.mentions.length > 0) out.mentions = res.mentions;
  if (Array.isArray(res?.mention_warnings) && res.mention_warnings.length > 0) out.warnings = res.mention_warnings;
  return out;
}
