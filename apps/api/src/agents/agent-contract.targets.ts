/** One entry of a "Works in" list: a name or an id, comma or newline separated, blanks ignored, duplicates (any case) dropped. The one parser: agent-scope.ts and the contract both use it. */
export function parseTargetList(raw: unknown): string[] {
  if (typeof raw !== 'string') return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const v = part.trim();
    if (!v || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out;
}
