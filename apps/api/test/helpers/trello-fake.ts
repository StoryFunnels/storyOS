import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Ticket #1490 - a fake Trello API (and the hosts that serve its attachments), built in code from Trello's PUBLISHED API documentation
 * (developer.atlassian.com/cloud/trello). THESE ARE NOT RECORDINGS: no Trello account, key or token was used, and nothing here proves the live API
 * answers with these shapes (test/fixtures/trello/README.md lists the answers most likely to differ, and the exact fields the importer reads).
 *
 * What it does like the documentation says the real thing does:
 *  - `Authorization: OAuth oauth_consumer_key="<key>", oauth_token="<token>"` on api.trello.com; a credential in the URL, or anything else, is a 401.
 *  - `fields` is HONOURED on cards, so a test fails if the importer reads a field it never requested.
 *  - Cards come newest first, at most `limit` (1 to 1000) to a page, by the `before` marker (a card id); `visible` leaves out archived cards and
 *    cards in archived lists. Comments (`actions?filter=commentCard`) page the same way, with the author as `memberCreator`.
 *  - A 429 names the limit in its JSON and carries `Retry-After` only when a test asks for one (the documentation names no such header).
 *  - An uploaded attachment downloads from trello.com only with the credential, and answers a redirect to its object storage host, which takes
 *    no credential. Every host records the headers it was sent, so a test can prove the credential reached only Trello's own hosts.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- the fake serves documents whose shape is Trello's, edited freely by tests */
const HERE = dirname(fileURLToPath(import.meta.url));
const FILES = resolve(HERE, '../fixtures/clickup/pinewood/files');

export interface FakeRequest { host: string; path: string; query: URLSearchParams; authorization: string | null; headers: Record<string, string>; seq: number; url: string }

/** A 24-hex Trello id whose first eight digits are the creation time (seconds), then a counter. */
export const oid = (n: number, seconds = 1_760_000_000 + n * 3600): string => seconds.toString(16).padStart(8, '0') + n.toString(16).padStart(16, '0');

export const TR = {
  org: oid(1), board: oid(2), personal: oid(3),
  listTodo: oid(10), listDoing: oid(11), listDone: oid(12), listOld: oid(13), listP: oid(14),
  ann: oid(20), bob: oid(21), cy: oid(22),
  labelBug: oid(30), labelBlank: oid(31), labelFeature: oid(32), labelDesign: oid(33),
  cfEstimate: oid(40), cfNote: oid(41), cfShip: oid(42), cfReviewed: oid(43), cfPriority: oid(44), cfRating: oid(45),
  optLow: oid(50), optHigh: oid(51),
  home: oid(100), pricing: oid(101), archivedCard: oid(102), inOldList: oid(103), side: oid(104),
} as const;
export const ALL_BOARDS = [`board:${TR.board}`, `board:${TR.personal}`];
export const PEOPLE = {
  ann: { id: TR.ann, fullName: 'Ann Fixture', username: 'annfixture', email: 'ann@example.test' },
  bob: { id: TR.bob, fullName: 'Bob Fixture', username: 'bobfixture' } as { id: string; fullName: string; username: string; email?: string },
  cy: { id: TR.cy, fullName: 'Cy Fixture', username: 'cyfixture', email: 'cy@elsewhere.test' },
};

export interface TrelloFake {
  transport: typeof fetch;
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  /** Requests to anything that is not api.trello.com (trello.com downloads and the object storage). */
  fileCalls(): FakeRequest[];
  key: string;
  token: string;
  /** Answer the next `n` API requests with HTTP 429; with `secs`, also `Retry-After: secs`. */
  rateLimitNext(n: number, secs?: number): void;
  /** Let `k` more API requests through, THEN answer the next `n` with HTTP 429. */
  rateLimitAfter(k: number, n: number): void;
  failNext(n: number): void;
  data: { orgs: any[]; boards: Record<string, any>; lists: Record<string, any[]>; labels: Record<string, any[]>; members: Record<string, any[]>; customFields: Record<string, any[]>; cards: Record<string, any[]>; actions: Record<string, any[]> };
  extraFiles: Record<string, { body: Buffer; type: string }>;
}

const MIME: Record<string, string> = { pdf: 'application/pdf', png: 'image/png', md: 'text/markdown' };
const CARD_PREFIX = 'https://trello.com/1/cards';
const STORAGE = 'https://trello-attachments.s3.amazonaws.com';

const upload = (id: number, card: string, file: string) => ({ id: oid(id), name: file, url: `${CARD_PREFIX}/${card}/attachments/${oid(id)}/download/${file}`, isUpload: true, bytes: readFileSync(resolve(FILES, file)).length, mimeType: MIME[file.split('.').pop()!] });
const link = (id: number, name: string, url: string) => ({ id: oid(id), name, url, isUpload: false, bytes: null, mimeType: '' });
const item = (id: number, name: string, done: boolean) => ({ id: oid(id), name, state: done ? 'complete' : 'incomplete' });
const comment = (id: number, card: string, who: any, date: string, text: string, board = TR.board) => ({ id: oid(id), type: 'commentCard', date, data: { text, card: { id: card, name: 'x', shortLink: `s${card.slice(-6)}` }, board: { id: board } }, memberCreator: { id: who.id, fullName: who.fullName, username: who.username, ...(who.email ? { email: who.email } : {}) } });

function build(extraCards: number) {
  const card = (id: string, name: string, extra: Record<string, unknown>): any => ({
    id, name, desc: '', closed: false, idList: TR.listTodo, idMembers: [], labels: [], due: null, dueComplete: false, start: null, dateLastActivity: '2026-11-20T10:00:00.000Z',
    shortUrl: `https://trello.com/c/s${id.slice(-6)}`, shortLink: `s${id.slice(-6)}`, attachments: [], checklists: [], customFieldItems: [], badges: { attachments: 0, comments: 0 }, ...extra,
  });
  const labels = [
    { id: TR.labelBug, name: 'Bug', color: 'green' },
    { id: TR.labelBlank, name: '', color: 'red_dark' },
    { id: TR.labelFeature, name: 'Feature', color: 'blue' },
    { id: TR.labelDesign, name: 'Design', color: 'sky_light' },
  ];
  const home = card(TR.home, 'Home page', {
    desc: 'The **landing** page.\n\n- hero\n- pricing teaser', idList: TR.listTodo, idMembers: [TR.ann, TR.bob], labels: [labels[0], labels[1]], start: '2026-12-01', due: '2026-12-15T12:00:00.000Z',
    checklists: [
      { id: oid(60), name: 'Launch checks', pos: 1, checkItems: [item(61, 'Copy approved', true), item(62, 'Links work', false)] },
      { id: oid(63), name: 'Content', pos: 2, checkItems: [item(64, 'Photos', false)] },
    ],
    attachments: [upload(70, TR.home, 'sample.png'), upload(71, TR.home, 'notes.md'), link(72, 'Design spec', 'https://example.com/spec')],
    customFieldItems: [
      { id: oid(80), idCustomField: TR.cfEstimate, idModel: TR.home, value: { number: '13' } },
      { id: oid(81), idCustomField: TR.cfNote, idModel: TR.home, value: { text: 'Check with Ann' } },
      { id: oid(82), idCustomField: TR.cfShip, idModel: TR.home, value: { date: '2026-12-20T09:00:00.000Z' } },
      { id: oid(83), idCustomField: TR.cfReviewed, idModel: TR.home, value: { checked: 'true' } },
      { id: oid(84), idCustomField: TR.cfPriority, idModel: TR.home, idValue: TR.optHigh },
      { id: oid(85), idCustomField: TR.cfRating, idModel: TR.home, value: { number: '4' } },
    ],
    badges: { attachments: 3, comments: 2 },
  });
  const pricing = card(TR.pricing, 'Pricing', { idList: TR.listDoing, idMembers: [TR.cy], labels: [labels[2]], due: '2026-11-30T08:30:00.000Z', dueComplete: true, badges: { attachments: 0, comments: 1 } });
  const archived = card(TR.archivedCard, 'Old banner', { idList: TR.listDone, closed: true, labels: [labels[3]], badges: { attachments: 0, comments: 1 } });
  const inOld = card(TR.inOldList, 'Legacy page', { idList: TR.listOld, desc: 'In an archived list.' });
  const side = card(TR.side, 'Water the plants', { idList: TR.listP, desc: 'Weekly.', checklists: [{ id: oid(65), name: 'Rooms', pos: 1, checkItems: [item(66, 'Kitchen', true)] }] });
  const cards: any[] = [home, pricing, archived, inOld];
  for (let i = 0; i < extraCards; i++) cards.push(card(oid(300 + i), `Task ${i + 1}`, { idList: TR.listDoing }));
  return {
    orgs: [{ id: TR.org, displayName: 'Harbour Studio' }],
    boards: {
      [TR.board]: { id: TR.board, name: 'Website', desc: 'The marketing site.', closed: false, url: 'https://trello.com/b/web', idOrganization: TR.org },
      [TR.personal]: { id: TR.personal, name: 'Side project', desc: '', closed: false, url: 'https://trello.com/b/side', idOrganization: null },
    } as Record<string, any>,
    lists: {
      [TR.board]: [
        { id: TR.listDoing, name: 'Doing', closed: false, pos: 2048 }, { id: TR.listTodo, name: 'To do', closed: false, pos: 1024 },
        { id: TR.listDone, name: 'Done', closed: false, pos: 3072 }, { id: TR.listOld, name: 'Old', closed: true, pos: 4096 },
      ],
      [TR.personal]: [{ id: TR.listP, name: 'Chores', closed: false, pos: 1 }],
    } as Record<string, any[]>,
    labels: { [TR.board]: labels, [TR.personal]: [] } as Record<string, any[]>,
    members: { [TR.board]: [{ ...PEOPLE.ann }, { ...PEOPLE.bob }, { ...PEOPLE.cy }], [TR.personal]: [{ ...PEOPLE.ann }] } as Record<string, any[]>,
    customFields: {
      [TR.board]: [
        { id: TR.cfEstimate, name: 'Estimate', type: 'number', idModel: TR.board },
        { id: TR.cfNote, name: 'Note', type: 'text', idModel: TR.board },
        { id: TR.cfShip, name: 'Ship date', type: 'date', idModel: TR.board },
        { id: TR.cfReviewed, name: 'Reviewed', type: 'checkbox', idModel: TR.board },
        { id: TR.cfPriority, name: 'Priority', type: 'list', idModel: TR.board, options: [{ id: TR.optLow, value: { text: 'Low' }, color: 'green', pos: 1 }, { id: TR.optHigh, value: { text: 'High' }, color: 'red', pos: 2 }] },
        { id: TR.cfRating, name: 'Rating', type: 'stars', idModel: TR.board },
      ],
      [TR.personal]: [],
    } as Record<string, any[]>,
    cards: { [TR.board]: cards, [TR.personal]: [side] } as Record<string, any[]>,
    actions: {
      [TR.board]: [
        comment(400, TR.home, PEOPLE.ann, '2026-11-03T09:00:00.000Z', 'Can we **tighten** the hero?'),
        comment(401, TR.home, PEOPLE.cy, '2026-11-04T10:30:00.000Z', 'Yes, done.'),
        comment(402, TR.pricing, PEOPLE.bob, '2026-11-05T08:15:00.000Z', 'Numbers are final.'),
        comment(403, TR.archivedCard, PEOPLE.ann, '2026-10-01T08:00:00.000Z', 'Retired.'),
      ],
      [TR.personal]: [],
    } as Record<string, any[]>,
  };
}

/** Trello's `fields`: `id` plus what was asked for (the nested attachments, checklists and custom field items come with their own switches). */
function shape(c: any, url: URL): any {
  const want = (url.searchParams.get('fields') ?? '').split(',').filter(Boolean);
  const out: Record<string, any> = { id: c.id };
  for (const f of want) if (f in c) out[f] = c[f];
  if (url.searchParams.get('attachments') === 'true') {
    const af = (url.searchParams.get('attachment_fields') ?? '').split(',').filter(Boolean);
    out['attachments'] = c.attachments.map((a: any) => Object.fromEntries([['id', a.id], ...af.map((k) => [k, a[k]])]));
  }
  if (url.searchParams.get('checklists') === 'all') {
    const cf = (url.searchParams.get('checklist_fields') ?? '').split(',').filter(Boolean);
    out['checklists'] = c.checklists.map((l: any) => ({ id: l.id, ...Object.fromEntries(cf.map((k) => [k, l[k]])), checkItems: l.checkItems }));
  }
  if (url.searchParams.get('customFieldItems') === 'true') out['customFieldItems'] = c.customFieldItems;
  return out;
}

export function makeTrelloFake(opts: { key: string; token: string; extraCards?: number }): TrelloFake {
  const data = build(opts.extraCards ?? 0);
  const requests: FakeRequest[] = [];
  const extraFiles: TrelloFake['extraFiles'] = {};
  let limited = 0;
  let retryAfter: number | null = null;
  let letThrough = 0;
  let failing = 0;
  let seq = 0;
  const expected = `OAuth oauth_consumer_key="${opts.key}", oauth_token="${opts.token}"`;

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const bytes = (name: string) => {
    const extra = extraFiles[name];
    if (extra) return new Response(new Uint8Array(extra.body), { status: 200, headers: { 'content-type': extra.type } });
    try {
      return new Response(new Uint8Array(readFileSync(resolve(FILES, name))), { status: 200, headers: { 'content-type': MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream' } });
    } catch {
      return new Response('not found', { status: 404 });
    }
  };
  /** Newest first (ids sort by creation time), strictly before `before`, at most `limit`. */
  const page = (all: any[], url: URL, project: (x: any) => any) => {
    const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 1000);
    const before = url.searchParams.get('before');
    const sorted = [...all].sort((a, b) => (a.id < b.id ? 1 : -1)).filter((x) => !before || x.id < before);
    return json(sorted.slice(0, limit).map(project));
  };

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: FakeRequest = { host: url.host, path: url.pathname, query: url.searchParams, authorization: headers['authorization'] ?? null, headers, seq: ++seq, url: url.toString() };
    requests.push(req);

    if (url.host === 'trello.com') {
      // An uploaded file: only with the credential, and it answers a redirect to the object storage.
      const m = url.pathname.match(/^\/1\/cards\/([0-9a-f]{24})\/attachments\/([0-9a-f]{24})\/download\/(.+)$/);
      if (!m) return new Response('not found', { status: 404 });
      if (req.authorization !== expected) return new Response('unauthorized', { status: 401 });
      return new Response(null, { status: 302, headers: { location: `${STORAGE}/${m[2]}/${m[3]}?sig=1` } });
    }
    if (url.host === 'trello-attachments.s3.amazonaws.com') return bytes(decodeURIComponent(url.pathname.split('/').pop() ?? ''));
    if (url.host !== 'api.trello.com') return new Response('unexpected host', { status: 500 });

    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    if (url.search.includes(opts.key) || url.search.includes(opts.token) || req.authorization !== expected) return new Response('unauthorized', { status: 401 });
    if (letThrough > 0) letThrough--;
    else if (limited > 0) { limited--; return json({ message: 'API_TOKEN_LIMIT_EXCEEDED', error: 'API_TOKEN_LIMIT_EXCEEDED' }, 429, retryAfter === null ? {} : { 'retry-after': String(retryAfter) }); }

    const p = url.pathname.replace(/^\/1/, '');
    if (p === '/members/me') return json({ id: PEOPLE.ann.id, username: PEOPLE.ann.username });
    if (p === '/members/me/organizations') return json(data.orgs.map((o) => ({ id: o.id, displayName: o.displayName })));
    if (p === '/members/me/boards') return json(Object.values(data.boards).map((b: any) => ({ id: b.id, name: b.name, closed: b.closed, idOrganization: b.idOrganization })));
    let m = p.match(/^\/organizations\/([0-9a-f]{24})\/boards$/);
    if (m) return json(Object.values(data.boards).filter((b: any) => b.idOrganization === m![1]).map((b: any) => ({ id: b.id, name: b.name, closed: b.closed, idOrganization: b.idOrganization })));
    m = p.match(/^\/boards\/([0-9a-f]{24})$/);
    if (m) {
      const b = data.boards[m[1]!];
      if (!b) return new Response('The requested resource was not found.', { status: 404 });
      const org = data.orgs.find((o) => o.id === b.idOrganization);
      return json({ id: b.id, name: b.name, desc: b.desc, closed: b.closed, url: b.url, idOrganization: b.idOrganization, ...(url.searchParams.get('organization') === 'true' && org ? { organization: { id: org.id, displayName: org.displayName } } : {}) });
    }
    m = p.match(/^\/boards\/([0-9a-f]{24})\/(lists|labels|members|customFields|cards\/(?:all|visible)|actions)$/);
    if (m) {
      const board = m[1]!;
      if (!data.boards[board]) return new Response('The requested resource was not found.', { status: 404 });
      const what = m[2]!;
      if (what === 'lists') return json(data.lists[board]!.filter((l) => url.searchParams.get('filter') === 'all' || !l.closed));
      if (what === 'labels') return json(data.labels[board]);
      if (what === 'members') return json(data.members[board]);
      if (what === 'customFields') return json(data.customFields[board]);
      if (what === 'actions') {
        if (url.searchParams.get('filter') !== 'commentCard') return json([]);
        return page(data.actions[board]!, url, (a) => a);
      }
      const closedLists = new Set(data.lists[board]!.filter((l) => l.closed).map((l) => l.id));
      const visible = what.endsWith('visible');
      return page(data.cards[board]!.filter((c) => !visible || (!c.closed && !closedLists.has(c.idList))), url, (c) => shape(c, url));
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;

  return {
    transport, requests, key: opts.key, token: opts.token, data, extraFiles,
    apiCalls: () => requests.filter((r) => r.host === 'api.trello.com'),
    fileCalls: () => requests.filter((r) => r.host !== 'api.trello.com'),
    rateLimitNext: (n, secs) => { limited = n; retryAfter = secs ?? null; letThrough = 0; },
    rateLimitAfter: (k, n) => { letThrough = k; limited = n; },
    failNext: (n) => { failing = n; },
  };
}
