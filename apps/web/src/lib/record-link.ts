const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What `GET /records/{recordId}/locate` answers. */
export interface LocatedRecord {
  workspace_id: string;
  database_id: string;
  record_id: string;
}

/**
 * Ticket #1394 — comment emails, record-changed emails and Slack messages link to `<web>/r/<recordId>`, which names no workspace and no
 * database. The `/r/[rec]` page asks the API where the record lives and sends the person to its real page with this.
 *
 * `?comment=` (the comment the link was about) and any `#hash` ride along, so the deep link keeps pointing where it pointed. Anything
 * the API returned that is not a uuid yields null rather than a path built from it.
 */
export function locatedRecordHref(located: LocatedRecord, search = '', hash = ''): string | null {
  if (![located.workspace_id, located.database_id, located.record_id].every((id) => UUID_RE.test(id))) return null;
  const query = search && search !== '?' ? (search.startsWith('?') ? search : `?${search}`) : '';
  const frag = hash && hash !== '#' ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  return `/w/${located.workspace_id}/d/${located.database_id}/r/${located.record_id}${query}${frag}`;
}

/** Is this segment a record id the lookup can take? A malformed one never costs a request: it is shown the same message as a refused one. */
export function isRecordIdSegment(seg: string): boolean {
  return UUID_RE.test(seg);
}
