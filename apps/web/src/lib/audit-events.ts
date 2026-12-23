/**
 * #1059 — the audit log's structural events: a space, database or view deleted, restored, restricted or unrestricted
 * (`<kind>.<action>`, the object in `payload.object`, API PR #1250). Rendered as a sentence an admin can read ("deleted the
 * database Leads") and filterable by what happened.
 *
 * `purged` is in the API's vocabulary but nothing emits it today (every delete is a soft delete). This page therefore claims
 * no permanent removal: it says exactly what the event says, and renders a `purged` event as "purged" if one ever arrives.
 */
const KINDS = ['space', 'database', 'view'] as const;
const ACTIONS = ['deleted', 'restored', 'purged', 'restricted', 'unrestricted'] as const;
type Kind = (typeof KINDS)[number];
type Action = (typeof ACTIONS)[number];

const types = (actions: readonly Action[]) => KINDS.flatMap((k) => actions.map((a) => `${k}.${a}`)).join(',');

/** The Type filter: value is the API's `type` comma list (empty = no filter). */
export const AUDIT_TYPE_FILTERS: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: 'All activity' },
  { value: types(ACTIONS), label: 'Spaces, databases and views: everything' },
  { value: types(['deleted']), label: 'Deleted' },
  { value: types(['restored']), label: 'Restored' },
  { value: types(['restricted', 'unrestricted']), label: 'Restricted or opened to everyone' },
];

export interface StructuralEvent {
  kind: Kind;
  action: Action;
  name: string;
  /** The sentence after the actor: `<verb> the <noun> <name><suffix>`, the name drawn bold by the caller. */
  verb: string;
  noun: string;
  /** Only "opened … to everyone" reads on after the name. */
  suffix: string;
  /** A fact the event carries about what else changed, or where the object lived. */
  detail: string | null;
}

const asRecord = (v: unknown): Record<string, unknown> => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

const VERBS: Record<Action, string> = {
  deleted: 'deleted',
  restored: 'restored',
  purged: 'purged',
  restricted: 'restricted',
  unrestricted: 'opened',
};

/** The structural event behind an audit entry, or null for anything else (a record event, a field change, an unknown type). */
export function describeStructuralEvent(type: string | undefined, payload: unknown): StructuralEvent | null {
  const [kind, action] = (type ?? '').split('.') as [Kind, Action];
  if (!KINDS.includes(kind) || !ACTIONS.includes(action)) return null;
  const p = asRecord(payload);
  const object = asRecord(p.object);
  const name = typeof object.name === 'string' && object.name.trim() ? object.name : '(unnamed)';

  let detail: string | null = null;
  if (kind === 'space' && action === 'deleted' && Array.isArray(p.databases_deleted) && p.databases_deleted.length > 0) {
    const names = p.databases_deleted.map((d) => asRecord(d).name).filter((n): n is string => typeof n === 'string');
    detail = `Took ${plural(p.databases_deleted.length, 'database', 'databases')} with it${names.length ? `: ${names.join(', ')}` : ''}`;
  } else if (kind === 'space' && action === 'restored' && typeof p.databases_restored === 'number' && p.databases_restored > 0) {
    detail = `${plural(p.databases_restored, 'database', 'databases')} came back with it`;
  } else if (kind === 'database' && action === 'deleted' && typeof p.severed_relations === 'number' && p.severed_relations > 0) {
    detail = `${plural(p.severed_relations, 'relation', 'relations')} to it ${p.severed_relations === 1 ? 'was' : 'were'} severed`;
  } else if (kind === 'view') {
    if (typeof p.database_name === 'string') detail = `in the database ${p.database_name}`;
    else if (typeof p.space_name === 'string') detail = `in the space ${p.space_name}`;
  }
  return { kind, action, name, verb: VERBS[action], noun: kind, suffix: action === 'unrestricted' ? ' to everyone' : '', detail };
}

/**
 * Ticket #1287 — what an audit row SAYS. One mapping from the API's event code to a person's sentence, so no row shows `record.updated`.
 *
 * A sentence is `lead`, then the bold `name` when the event honestly carries one, then `tail`, then a muted `detail`. The name is only
 * ever a name the event ITSELF carries (a title in its payload, an object's snapshot name): never a guess, never an id. The record
 * itself (number, title, database) arrives as `record` on the row and is placed by `components/settings/audit-row.tsx`; this sentence stays
 * the KIND of event ("Record updated"), never a placeholder noun standing where a name will go.
 *
 * An event code this table has no case for is not hidden and not guessed at: "Something changed", with the code as muted detail.
 * `audit-events.unit.test.ts` derives every code the API can emit from its source and fails on one with no case here.
 */
export interface AuditSentence {
  lead: string;
  /** Drawn bold, in curly quotes, by the caller. */
  name: string | null;
  tail: string;
  /** Muted, after a middle dot. */
  detail: string | null;
  /** False only for a code with no case: the caller may style it as unexplained. */
  known: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
/** "+2 days in 2027 · overtime": the days (signed), the year, and the admin's note when there is one. */
function extraDaysDetail(p: Record<string, unknown>): string | null {
  const days = typeof p.days === 'number' ? p.days : null;
  if (days === null) return null;
  const head = `${days > 0 ? '+' : ''}${days} ${Math.abs(days) === 1 ? 'day' : 'days'}${typeof p.year === 'number' ? ` in ${p.year}` : ''}`;
  return str(p.note) ? `${head} · ${str(p.note)}` : head;
}

const sentence = (lead: string, extra: Partial<Omit<AuditSentence, 'lead' | 'known'>> = {}): AuditSentence => ({
  lead,
  name: extra.name ?? null,
  tail: extra.tail ?? '',
  detail: extra.detail ?? null,
  known: true,
});

type PhraseFn = (payload: Record<string, unknown>) => AuditSentence;

/**
 * Ticket #1483 - one entry per sitting: the autosaves of one person editing one description are ONE row whose payload carries
 * `started_at`, `ended_at` and `edit_count`. Names the span; a lone save, or a row written before this change (empty payload), has
 * none and reads as before.
 *
 * Ticket #1524: the audit log has no reader zone to speak of and says UTC ("12 saves, 15:35 to 15:47 UTC"); the record's Activity panel
 * passes `local` so the same span reads in the viewer's own zone and clock preference ("12 saves, 16:35 to 16:47"), with no zone word
 * because it is the reader's own time. A sitting that crosses midnight (in the reader's zone) names the end's day.
 */
export type SpanClock = { date: (iso: string) => string; time: (iso: string) => string; dateTime: (iso: string) => string };

export function editingSpan(p: Record<string, unknown>, local?: SpanClock): string | null {
  const count = typeof p.edit_count === 'number' ? p.edit_count : 1;
  const from = str(p.started_at);
  const to = str(p.ended_at);
  if (count < 2 || !from || !to) return null;
  if (local) {
    const start = local.time(from);
    const stop = local.time(to);
    // An unreadable stamp is no span, never "12 saves,  to ".
    if (!start || !stop) return null;
    return `${count} saves, ${start} to ${local.date(from) === local.date(to) ? stop : local.dateTime(to)}`;
  }
  const day = (iso: string) => iso.slice(0, 10);
  const clock = (iso: string) => iso.slice(11, 16);
  const end = day(from) === day(to) ? clock(to) : `${day(to)} ${clock(to)}`;
  return `${count} saves, ${clock(from)} to ${end} UTC`;
}

const other = (p: Record<string, unknown>) => str(asRecord(p.other).title);
const runName = (p: Record<string, unknown>) => (typeof asRecord(p.run).number === 'number' ? `run ${asRecord(p.run).number}` : null);

/** Every event type that is not a space/database/view structural event (those go through `describeStructuralEvent`). */
const PHRASES: Record<string, PhraseFn> = {
  'record.created': (p) => (str(p.title) ? sentence('Created', { name: str(p.title) }) : sentence('Record created')),
  'record.updated': () => sentence('Record updated'),
  'record.deleted': () => sentence('Record moved to Trash'),
  'record.restored': () => sentence('Record restored from Trash'),
  'relation.linked': (p) => (other(p) ? sentence('Linked to', { name: other(p) }) : sentence('Records linked')),
  'relation.unlinked': (p) => (other(p) ? sentence('Unlinked from', { name: other(p) }) : sentence('Records unlinked')),
  'comment.created': () => sentence('Comment added'),
  'reference.created': () => sentence('Mention added'),
  'document.edited': (p) => (p.restored_from_version_id ? sentence('Earlier description version restored') : sentence('Description edited', { detail: editingSpan(p) })),
  'attachment.added': (p) => sentence('Added an attachment', { name: str(p.filename) }),
  'button.pressed': (p) => (str(p.button) ? sentence('Pressed the button', { name: str(p.button) }) : sentence('Pressed a button')),
  'portal_recipient.created': (p) => sentence('Created a portal link for', { name: str(asRecord(p.object).name) }),
  'portal_recipient.rotated': (p) => sentence('Replaced the portal link for', { name: str(asRecord(p.object).name) }),
  'portal_recipient.revoked': (p) => sentence('Revoked the portal link for', { name: str(asRecord(p.object).name) }),
  // Ticket #1439 - sign requests. The payload names the request (object.title) and, for signer steps, the signer; never a link, a code, an IP or a device.
  'sign_request.created': (p) => sentence('Asked for signatures on', { name: str(asRecord(p.object).name) }),
  'sign_request.sent': (p) => sentence('Sent for signature', { name: str(asRecord(p.object).name) }),
  'sign_request.opened': (p) => sentence('A signer opened the request for signature', { name: str(asRecord(p.object).name) }),
  'sign_request.verified': (p) => sentence('A signer confirmed their emailed code on', { name: str(asRecord(p.object).name) }),
  'sign_request.signed': (p) => sentence('A signer signed', { name: str(asRecord(p.object).name) }),
  'sign_request.declined': (p) => sentence('A signer declined to sign', { name: str(asRecord(p.object).name) }),
  // Ticket #1439: the record update after completion is written as the sender, so this entry is where a reader learns who signed and when.
  'sign_request.completed': (p) => {
    const names = Array.isArray(p.signers) ? p.signers.map((x) => str(asRecord(x).name)).filter((n): n is string => !!n) : [];
    const at = str(p.completed_at);
    const when = at ? `${at.slice(0, 16).replace('T', ' ')} UTC` : null;
    const detail = [names.length ? `signed by ${names.join(', ')}` : null, when ? `completed ${when}` : null].filter(Boolean).join(' · ');
    return sentence('Everyone signed', { name: str(asRecord(p.object).name), detail: detail || null });
  },
  'sign_request.sealed': (p) => sentence('Sealed the signed copy of', { name: str(asRecord(p.object).name) }),
  'sign_request.seal_failed': (p) => sentence('Could not build the signed copy of', { name: str(asRecord(p.object).name) }),
  'sign_request.reminded': (p) => sentence('Reminded the signers of', { name: str(asRecord(p.object).name) }),
  'sign_request.link_reissued': (p) => sentence('Issued a new signing link for', { name: str(asRecord(p.object).name) }),
  'sign_request.locked': (p) => sentence('A signing link was locked after five wrong codes on', { name: str(asRecord(p.object).name) }),
  'sign_request.revoked': (p) => sentence('Withdrew the signature request', { name: str(asRecord(p.object).name) }),
  'sign_request.voided': (p) => sentence('Voided the signature request (its terms changed)', { name: str(asRecord(p.object).name) }),
  'sign_request.expired': (p) => sentence('The signature request expired', { name: str(asRecord(p.object).name) }),
  'sign_request.erased': (p) => sentence("Erased a signer's personal data from", { name: str(asRecord(p.object).name) }),
  // Ticket #1370 - the cutover switch: which way, and for which Linear team (the object's id is the team key).
  'linear_ownership.changed': (p) =>
    sentence(p.to === 'storyos' ? 'Handed ownership to StoryOS for the Linear team' : 'Gave ownership back to Linear for the Linear team', { name: str(asRecord(p.object).id) }),
  // Ticket #1424 - a cutover whose final read did not complete: the owner did NOT change.
  'linear_ownership.failed': (p) => sentence('The switch to StoryOS did not complete (still owned by Linear) for the Linear team', { name: str(asRecord(p.object).id) }),
  // Ticket #1390 - status write-back to Linear, per team (the object's id is the team key).
  'linear_status_write_back.changed': (p) =>
    sentence(p.enabled === true ? 'Turned on writing status changes to Linear for the team' : 'Turned off writing status changes to Linear for the team', { name: str(asRecord(p.object).id) }),
  // Ticket #1478 - images copied out of Linear's own storage into StoryOS (counts only in the payload).
  'linear_images.copied': (p) => {
    const n = (v: unknown) => (typeof v === 'number' ? v : 0);
    return sentence('Copied the images held at Linear into StoryOS', { name: null, detail: `${n(p.images_copied)} copied, ${n(p.images_failed)} could not be copied` });
  },
  'publishing.enabled': (p) => sentence('Turned on publishing:', { name: str(asRecord(p.object).name) }),
  'publishing.disabled': (p) => sentence('Paused publishing:', { name: str(asRecord(p.object).name) }),
  // Ticket #1425 - teams and exceptions. A grant names WHAT was shared (target) and the team; an exception names the person's id only in the payload, never printed.
  'team.created': (p) => sentence('Created the team', { name: str(asRecord(p.object).name) }),
  'team.changed': (p) => sentence('Changed the team', { name: str(asRecord(p.object).name) }),
  'team.deleted': (p) => sentence('Deleted the team', { name: str(asRecord(p.object).name) }),
  'team.grant_set': (p) => sentence('Shared with the team', { name: str(asRecord(p.object).name), detail: str(asRecord(p.target).name) ? `${str(asRecord(p.target).name)} at ${str(p.role) ?? 'a level'}` : null }),
  'team.grant_removed': (p) => sentence('Stopped sharing with the team', { name: str(asRecord(p.object).name), detail: str(asRecord(p.target).name) }),
  'access.exception_set': (p) => sentence('Set a personal exception on', { name: str(asRecord(p.object).name), detail: str(p.role) }),
  'access.exception_removed': (p) => sentence('Removed a personal exception on', { name: str(asRecord(p.object).name) }),
  // Ticket #1432 - an admin set (or reset) a person's Time off terms, or named a leave type. The object is the person or the leave type.
  'time_off.terms_changed': (p) => sentence('Changed the Time off terms of', { name: str(asRecord(p.object).name), detail: Object.keys(asRecord(p.changes)).join(', ') || null }),
  'time_off.terms_reset': (p) => sentence('Put the Time off terms back to the defaults for', { name: str(asRecord(p.object).name) }),
  'time_off.leave_type_created': (p) => sentence('Added the Time off leave type', { name: str(asRecord(p.object).name) }),
  'time_off.leave_type_renamed': (p) => sentence('Renamed the Time off leave type', { name: str(asRecord(p.object).name), detail: str(p.from) ? `was ${str(p.from)}` : null }),
  'time_off.leave_type_deleted': (p) => sentence('Deleted the Time off leave type', { name: str(asRecord(p.object).name) }),
  'time_off.default_terms_changed': (p) => sentence('Changed the workspace default Time off terms', { detail: Object.keys(asRecord(p.changes)).join(', ') || null }),
  'time_off.default_terms_reset': () => sentence('Put the workspace default Time off terms back to the built-in ones'),
  'time_off.extra_days_added': (p) => sentence('Gave extra Time off days to', { name: str(asRecord(p.object).name), detail: extraDaysDetail(p) }),
  'time_off.request_approved': (p) => sentence('Approved the Time off request of', { name: str(asRecord(p.object).name), detail: str(asRecord(p).note) }),
  'time_off.request_declined': (p) => sentence('Declined the Time off request of', { name: str(asRecord(p.object).name), detail: str(asRecord(p).note) }),
  'time_off.approvals_switched': (p) => sentence(
      p.approvals === true ? 'Turned on Time off approvals' : p.approvals === false ? 'Turned off Time off approvals' : p.sick_exempt === false ? 'Made sick leave need approval' : 'Exempted sick leave from approval',
    ),
  'time_off.extra_days_removed': (p) => sentence('Removed extra Time off days from', { name: str(asRecord(p.object).name), detail: extraDaysDetail(p) }),
  'automation.taken_over': (p) => sentence('Took over the automation rule', { name: str(asRecord(p.object).name) }),
  // Ticket #1472 - a connection's key was replaced in place. The payload says how many errored sources went back to work; never the key.
  'connection.key_replaced': (p) =>
    sentence('Replaced the key on the connection', { name: str(asRecord(p.object).name), detail: typeof p.sources_reactivated === 'number' && p.sources_reactivated > 0 ? `${p.sources_reactivated} ${p.sources_reactivated === 1 ? 'source' : 'sources'} put back to work` : undefined }),
  'runner.paired': (p) => sentence('Paired the Runner', { name: str(asRecord(p.object).name) }),
  // Ticket #1498 - a person stopped an agent run. The payload names the run (number) and whether a Runner had started it; never the agent or the record.
  'agent_run.stopped': (p) => sentence(p.was === 'queued' ? 'Cancelled an agent run before it started' : 'Stopped an agent run', { name: runName(p) }),
  'runner.activated': (p) => sentence('Activated the Runner', { name: str(asRecord(p.object).name) }),
  'runner.assigned': (p) => sentence('Assigned an agent to the Runner', { name: str(asRecord(p.object).name) }),
  'runner.unassigned': (p) => sentence('Removed an agent from the Runner', { name: str(asRecord(p.object).name) }),
  'runner.revoked': (p) => sentence('Revoked the Runner', { name: str(asRecord(p.object).name) }),
  'outward.slack_mention_mirror': (p) => sentence('Mirrored a mention to Slack', { detail: str(p.summary) }),
  'outward.mention_email': (p) => sentence('Emailed a member about a mention', { detail: str(p.summary) }),
  'outward.watcher_email': (p) => sentence('Emailed a watcher about a change', { detail: str(p.summary) }),
  'outward.calendar_sync': (p) => sentence('Synced to the calendar', { detail: str(p.summary) }),
  'outward.linear_comment': (p) => sentence('Posted a comment to Linear', { detail: str(p.summary) }),
  'outward.ai_field': (p) => sentence('Recomputed an AI field', { detail: str(p.summary) }),
  'outward.linear_status': (p) => sentence('Set a status on a Linear issue', { detail: str(p.summary) }),
  'outward.slack_subscription': (p) => sentence('Posted an update to a Slack channel', { detail: str(p.summary) }),
};

/** The non-structural event codes this table has a sentence for (the test compares it with what the API can emit). */
export const AUDIT_PHRASE_TYPES: readonly string[] = Object.keys(PHRASES);

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function describeAuditEvent(type: string | undefined, payload: unknown): AuditSentence {
  const structural = describeStructuralEvent(type, payload);
  if (structural) {
    return sentence(capitalise(`${structural.verb} the ${structural.noun}`), { name: structural.name, tail: structural.suffix, detail: structural.detail });
  }
  const phrase = type ? PHRASES[type] : undefined;
  if (phrase) return phrase(asRecord(payload));
  return { lead: 'Something changed', name: null, tail: '', detail: type ?? null, known: false };
}

/** The kinds and actions the web knows as structural: the test pins them to the API's own lists. */
export const STRUCTURAL_VOCABULARY = { kinds: KINDS, actions: ACTIONS } as const;
