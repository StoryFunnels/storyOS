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

/** Secret shapes: a vendor token, a bearer / basic credential, a JWT. The first match wins; the replacement is stable per value. */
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
  /\b(?:[Bb]earer|[Bb]asic|[Tt]oken)\s+[A-Za-z0-9._~+/=-]{8,}/g, // an Authorization value
  /(?<=\/\/)[^\s/@:]+:[^\s/@]+@/g, // user:password@ in a URL
];
/** Hosts whose URL PATH is itself the secret (incoming webhooks): the whole URL goes. */
const WEBHOOK_URL = /https?:\/\/(?:hooks\.slack\.com|(?:[\w-]+\.)?(?:discord|discordapp)\.com\/api\/webhooks|[\w-]+\.webhook\.office\.com|outlook\.office\.com\/webhook|hooks\.zapier\.com|[\w-]+\.hooks\.zapier\.com|chat\.googleapis\.com|api\.telegram\.org\/bot)[^\s<>"'`\\)\]]*/gi;
/** A run of characters a secret is made of (base64 and url-safe base64 included). Classified by looksOpaque, not by a bare length. */
const OPAQUE_RUN = /[A-Za-z0-9+/=_-]{20,}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu;
// A phone number: a leading + or separators, 9 to 15 digits. A bare run of digits is an id or a timestamp and is left alone.
const PHONE = /(?<![\w+])(?:\+\s?\d|\(\d|\d)(?:[\d\s().\u2010-\u2015-]){7,17}\d(?!\w)/g;
const INVENTED_PHONE = /^\+1 555 01\d\d$/;
const URL_IN_TEXT = /https?:\/\/[^\s<>"'`\\)\]]*[^\s<>"'`\\)\].,;:!?]/g;
const NOT_LETTER_OR_DIGIT_BEFORE = '(?<![\\p{L}\\p{N}])';
const NOT_LETTER_OR_DIGIT_AFTER = '(?![\\p{L}\\p{N}])';
/** Is this PHONE match really a phone number (9 to 15 digits, written with a + or separators, not a date)? */
function isPhone(m) {
  const digits = m.replace(/\D/g, '');
  if (digits.length < 9 || digits.length > 15) return false;
  if (!/^\+|[\s().\u2010-\u2015-]/.test(m)) return false;
  if (/^\d{4}-\d{1,2}-\d{1,2}/.test(m)) return false; // 2025-01-15 10:30
  return !INVENTED_PHONE.test(m);
}
const UUID_IN_TEXT = /(?<![0-9A-Za-z])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9A-Za-z])/gi;
const REDACTED = /redacted-(?:[0-9a-f]{10}|token|url)/g;

/** One normal form for everything compared: NFKC (decomposed accents, width and ligature variants), zero-width and other format characters removed. */
export const norm = (s) => String(s).normalize('NFKC').replace(/[\p{Cf}\u00AD]/gu, '');
/** Accents folded away, for matching a name typed without them. */
const fold = (s) => s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');

/** Is this run of characters an opaque secret (a key, a hash, a base64 blob)? Over-scrubbing is the safe direction. */
function looksOpaque(r) {
  if (isUuid(r)) return false;
  const core = r.replace(/^[/=_-]+|[/=_-]+$/g, '');
  if (core.length < 20) return false;
  const digit = /\d/.test(core), letter = /[A-Za-z]/.test(core), upper = /[A-Z]/.test(core), lower = /[a-z]/.test(core);
  const slashy = /[/+]/.test(core), joined = /[-_]/.test(core);
  if (slashy) return core.length >= 32 && (digit || (upper && lower)); // base64 with / or +
  if (digit && letter) return core.length >= 32 || !joined; // a hex or mixed token; a hyphenated slug under 32 is prose
  if (!digit && /^[A-Za-z]+$/.test(core)) { // letters only: a long unbroken run, or mixed case that flips often
    if (core.length >= 40) return true;
    const flips = (core.match(/[a-z][A-Z]|[A-Z][a-z]/g) ?? []).length;
    return core.length >= 24 && upper && lower && flips >= 10;
  }
  return false;
}

const h10 = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isPlain = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
function isUuid(s) { return UUID.test(s); }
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
const VALUE_PERSON = { id: 'id', username: 'username', email: 'email', name: 'name' };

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
/** The default notion of "a person": an object with an email or a username. A source whose people carry a name only declares its own (see people.* below). */
export const defaultIsPerson = (o) => (typeof o.email === 'string' || typeof o.username === 'string' ? { id: o.id, email: o.email, username: o.username, name: o.name } : null);
/**
 * Ready-made person predicates for a source's `isPerson`. A predicate takes a plain object and returns { id, name, username, email } (any of
 * them) when that object IS a person, else null. Name-only people (Notion users: id + name) are declared here, which is what lets a name that sits
 * only in a dropped field (a creator, a watcher) be learned and removed from text.
 */
export const people = {
  /** An object that carries `tagKey: tagValue` (Notion: object 'user'; Asana: resource_type 'user') is a person; `keys` maps their fields. */
  tagged: (tagKey, tagValue, keys = { id: 'id', name: 'name', email: 'email', username: 'username' }) => (o) => (o[tagKey] === tagValue ? pick(o, keys) : null),
  /** An object that has ALL of these keys as strings (Trello member: fullName + username) is a person. */
  having: (required, keys) => (o) => (required.every((k) => typeof o[k] === 'string' && o[k].trim()) ? pick(o, keys) : null),
  /** Any of several predicates. */
  any: (...preds) => (o) => { for (const f of preds) { const r = f(o); if (r) return r; } return null; },
};
function pick(o, keys) { const out = {}; for (const [kind, src] of Object.entries(keys)) if (Object.hasOwn(o, src)) out[kind] = o[src]; return out; }

/** A key that names a human or a way to reach one. A kept value under such a key must be one the scrubber invented, or the file is not written. */
const PERSON_KEY = /(^|[_-])(e-?mail|phone|mobile|tel|telephone|username|user_?name|full_?name|display_?name|first_?name|last_?name|avatar|picture|profile_?(image|url|picture)|gravatar)([_-]|$)|^(email|phone|username|fullName|displayName|firstName|lastName|avatarUrl|avatar_url)$/i;

export function createScrubber({ fakeHost = 'files.example.test', secrets = [], isPerson = defaultIsPerson } = {}) {
  /** @type {Set<object>} one entry per real human */
  const entries = new Set();
  const byKey = new Map();
  const knownSecrets = secrets.filter((s) => typeof s === 'string' && s.length >= 8);
  const inventedValues = new Set(); // every person value this scrubber made up (names, emails, ids, links), so a kept person field can be checked against it
  let invented = 0;
  let index = null; // lazily built from the registry; rebuilt after a new person is registered

  const clean = (v) => (typeof v === 'string' ? norm(v).trim() : '');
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

  /** The person this object is, by the source's predicate (a failing predicate fails the run: an unclassifiable object is never assumed harmless). */
  function asPerson(o) {
    const r = isPerson(o);
    if (r === null || r === undefined || r === false) return null;
    if (typeof r !== 'object') throw new Error('A source\'s isPerson must return an object ({ id, name, username, email }) or null');
    return r;
  }

  /** Harvest EVERY person-shaped object (it has an email or a username) anywhere in an answer, kept by the allowlist or not. */
  function harvest(v, depth = 0) {
    if (depth > 40) return;
    if (Array.isArray(v)) { for (const x of v) harvest(x, depth + 1); return; }
    if (!isPlain(v)) return;
    const who = asPerson(v);
    if (who) register(who);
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
    for (const v of [entry.inv.name, entry.inv.first, entry.inv.last, entry.inv.local, entry.inv.email, String(entry.inv.id), entry.inv.initials, entry.inv.picture]) inventedValues.add(v);
    index = null;
    return entry.inv;
  }

  /** The lookup text-replacement uses: a lowercased real string to [entry, role]. */
  function buildIndex() {
    const map = new Map();
    const put = (s, entry, role) => { const k = s.toLowerCase(); if (s.length >= 3 && !map.has(k)) map.set(k, [entry, role]); };
    for (const e of entries) {
      for (const n of e.real.names) { put(n, e, 'name'); if (fold(n) !== n) put(fold(n), e, 'name'); }
      for (const m of e.real.emails) { const local = m.split('@')[0]; if (local.length >= 4) put(local, e, 'local'); }
    }
    for (const e of entries) {
      for (const n of e.real.names) {
        const words = n.split(/[\s._-]+/).filter((w) => /^\p{L}{3,}$/u.test(w));
        words.forEach((w, i) => { const role = i === words.length - 1 && i > 0 ? 'last' : 'first'; put(w, e, role); if (fold(w) !== w) put(fold(w), e, role); });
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
    out = out.replace(OPAQUE_RUN, (m) => (looksOpaque(m) ? hold(parked, redacted(m)) : m));
    return out;
  }
  function scrubEmails(s, parked) {
    return s.replace(EMAIL, (m) => {
      if (m.toLowerCase().endsWith(`@${INVENTED_DOMAIN}`)) return hold(parked, m);
      const entry = byKey.get(`email:${m.toLowerCase()}`) ?? register({ email: m });
      return hold(parked, inventedFor(entry).email);
    });
  }
  /** A phone number becomes a stable invented one (+1 555 01xx). */
  function scrubPhones(s, parked) {
    return s.replace(PHONE, (m) => {
      if (!isPhone(m)) return m;
      return hold(parked, `+1 555 01${String(parseInt(h10(m).slice(0, 6), 16) % 100).padStart(2, '0')}`);
    });
  }
  function replaceNames(s) {
    if (!index) index = buildIndex();
    const idx = index; // inventedFor() resets `index` the first time it meets a person: this replace keeps the one it started with
    if (!idx.re) return s;
    return s.replace(idx.re, (m) => {
      const [entry, role] = idx.map.get(m.toLowerCase());
      const inv = inventedFor(entry);
      return role === 'first' ? inv.first : role === 'last' ? inv.last : role === 'local' ? inv.local : inv.name;
    });
  }
  /** A webhook URL is a secret in full; a link with a query string or a fragment is signed or expiring; an opaque path segment is a key. */
  function scrubUrls(s, parked) {
    const stage = s.replace(WEBHOOK_URL, (u) => hold(parked, `https://${fakeHost}/webhook/${h10(u)}`));
    return stage.replace(URL_IN_TEXT, (u) => {
      let url = u;
      if (/[?#]/.test(u)) {
        let base = 'file';
        try { base = decodeURIComponent(new URL(u).pathname.split('/').filter(Boolean).pop() ?? 'file'); } catch { /* keep "file" */ }
        return hold(parked, `https://${fakeHost}/signed/${h10(u)}/${safeSegment(scrubString(base))}`);
      }
      url = u.replace(/(?<=\/)[^/\s]{16,}(?=\/|$)/g, (seg) => (looksOpaque(seg) || /^[A-Za-z0-9+=_-]{16,}$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg) ? redacted(seg) : seg));
      return url === u ? u : hold(parked, url);
    });
  }

  /** The one string rule: every string a schema keeps goes through this. */
  function scrubString(s) {
    const parked = [];
    const withIds = norm(s).replace(UUID_IN_TEXT, (u) => hold(parked, u)); // an id is not a phone number or a secret
    const out = replaceNames(scrubPhones(scrubEmails(scrubSecrets(scrubUrls(withIds, parked), parked), parked), parked));
    return out.replace(HOLD_RE, (_, i) => parked[Number(i)]);
  }
  /** What a schema's key map says about a raw person object, as a registry descriptor. */
  function describe(raw, keys) {
    const d = {};
    for (const [src, kind] of Object.entries(keys)) if ((kind === 'id' || kind === 'username' || kind === 'name' || kind === 'email') && raw[src] !== null && raw[src] !== undefined) d[kind] = raw[src];
    return d;
  }
  function personOut(raw, keys, who) {
    const entry = register({ ...(who ?? {}), ...describe(raw, keys) }) ?? { real: { ids: new Set(), names: new Set(), emails: new Set() }, inv: null };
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
      case 'person': return isPlain(v) ? personOut(v, node.keys, asPerson(v)) : undefined;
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
    const who = asPerson(v);
    if (who) return personOut(v, VALUE_PERSON, who);
    const out = {};
    for (const k of VALUE_KEYS) { if (!Object.hasOwn(v, k)) continue; const r = walkValue(v[k], depth + 1); if (r !== undefined) out[k] = r; }
    return out;
  }

  /** The text of a scrubbed file must hold nothing the scrubber promised to remove. Throws, and nothing is written. It normalises exactly as scrubString does, so it sees what the scrubber saw. */
  function assertClean(rawText, label = 'a recorded file') {
    const bad = (what) => { throw new Error(`The scrubber left ${what} in ${label}. Nothing was written. This is a bug in the scrubber or in the source's allowlist: do not work around it.`); };
    const whole = norm(rawText);
    for (const k of knownSecrets) if (whole.includes(k)) bad('the access token');
    // What the scrubber itself invents (redactions, @example.test, links on the fake host) is not a leak, and is not scanned for secret shapes.
    const fakeUrl = new RegExp(`https?:\\/\\/${escapeRe(fakeHost)}[^\\s"'<>\\\\]*`, 'g');
    const text = whole.replace(fakeUrl, ' ').replace(REDACTED, ' ').replace(UUID_IN_TEXT, ' ');
    for (const m of text.matchAll(EMAIL)) if (!m[0].toLowerCase().endsWith(`@${INVENTED_DOMAIN}`)) bad('an email address');
    for (const re of SECRET_PATTERNS) for (const m of text.matchAll(re)) if (!isUuid(m[0])) bad('a token-shaped string');
    for (const m of text.matchAll(OPAQUE_RUN)) if (looksOpaque(m[0])) bad('a token-shaped string');
    for (const m of text.matchAll(WEBHOOK_URL)) bad(`a webhook URL (${m[0].slice(0, 12)}...)`);
    for (const m of text.matchAll(URL_IN_TEXT)) {
      if (/[?#]/.test(m[0])) bad('a link with a query string');
      for (const seg of m[0].split('/').slice(3)) if (seg.length >= 16 && /^[A-Za-z0-9+=_-]+$/.test(seg) && /\d/.test(seg) && /[A-Za-z]/.test(seg)) bad('an opaque path segment in a link');
    }
    for (const m of text.matchAll(PHONE)) if (isPhone(m[0])) bad('a phone number');
    const idx = buildIndex();
    if (idx.re && whole.split(`@${INVENTED_DOMAIN}`).join('@').split(fakeHost).join('').search(idx.re) !== -1) bad('the name of a real person');
  }

  /**
   * The structural half of the safety net, run on the scrubbed VALUE: a string under a key that names a human or a way to reach one (email,
   * phone, username, full name, avatar ...) must be a value this scrubber invented. A person the source did not declare (so the allowlist
   * kept their real name under such a key) is an object it cannot classify, and the run fails closed instead of writing it.
   */
  function assertCleanValue(value, label = 'a recorded file') {
    const walkIt = (v, key, depth) => {
      if (depth > 60) throw new Error(`The scrubber could not classify ${label} (nested too deep). Nothing was written.`);
      if (Array.isArray(v)) { for (const x of v) walkIt(x, key, depth + 1); return; }
      if (isPlain(v)) { for (const [k, x] of Object.entries(v)) walkIt(x, k, depth + 1); return; }
      if (typeof v !== 'string' || !key || v === '' || !PERSON_KEY.test(key)) return;
      if (inventedValues.has(v) || v.toLowerCase().endsWith(`@${INVENTED_DOMAIN}`) || INVENTED_PHONE.test(v) || v.startsWith(`https://${fakeHost}/`)) return;
      throw new Error(`The scrubber found a value under "${key}" in ${label} that it did not invent and cannot classify. Nothing was written. Declare that object as a person (S.person, or the source's isPerson) or drop the field.`);
    };
    walkIt(value, '', 0);
  }

  return { harvest, register, scrubString, assertCleanValue, scrub: (schema, value) => walk(schema, value, []), assertClean, inventedCount: () => invented };
}
