/**
 * Ticket #1557 - the scrubber every importer recording script runs BEFORE anything is written to disk. It is shared: ClickUp uses it today,
 * and the next source's script declares its own ALLOWLIST (a schema, below) and nothing else.
 *
 * WHY AN ALLOWLIST. A remove-list names the fields somebody remembered were private; the field nobody remembered goes straight to disk and
 * then into a public repository. Here a source declares, per kind of file it records, exactly the fields its importer READS. Everything
 * else is dropped at the door, so a field the vendor adds next month cannot leak. (See _recorder/README.md for how to derive the list.)
 *
 * WHAT IS REPLACED, INSIDE THE FIELDS THAT ARE KEPT
 *  - A declared person (S.person) is replaced by an INVENTED person from a pool, consistently: ONE registry keyed by the real id / email /
 *    name / username, so the same human is the same invented human in every file and inside comment text.
 *  - Every kept string then goes through scrubString: known real names, usernames and emails are replaced by the invented ones (that is what
 *    turns "@Real Name" in a comment into "@Invented Name"); any other email-shaped string becomes an invented email; token-shaped strings
 *    (vendor API tokens, bearer-like long strings, JWTs) become `redacted-<hash>`; the run's own token is removed wherever it appears; a URL
 *    carrying a query string or fragment (signed, expiring) becomes a stable invented URL on a fake host that keeps the file name.
 *  - The registry is built from EVERY person-shaped object the answers contain, kept or not (a creator, a watcher, a team member), so a
 *    name that appears only in a dropped field is still recognised in text. It lives in memory only and is never written anywhere.
 *  - assertClean re-reads the scrubbed text and refuses to write if an email, token, secret or known real name survived.
 *
 * WHAT IT CANNOT KNOW (the README says the same): a person nobody's answer lists as a person but who is named in text; a customer name or
 * address typed into a task title or a description; a name of two letters or fewer; a name glued into a longer word. Use invented data.
 */
import { createHash } from 'node:crypto';

const FIRST = ['Casey', 'Jordan', 'Taylor', 'Quinn', 'Rowan', 'Sasha', 'Devon', 'Harper', 'Emery', 'Lennox', 'Marlow', 'Remy', 'Sloan', 'Tatum', 'Wren', 'Arden', 'Blair', 'Cedar', 'Dallas', 'Ellis', 'Finley', 'Gray', 'Hollis', 'Indigo', 'Jules', 'Linden', 'Monroe', 'Nova', 'Oakley', 'Parker', 'Reese', 'Sage', 'Tegan', 'Umber', 'Vesper', 'Winter', 'Yarrow', 'Zephyr', 'Ashby', 'Briar'];
const LAST = ['Alder', 'Birchfield', 'Cypress', 'Dunmore', 'Elmwood', 'Fernley', 'Garrow', 'Hazelton', 'Ivywood', 'Juniper', 'Larkspur', 'Mossgrove', 'Northcott', 'Oakhurst', 'Pellam', 'Quillfeather', 'Rookwood', 'Sedgewick', 'Thistledown', 'Underhill', 'Valewood', 'Willowmere', 'Yewdale', 'Ashgrove', 'Bramblewick', 'Coppice', 'Dewfall', 'Emberly', 'Fallowfield', 'Glenmoor', 'Heathcote', 'Ironwood', 'Kingfisher', 'Lowmoor', 'Marshfield', 'Nettlebed', 'Orchardson', 'Plumtree', 'Ravenscar', 'Stonebrook'];
const COLORS = ['#e50000', '#ff7800', '#f9d900', '#6bc950', '#04a9f4', '#536cfe', '#9c27b0', '#e91e63'];
export const INVENTED_DOMAIN = 'example.test';

/** Secret shapes: a vendor token, a bearer string, a JWT, a long mixed string. The first match wins; the replacement is stable per value. */
const SECRET_PATTERNS = [
  /\bpk_[A-Za-z0-9_]{12,}/g, // ClickUp personal token
  /\bsecret_[A-Za-z0-9]{16,}/g, // Notion (internal integration, older)
  /\bntn_[A-Za-z0-9]{16,}/g, // Notion (newer)
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g, // GitHub
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\blin_(?:api|oauth)_[A-Za-z0-9]{20,}/g, // Linear
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, // a JWT
  /\b[Bb]earer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  // Any long run of letters AND digits (hashes, keys, opaque tokens). A UUID is an id, not a secret: see isUuid.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])/g,
];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`\\)\]]*[^\s<>"'`\\)\].,;:!?]/g;
const NOT_LETTER_OR_DIGIT_BEFORE = '(?<![\\p{L}\\p{N}])';
const NOT_LETTER_OR_DIGIT_AFTER = '(?![\\p{L}\\p{N}])';

const h10 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPlain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isUuid = (s) => UUID.test(s);
const safeSegment = (s) => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 120) || 'file';

// ───── the schema language (the allowlist) ─────
// A schema is data, so a test or a README can list what a source reads. Anything a schema does not name is DROPPED.
export const S = {
  /** A scalar read as it is (a string is still scrubbed). An object or array where a scalar is expected is dropped. */
  leaf: { t: 'leaf' },
  /** An object: ONLY the listed keys are kept, each through its own schema. */
  obj: (shape) => ({ t: 'obj', shape }),
  /** An array whose every item goes through `item`. */
  arr: (item) => ({ t: 'arr', item }),
  /** An object keyed by arbitrary ids (comments by task id): keys are kept (scrubbed), every value goes through `item`. */
  map: (item) => ({ t: 'map', item }),
  /** A scalar passes as a leaf; a plain object goes through `node`. For a field the vendor prints either way. */
  leafOr: (node) => ({ t: 'leafOr', node }),
  /**
   * A person. `keys` maps the vendor's key to what it is: id | username | name | email | picture | initials | color. Only the mapped keys
   * are kept, each replaced by the INVENTED person's value, the same one everywhere that human appears.
   */
  person: (keys) => ({ t: 'person', keys }),
  /** A file link: always replaced by https://<fake host><path>. `pathOf(rawParentObject, ancestorObjects)` says the path (keep the file name); ancestors are the objects above it, nearest last, arrays left out. */
  fileUrl: (pathOf) => ({ t: 'fileUrl', pathOf }),
  /** A custom value whose shape depends on the field (text, number, option, person, address, file): a fixed set of keys, recursively. */
  value: { t: 'value' },
  /** For a schema that refers to itself (a checklist item with children). */
  lazy: (fn) => ({ t: 'lazy', fn }),
};
const VALUE_KEYS = ['id', 'name', 'label', 'value', 'text', 'formatted_address', 'current', 'percent_complete', 'url', 'title', 'extension', 'size', 'task_id'];
const VALUE_PERSON = { id: 'id', username: 'username', email: 'email' };

/** Every key a schema can keep: for tests and for the README (what the importer is declared to read). */
export function allowedKeys(node, into = new Set(), seen = new Set()) {
  if (!node || seen.has(node)) return into;
  seen.add(node);
  switch (node.t) {
    case 'obj': for (const [k, c] of Object.entries(node.shape)) { into.add(k); allowedKeys(c, into, seen); } break;
    case 'arr': case 'map': allowedKeys(node.item, into, seen); break;
    case 'leafOr': allowedKeys(node.node, into, seen); break;
    case 'person': for (const k of Object.keys(node.keys)) into.add(k); break;
    case 'value': for (const k of [...VALUE_KEYS, ...Object.keys(VALUE_PERSON)]) into.add(k); break;
    case 'lazy': allowedKeys(node.fn(), into, seen); break;
    default: break;
  }
  return into;
}

// ───── the scrubber ─────
export function createScrubber({ fakeHost = 'files.example.test', secrets = [] } = {}) {
  /** @type {Set<object>} one entry per real human */
  const entries = new Set();
  const byKey = new Map();
  const knownSecrets = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  let invented = 0;
  let index = null; // lazily built from the registry; rebuilt after a new person is registered

  const clean = (v) => (typeof v === 'string' ? v.trim() : '');
  const keysOf = (p) => {
    const ks = [];
    if (typeof p.id === 'string' || typeof p.id === 'number') ks.push(`id:${String(p.id)}`);
    for (const f of ['email']) if (clean(p[f])) ks.push(`email:${clean(p[f]).toLowerCase()}`);
    for (const f of ['username', 'name']) if (clean(p[f])) ks.push(`name:${clean(p[f]).toLowerCase()}`);
    return ks;
  };
  /** Register a real person (any of id / email / username / name); entries that share ANY key are one person. */
  function register(p) {
    const ks = keysOf(p);
    if (ks.length === 0) return null;
    const hits = [...new Set(ks.map((k) => byKey.get(k)).filter(Boolean))];
    const entry = hits[0] ?? { real: { ids: new Set(), names: new Set(), emails: new Set() }, inv: null };
    for (const other of hits.slice(1)) { // merge
      for (const s of other.real.ids) entry.real.ids.add(s);
      for (const s of other.real.names) entry.real.names.add(s);
      for (const s of other.real.emails) entry.real.emails.add(s);
      entries.delete(other);
      for (const [k, e] of byKey) if (e === other) byKey.set(k, entry);
    }
    if (typeof p.id === 'string' || typeof p.id === 'number') entry.real.ids.add(String(p.id));
    if (clean(p.email)) entry.real.emails.add(clean(p.email));
    for (const f of ['username', 'name']) if (clean(p[f])) entry.real.names.add(clean(p[f]));
    entries.add(entry);
    for (const k of ks) byKey.set(k, entry);
    index = null;
    return entry;
  }

  /** Harvest EVERY person-shaped object (it has an email or a username) anywhere in an answer, kept by the allowlist or not. */
  function harvest(v, depth = 0) {
    if (depth > 40) return;
    if (Array.isArray(v)) { for (const x of v) harvest(x, depth + 1); return; }
    if (!isPlain(v)) return;
    if (typeof v.email === 'string' || typeof v.username === 'string') register(v);
    for (const x of Object.values(v)) harvest(x, depth + 1);
  }

  const realTokens = () => {
    const out = new Set();
    for (const e of entries) for (const n of e.real.names) for (const t of n.split(/[\s._-]+/)) if (t) out.add(t.toLowerCase());
    for (const e of entries) for (const m of e.real.emails) out.add(m.split('@')[0].toLowerCase());
    return out;
  };
  /** The invented person for an entry: assigned on first need, in the order the scrub meets them, avoiding every word of every real name. */
  function inventedFor(entry) {
    if (entry.inv) return entry.inv;
    const avoid = realTokens();
    let n = invented;
    let first, last;
    do { first = FIRST[n % FIRST.length]; last = LAST[(n + Math.floor(n / FIRST.length)) % LAST.length]; n++; } while ((avoid.has(first.toLowerCase()) || avoid.has(last.toLowerCase())) && n < invented + 400);
    const serial = invented;
    invented = n;
    const local = `${first}.${last}`.toLowerCase();
    entry.inv = { name: `${first} ${last}`, first, last, local, email: `${local}@${INVENTED_DOMAIN}`, id: 910000 + serial, initials: `${first[0]}${last[0]}`, color: COLORS[serial % COLORS.length], picture: `https://${fakeHost}/avatars/${local}.png` };
    index = null;
    return entry.inv;
  }

  /** The lookup text-replacement uses: a lowercased real string to [entry, role]. */
  function buildIndex() {
    const map = new Map();
    const put = (s, entry, role) => { const k = s.toLowerCase(); if (s.length >= 3 && !map.has(k)) map.set(k, [entry, role]); };
    for (const e of entries) {
      for (const n of e.real.names) put(n, e, 'name');
      for (const m of e.real.emails) { const local = m.split('@')[0]; if (local.length >= 4) put(local, e, 'local'); }
    }
    for (const e of entries) {
      for (const n of e.real.names) {
        const words = n.split(/[\s._-]+/).filter((w) => /^\p{L}{3,}$/u.test(w));
        words.forEach((w, i) => put(w, e, i === words.length - 1 && i > 0 ? 'last' : 'first'));
      }
    }
    const alts = [...map.keys()].sort((a, b) => b.length - a.length).map(escapeRe);
    const re = alts.length ? new RegExp(`${NOT_LETTER_OR_DIGIT_BEFORE}(?:${alts.join('|')})${NOT_LETTER_OR_DIGIT_AFTER}`, 'giu') : null;
    return { map, re };
  }

  const redacted = (s) => `redacted-${h10(s)}`;

  // What the passes below INVENT (an email, a signed link, a redaction) is parked behind a placeholder until the last pass is done, so a
  // later pass can never rewrite part of an invented value (a real person whose name is "Example" must not turn @example.test into a name).
  const HOLD_OPEN = '\uE000';
  const HOLD_CLOSE = '\uE001';
  const HOLD_RE = /\uE000(\d+)\uE001/g;
  const hold = (parked, text) => `${HOLD_OPEN}${parked.push(text) - 1}${HOLD_CLOSE}`;

  function scrubSecrets(s, parked) {
    let out = s;
    for (const k of knownSecrets) out = out.split(k).join(hold(parked, 'redacted-token'));
    for (const re of SECRET_PATTERNS) out = out.replace(re, (m) => (isUuid(m) ? m : hold(parked, redacted(m))));
    return out;
  }
  function scrubEmails(s, parked) {
    return s.replace(EMAIL, (m) => {
      if (m.toLowerCase().endsWith(`@${INVENTED_DOMAIN}`)) return hold(parked, m);
      const entry = byKey.get(`email:${m.toLowerCase()}`) ?? register({ email: m });
      return hold(parked, inventedFor(entry).email);
    });
  }
  function replaceNames(s) {
    if (!index) index = buildIndex();
    if (!index.re) return s;
    return s.replace(index.re, (m) => {
      const [entry, role] = index.map.get(m.toLowerCase());
      const inv = inventedFor(entry);
      return role === 'first' ? inv.first : role === 'last' ? inv.last : role === 'local' ? inv.local : inv.name;
    });
  }
  /** A link with a query string or a fragment is signed or expiring: it becomes a stable invented one that keeps the file name. */
  function scrubUrls(s, parked) {
    return s.replace(URL_IN_TEXT, (u) => {
      if (!/[?#]/.test(u)) return u;
      let base = 'file';
      try { base = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() ?? 'file'); } catch { /* keep "file" */ }
      return hold(parked, `https://${fakeHost}/signed/${h10(u)}/${safeSegment(scrubString(base))}`);
    });
  }

  /** The one string rule: every string a schema keeps goes through this. */
  function scrubString(s) {
    const parked = [];
    const out = replaceNames(scrubEmails(scrubSecrets(scrubUrls(s, parked), parked), parked));
    return out.replace(HOLD_RE, (_, i) => parked[Number(i)]);
  }
  function personOut(raw, keys) {
    const entry = register(raw) ?? { real: { ids: new Set(), names: new Set(), emails: new Set() }, inv: null };
    const inv = inventedFor(entry);
    const out = {};
    for (const [src, kind] of Object.entries(keys)) {
      if (!Object.hasOwn(raw, src)) continue;
      const v = raw[src];
      if (v === null) { out[src] = null; continue; }
      if (kind === 'id') out[src] = typeof v === 'number' ? inv.id : String(inv.id);
      else if (kind === 'username' || kind === 'name') out[src] = inv.name;
      else if (kind === 'email') out[src] = inv.email;
      else if (kind === 'picture') out[src] = inv.picture;
      else if (kind === 'initials') out[src] = inv.initials;
      else if (kind === 'color') out[src] = inv.color;
    }
    return out;
  }

  function walk(node, v, anc) {
    switch (node.t) {
      case 'leaf': return typeof v === 'string' ? scrubString(v) : typeof v === 'number' || typeof v === 'boolean' || v === null ? v : undefined;
      case 'obj': {
        if (!isPlain(v)) return undefined;
        const out = {};
        for (const [k, child] of Object.entries(node.shape)) {
          if (!Object.hasOwn(v, k)) continue;
          const r = walk(child, v[k], [...anc, v]);
          if (r !== undefined) out[k] = r;
        }
        return out;
      }
      case 'arr': return Array.isArray(v) ? v.map((x) => walk(node.item, x, [...anc, v])).filter((x) => x !== undefined) : undefined;
      case 'map': {
        if (!isPlain(v)) return undefined;
        const out = Object.create(null);
        for (const [k, x] of Object.entries(v)) { const r = walk(node.item, x, [...anc, v]); if (r !== undefined) out[scrubString(k)] = r; }
        return out;
      }
      case 'leafOr': return isPlain(v) ? walk(node.node, v, anc) : walk(S.leaf, v, anc);
      case 'person': return isPlain(v) ? personOut(v, node.keys) : undefined;
      case 'fileUrl': {
        if (typeof v !== 'string') return v === null ? null : undefined;
        const objs = anc.filter(isPlain); // the objects above this one (arrays left out), nearest last
        const parent = objs.pop() ?? {};
        const raw = String(node.pathOf(parent, objs) ?? 'file');
        const segs = raw.split('/').filter(Boolean).map((seg) => safeSegment(scrubString(seg)));
        return `https://${fakeHost}/${segs.join('/')}`;
      }
      case 'value': return walkValue(v, 0);
      case 'lazy': return walk(node.fn(), v, anc);
      default: return undefined;
    }
  }
  function walkValue(v, depth) {
    if (depth > 6) return undefined;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null) return walk(S.leaf, v, []);
    if (Array.isArray(v)) return v.map((x) => walkValue(x, depth + 1)).filter((x) => x !== undefined);
    if (!isPlain(v)) return undefined;
    if (typeof v.email === 'string' || typeof v.username === 'string') return personOut(v, VALUE_PERSON);
    const out = {};
    for (const k of VALUE_KEYS) { if (!Object.hasOwn(v, k)) continue; const r = walkValue(v[k], depth + 1); if (r !== undefined) out[k] = r; }
    return out;
  }

  /** The text of a scrubbed file must hold nothing the scrubber promised to remove. Throws, and nothing is written. */
  function assertClean(text, label = 'a recorded file') {
    const bad = (what) => { throw new Error(`The scrubber left ${what} in ${label}. Nothing was written. This is a bug in the scrubber or in the source's allowlist: do not work around it.`); };
    for (const k of knownSecrets) if (text.includes(k)) bad('the access token');
    for (const m of text.matchAll(EMAIL)) if (!m[0].toLowerCase().endsWith(`@${INVENTED_DOMAIN}`)) bad('an email address');
    for (const re of SECRET_PATTERNS) for (const m of text.matchAll(re)) if (!isUuid(m[0])) bad('a token-shaped string');
    for (const m of text.matchAll(URL_IN_TEXT)) if (/[?#]/.test(m[0])) bad('a link with a query string');
    // What the scrubber itself invents (@example.test, the fake file host) is not a leak even when a real person's name happens to be a word in it.
    const idx = buildIndex();
    if (idx.re && text.split(`@${INVENTED_DOMAIN}`).join('@').split(fakeHost).join('').search(idx.re) !== -1) bad('the name of a real person');
  }

  return { harvest, register, scrubString, scrub: (schema, value) => walk(schema, value, []), assertClean, inventedCount: () => invented };
}
