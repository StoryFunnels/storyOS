/* eslint-disable @typescript-eslint/no-explicit-any -- the fake serves JSON-shaped data whose shape is monday.com's, edited freely by tests; typing every key would restate the data */
/**
 * Ticket #1506 - a fake monday.com GraphQL API (and the host that serves file addresses), generated IN CODE from monday.com's PUBLIC developer
 * documentation (developer.monday.com, read 2026-12-24). No competitor code, no recording, no real token or workspace was used: every board,
 * item and person below is invented Pinewood data.
 *
 * WHAT IT PROVES AND WHAT IT CANNOT. It proves the importer's behaviour on the DOCUMENTED shapes and on the documented limits. It does NOT
 * prove the live API answers with these shapes: the JSON of a people, date, timeline, board_relation, file or dropdown VALUE, the field
 * `items_count`, the subitem board id and the name of a cursor error are NOT documented on the pages it was written from; the guesses are
 * marked "UNVERIFIED" below and listed in test/fixtures/monday/README.md as the first things to compare with a real account.
 *
 * What it does like the real thing (documented): POST /v2 on api.monday.com only, the token bare in `Authorization`, `API-Version` required
 * (HTTP 400 `API_VERSION_REQUIRED` without it); a complexity BUDGET per 60 s sliding window answered with `complexity { query before after }`
 * and, when spent, `COMPLEXITY_BUDGET_EXHAUSTED` with `retry_in_seconds`; a per-query ceiling (`REQUEST_MAX_COMPLEXITY_EXCEEDED`); a daily
 * call limit (`DAILY_LIMIT_EXCEEDED`); application errors as HTTP 200 with an `errors` array; `items_page(limit)` then `next_items_page(cursor)`;
 * `updates(limit, page)` with nested `replies`; `assets` whose `public_url` lasts ONE HOUR; and a query allowlist: a field or argument that is
 * not in monday's documented schema is answered with a validation error, so a typo in the importer's query fails here instead of in production.
 * The clock is the test's (`clock.now`), so a wait is measured, never slept.
 */
export interface FakeRequest { host: string; path: string; authorization: string | null; apiVersion: string | null; headers: Record<string, string>; op: string | null }

export const FAKE_CLOCK_START = Date.parse('2026-12-24T10:00:00.000Z');
export const WS_PINEWOOD = '7001';
export const B = { projects: '5001', visits: '5002', office: '5003', big: '5004', projectSubs: '6001' } as const;
export const FILE_HOST = 'files-monday-com.s3.amazonaws.com';

/** Tiny valid files, inline, so no fixture file is needed: a 1x1 PNG and a markdown note. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const NOTE = Buffer.from('# Site notes\nFake Pinewood file.\n');

const ALLOWED = new Set(`query Int String ID on boards items_page next_items_page items users assets me complexity before after cursor id name type state items_count workspace groups title color columns settings_str archived created_at updated_at group column_values text value linked_item_ids display_value subitems updates replies text_body creator email public_url file_extension file_size limit page ids order_by cursor BoardRelationValue DependencyValue MirrorValue FormulaValue active`.split(/\s+/));

interface FakeAsset { id: string; name: string; body: Buffer; type: string }
export interface FakeUpdate { id: string; text: string; created_at: string; creator: number | null; replies: Array<{ id: string; text: string; created_at: string; creator: number | null }>; assets: FakeAsset[] }
export interface FakeItem {
  id: string; name: string; group: { id: string; title: string } | null; created_at: string; updated_at: string;
  cells: Record<string, { value?: unknown; text?: string; linked?: string[]; display?: string | null }>;
  assets: FakeAsset[]; subitems: FakeItem[]; updates: FakeUpdate[];
}
export interface FakeBoard {
  id: string; name: string; type: 'board' | 'sub_items_board' | 'document'; workspace: { id: string; name: string } | null; items_count: number | null;
  groups: Array<{ id: string; title: string; color: string }>;
  columns: Array<{ id: string; title: string; type: string; settings: unknown; archived?: boolean }>;
  items: FakeItem[];
}

export interface MondayFake {
  /** Pass as the importer's transport (`MondayImportService.seams.transport`). */
  transport: typeof fetch;
  clock: { now: number };
  /** Pass as `seams.sleep`: advances the fake clock and records the wait. */
  sleep: (ms: number) => Promise<void>;
  sleeps: number[];
  requests: FakeRequest[];
  apiCalls(): FakeRequest[];
  fileCalls(): FakeRequest[];
  token: string;
  boards: Record<string, FakeBoard>;
  users: Record<number, { id: string; name: string; email: string | null }>;
  /** Answer the next `n` API requests as rate limited: `http` = HTTP 429, `graphql` = HTTP 200 with `COMPLEXITY_BUDGET_EXHAUSTED`. `retry` is `retry_in_seconds` (null: not named). */
  /** Answer the next `n` API calls (after letting `after` calls through) as rate-limited. */
  rateLimitNext(n: number, how?: 'http' | 'graphql', retry?: number | null, after?: number): void;
  setBudget(points: number): void;
  setMaxQueryPoints(points: number): void;
  /** After `n` more API calls, answer `DAILY_LIMIT_EXCEEDED` until `resetDaily`. */
  setDailyAllowance(n: number): void;
  resetDaily(): void;
  /** Every cursor issued so far stops being accepted. */
  expireCursors(): void;
  /** The next `n` file addresses monday.com issues are already expired (the file host answers 403 until a fresh one is asked for). */
  issueExpiredUrls(n: number): void;
  /** Issue file addresses on this host instead of monday.com's file host (to prove a foreign host is never requested), or null for normal. */
  setAssetHost(host: string | null): void;
  /** Make the file host answer this status for every file, or null for normal. */
  setFileStatus(status: number | null): void;
  /** Throw a network error for the next `n` API requests. */
  failNext(n: number): void;
  /** Complexity points charged so far, and the most any one window spent. */
  pointsCharged(): number;
  /** The greatest number of points spent inside one 60 s window. */
  maxPointsInWindow(): number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The invented Pinewood account: two workspaces' worth of boards, a connected pair, subitems, updates with replies, files and a big board. */
export function buildPinewood(): { boards: Record<string, FakeBoard>; users: MondayFake['users'] } {
  const users: MondayFake['users'] = {
    11: { id: '11', name: 'Avery Pinewood', email: 'avery@example.com' },
    12: { id: '12', name: 'Blake Outsider', email: 'blake@example.org' },
    13: { id: '13', name: 'Guest Without Email', email: null },
  };
  const t = (n: number) => iso(FAKE_CLOCK_START - n * 3_600_000);
  const status = (o: Record<string, string>, done: number[]) => ({ labels: o, labels_colors: Object.fromEntries(Object.keys(o).map((k, i) => [k, { color: ['#fdab3d', '#00c875', '#df2f4a', '#c4c4c4'][i % 4] }])), done_colors: done });
  const png = (id: string, name = 'sample.png'): FakeAsset => ({ id, name, body: PNG, type: 'image/png' });
  const note = (id: string, name = 'notes.md'): FakeAsset => ({ id, name, body: NOTE, type: 'text/markdown' });

  const projectCols: FakeBoard['columns'] = [
    { id: 'name', title: 'Name', type: 'name', settings: {} },
    { id: 'status', title: 'Stage', type: 'status', settings: status({ '0': 'Working on it', '1': 'Done', '2': 'Stuck', '5': 'Not started' }, [1]) },
    { id: 'health', title: 'Health', type: 'status', settings: status({ '0': 'Green', '1': 'Red' }, []) },
    { id: 'owner', title: 'Owner', type: 'people', settings: {} },
    { id: 'timeline', title: 'Schedule', type: 'timeline', settings: {} },
    { id: 'due', title: 'Due', type: 'date', settings: {} },
    { id: 'budget', title: 'Budget', type: 'numbers', settings: {} },
    { id: 'notes', title: 'Notes', type: 'long_text', settings: {} },
    { id: 'tags', title: 'Tags', type: 'tags', settings: {} },
    { id: 'kind', title: 'Kind', type: 'dropdown', settings: { labels: [{ id: 1, name: 'Fixed price' }, { id: 2, name: 'Retainer' }] } },
    { id: 'urgent', title: 'Urgent', type: 'checkbox', settings: {} },
    { id: 'site', title: 'Site', type: 'link', settings: {} },
    { id: 'contact', title: 'Contact', type: 'email', settings: {} },
    { id: 'phone', title: 'Phone', type: 'phone', settings: {} },
    { id: 'stars', title: 'Stars', type: 'rating', settings: {} },
    { id: 'files', title: 'Drawings', type: 'file', settings: {} },
    { id: 'visits', title: 'Visits', type: 'board_relation', settings: { boardIds: [Number(B.visits)] } },
    { id: 'after', title: 'Runs after', type: 'dependency', settings: {} },
    { id: 'total', title: 'Total with VAT', type: 'formula', settings: {} },
    { id: 'seen', title: 'Last visit', type: 'mirror', settings: {} },
    { id: 'subitems', title: 'Subitems', type: 'subtasks', settings: { boardIds: [Number(B.projectSubs)] } },
    { id: 'gadget', title: 'Mystery gadget', type: 'mystery_widget', settings: {} },
    { id: 'press', title: 'Approve', type: 'button', settings: {} },
    { id: 'old', title: 'Old notes', type: 'text', settings: {}, archived: true },
  ];
  const cell = (c: Record<string, any>) => c;
  const project = (n: number, name: string, extra: Partial<FakeItem> = {}): FakeItem => ({
    id: String(8000 + n), name, group: n % 2 ? { id: 'g1', title: 'Active' } : { id: 'g2', title: 'Later' }, created_at: t(100 - n), updated_at: t(50 - n),
    cells: cell({
      status: { value: { index: n % 2 ? 0 : 1 }, text: n % 2 ? 'Working on it' : 'Done' },
      health: { value: { index: 0 }, text: 'Green' },
      owner: { value: { personsAndTeams: [{ id: 11, kind: 'person' }, { id: 12, kind: 'person' }, { id: 99, kind: 'team' }] }, text: 'Avery Pinewood, Blake Outsider' },
      timeline: { value: { from: '2026-01-05', to: '2026-02-10' }, text: '2026-01-05 - 2026-02-10' },
      due: { value: { date: '2026-03-01', time: n === 1 ? '13:30:00' : null }, text: '2026-03-01' },
      budget: { value: String(1000 * n + 0.5), text: String(1000 * n + 0.5) },
      notes: { value: { text: `Notes for ${name}` }, text: `Notes for ${name}` },
      tags: { value: { tag_ids: [1, 2] }, text: 'alpha, beta' },
      kind: { value: { ids: [1] }, text: 'Fixed price' },
      urgent: { value: { checked: 'true' }, text: 'v' },
      site: { value: { url: 'https://example.com/site', text: 'Site' }, text: 'Site - https://example.com/site' },
      contact: { value: { email: 'client@example.com', text: 'Client' }, text: 'client@example.com' },
      phone: { value: { phone: '+15550100', countryShortName: 'US' }, text: '+15550100' },
      stars: { value: { rating: 4 }, text: '4' },
      files: { value: { files: [] }, text: '' },
      visits: { value: { linked_item_ids: [] }, text: '', linked: [] },
      after: { value: { linked_item_ids: [] }, text: '', linked: [] },
      total: { value: null, text: '', display: `${(1000 * n + 0.5) * 1.2}` },
      seen: { value: null, text: '', display: 'Visit 1' },
      subitems: { value: null, text: '' },
      gadget: { value: { whatever: 1 }, text: 'something' },
      press: { value: null, text: '' },
    }),
    assets: [], subitems: [], updates: [], ...extra,
  });
  const p1 = project(1, 'Bridge survey');
  const p2 = project(2, 'Harbour tender');
  const p3 = project(3, 'Kitchen refit');
  const p4 = project(4, 'Roof inspection');
  p1.assets = [png('8101'), note('8102')];
  p1.cells['files'] = { value: { files: [{ assetId: '8101', name: 'sample.png' }, { assetId: '8102', name: 'notes.md' }, { assetId: '8103', name: 'ghost.pdf' }] }, text: 'sample.png, notes.md, ghost.pdf' };
  p1.updates = [
    { id: 'u2', text: 'Second note from Blake', created_at: t(30), creator: 12, replies: [{ id: 'r1', text: 'Reply from Avery', created_at: t(29), creator: 11 }], assets: [png('8109', 'update-photo.png')] },
    { id: 'u1', text: 'First note from Avery', created_at: t(40), creator: 11, replies: [], assets: [] },
  ];
  p2.updates = [{ id: 'u3', text: 'Unknown author note', created_at: t(20), creator: null, replies: [], assets: [] }];
  p1.subitems = [1, 2].map((k) => ({
    id: String(8100 + k), name: `Survey step ${k}`, group: null, created_at: t(90), updated_at: t(80), assets: [], subitems: [],
    updates: k === 1 ? [{ id: 'u4', text: 'Subitem comment', created_at: t(10), creator: 11, replies: [], assets: [] }] : [],
    cells: { status: { value: { index: 1 }, text: 'Done' }, hours: { value: '3', text: '3' }, who: { value: { personsAndTeams: [{ id: 11, kind: 'person' }] }, text: 'Avery Pinewood' } },
  }));
  p3.subitems = [{ id: '8103', name: 'Order units', group: null, created_at: t(70), updated_at: t(60), assets: [], subitems: [], updates: [], cells: { status: { value: { index: 0 }, text: 'Working on it' }, hours: { value: '1', text: '1' }, who: { value: null, text: '' } } }];
  p2.cells['after'] = { value: { linked_item_ids: ['8001'] }, text: '', linked: ['8001'] };
  p3.cells['after'] = { value: { linked_item_ids: ['8001', '8002'] }, text: '', linked: ['8001', '8002'] };

  const visits: FakeItem[] = [1, 2, 3].map((n) => ({
    id: String(8200 + n), name: `Visit ${n}`, group: { id: 'v1', title: 'Planned' }, created_at: t(60), updated_at: t(55), assets: [], subitems: [], updates: [],
    cells: { when: { value: { date: '2026-02-0' + n, time: null }, text: '2026-02-0' + n }, project: { value: { linked_item_ids: [n === 3 ? '8002' : '8001'] }, text: '', linked: [n === 3 ? '8002' : '8001'] }, state: { value: { index: 0 }, text: 'Booked' } },
  }));
  p1.cells['visits'] = { value: { linked_item_ids: ['8201', '8202'] }, text: '', linked: ['8201', '8202'] };
  p2.cells['visits'] = { value: { linked_item_ids: ['8203'] }, text: '', linked: ['8203'] };

  const office: FakeItem[] = [1, 2, 3].map((n) => ({
    id: String(8300 + n), name: `Office task ${n}`, group: { id: 'o1', title: 'Admin' }, created_at: t(10), updated_at: t(9), assets: [], subitems: [], updates: [],
    cells: { note: { value: `Plain text ${n}`, text: `Plain text ${n}` }, who: { value: { personsAndTeams: [{ id: 11, kind: 'person' }, { id: 13, kind: 'person' }] }, text: 'Avery Pinewood' } },
  }));
  const big: FakeItem[] = Array.from({ length: 230 }, (_, i) => ({
    id: String(9000 + i), name: `Backlog task ${i + 1}`, group: { id: i % 2 ? 'b1' : 'b2', title: i % 2 ? 'Odd' : 'Even' }, created_at: t(200 - (i % 150)), updated_at: t(100), assets: [], subitems: [], updates: [],
    cells: { note: { value: `Backlog note ${i + 1}`, text: `Backlog note ${i + 1}` } },
  }));
  const mk = (id: string, name: string, type: FakeBoard['type'], workspace: FakeBoard['workspace'], columns: FakeBoard['columns'], items: FakeItem[], groups: FakeBoard['groups']): FakeBoard => ({ id, name, type, workspace, items_count: items.length, columns, items, groups });
  const ws = { id: WS_PINEWOOD, name: 'Pinewood Studio' };
  return {
    users,
    boards: {
      [B.projects]: mk(B.projects, 'Projects', 'board', ws, projectCols, [p1, p2, p3, p4], [{ id: 'g1', title: 'Active', color: '#00c875' }, { id: 'g2', title: 'Later', color: '#579bfc' }]),
      [B.visits]: mk(B.visits, 'Visits', 'board', ws, [
        { id: 'name', title: 'Name', type: 'name', settings: {} }, { id: 'when', title: 'When', type: 'date', settings: {} },
        { id: 'project', title: 'Project', type: 'board_relation', settings: { boardIds: [Number(B.projects)] } },
        { id: 'state', title: 'State', type: 'status', settings: status({ '0': 'Booked', '1': 'Held' }, [1]) },
      ], visits, [{ id: 'v1', title: 'Planned', color: '#a25ddc' }]),
      [B.office]: mk(B.office, 'Office', 'board', null, [{ id: 'name', title: 'Name', type: 'name', settings: {} }, { id: 'note', title: 'Note', type: 'text', settings: {} }, { id: 'who', title: 'Who', type: 'people', settings: {} }], office, [{ id: 'o1', title: 'Admin', color: '#fdab3d' }]),
      [B.big]: mk(B.big, 'Big backlog', 'board', null, [{ id: 'name', title: 'Name', type: 'name', settings: {} }, { id: 'note', title: 'Note', type: 'text', settings: {} }], big, [{ id: 'b1', title: 'Odd', color: '#579bfc' }, { id: 'b2', title: 'Even', color: '#a25ddc' }]),
      [B.projectSubs]: mk(B.projectSubs, 'Subitems of Projects', 'sub_items_board', ws, [
        { id: 'name', title: 'Name', type: 'name', settings: {} }, { id: 'status', title: 'Status', type: 'status', settings: status({ '0': 'Working on it', '1': 'Done' }, [1]) },
        { id: 'hours', title: 'Hours', type: 'numbers', settings: {} }, { id: 'who', title: 'Person', type: 'people', settings: {} },
      ], [], []),
    },
  };
}

export function makeMondayFake(opts: { token: string; data?: ReturnType<typeof buildPinewood> }): MondayFake {
  const data = opts.data ?? buildPinewood();
  const boards = data.boards;
  const users = data.users;
  const clock = { now: FAKE_CLOCK_START };
  const sleeps: number[] = [];
  const requests: FakeRequest[] = [];
  let limitedN = 0; let limitedHow: 'http' | 'graphql' = 'graphql'; let limitedRetry: number | null = 5;
  let budget = 10_000_000; let maxQuery = 5_000_000; let windowStart = clock.now; let windowSpent = 0; let totalCharged = 0; let worstWindow = 0;
  let limitedAfter = 0; let dailyLeft: number | null = null; let failing = 0; let fileStatus: number | null = null;
  let cursorGeneration = 0; let expiredUrls = 0; let assetHost: string | null = null;
  const assetIndex = new Map<string, FakeAsset>();

  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
  const gqlError = (code: string, message: string, extra: Record<string, unknown> = {}) => json({ errors: [{ message, extensions: { code, ...extra } }], account_id: 1 });

  /** A file address as monday.com issues it: valid for one hour from now (or already expired, when a test asks). */
  const addressOf = (a: FakeAsset): string => {
    assetIndex.set(a.id, a);
    const exp = expiredUrls > 0 ? (expiredUrls--, clock.now - 1000) : clock.now + 3_600_000;
    return `https://${assetHost ?? FILE_HOST}/${a.id}/${encodeURIComponent(a.name)}?X-Amz-Expires=3600&exp=${exp}`;
  };
  const assetOut = (a: FakeAsset) => ({ id: a.id, name: a.name, public_url: addressOf(a), file_extension: `.${a.name.split('.').pop()}`, file_size: a.body.length });
  const valueOf = (c: { value?: unknown }) => (c.value === undefined || c.value === null ? null : JSON.stringify(c.value));
  const cellOut = (b: FakeBoard, item: FakeItem, col: FakeBoard['columns'][number]) => {
    const c = item.cells[col.id] ?? {};
    return {
      id: col.id, type: col.type, text: c.text ?? (col.type === 'name' ? item.name : ''), value: valueOf(c),
      ...(col.type === 'board_relation' || col.type === 'dependency' ? { linked_item_ids: c.linked ?? [] } : {}),
      ...(col.type === 'mirror' || col.type === 'formula' ? { display_value: c.display ?? null } : {}),
    };
  };
  const itemOut = (b: FakeBoard, item: FakeItem, only: string[] | null, sub: FakeBoard | null): any => ({
    id: item.id, name: item.name, created_at: item.created_at, updated_at: item.updated_at, group: item.group,
    column_values: b.columns.filter((c) => c.type !== 'name' && (!only || only.includes(c.id))).map((c) => cellOut(b, item, c)),
    assets: item.assets.map(assetOut),
    subitems: sub ? item.subitems.map((s) => itemOut(sub, s, only, null)) : [],
  });
  const costOf = (n: number) => 20 + 40 * n;
  const userOut = (id: number | null) => (id === null || !users[id] ? null : { ...users[id]! });

  const cursorFor = (boardId: string, offset: number) => `cur.${cursorGeneration}.${boardId}.${offset}`;

  const transport = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: FakeRequest = { host: url.host, path: url.pathname, authorization: headers['authorization'] ?? null, apiVersion: headers['api-version'] ?? null, headers, op: null };
    requests.push(req);

    if (url.host === FILE_HOST) {
      if (fileStatus) return new Response('gone', { status: fileStatus });
      const [, id] = url.pathname.split('/');
      const a = assetIndex.get(id ?? '');
      const exp = Number(url.searchParams.get('exp') ?? 0);
      if (!a) return new Response('not found', { status: 404 });
      if (exp < clock.now) return new Response('<Error><Code>AccessDenied</Code><Message>Request has expired</Message></Error>', { status: 403 });
      return new Response(new Uint8Array(a.body), { status: 200, headers: { 'content-type': a.type } });
    }
    if (url.host !== 'api.monday.com' || url.pathname !== '/v2') return new Response('unexpected host', { status: 500 });
    if (failing > 0) { failing--; throw new TypeError('fake network failure'); }
    if (req.authorization !== opts.token) return json({ errors: [{ message: 'Not Authenticated', extensions: { code: 'UserUnauthorizedException', status_code: 401 } }] }, 401);
    if (!req.apiVersion) return json({ errors: [{ message: 'API-Version header is required', extensions: { code: 'API_VERSION_REQUIRED', status_code: 400 } }] }, 400);

    const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string; variables?: Record<string, any> };
    const query = body.query ?? '';
    const vars = body.variables ?? {};
    req.op = /^\s*query\s+(\w+)/.exec(query)?.[1] ?? null;

    // The documented-schema allowlist: every word of the query must be a field, argument or type monday.com documents (or one of our own variable and operation names).
    const words = query.replace(/\.\.\./g, ' ').match(/\$?[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
    for (const w of words) {
      if (w.startsWith('$') || w === req.op || ALLOWED.has(w)) continue;
      return gqlError('GRAPHQL_VALIDATION_FAILED', `Cannot query field or argument "${w}"`);
    }

    if (dailyLeft !== null) {
      if (dailyLeft <= 0) return gqlError('DAILY_LIMIT_EXCEEDED', 'Daily limit exceeded', { status_code: 429 });
      dailyLeft--;
    }
    if (limitedN > 0 && limitedAfter > 0) limitedAfter--;
    else if (limitedN > 0) {
      limitedN--;
      const extensions = limitedRetry === null ? {} : { retry_in_seconds: limitedRetry };
      if (limitedHow === 'http') return json({ errors: [{ message: 'Complexity budget exhausted', extensions: { code: 'COMPLEXITY_BUDGET_EXHAUSTED', ...extensions } }] }, 429, limitedRetry === null ? {} : { 'retry-after': String(limitedRetry) });
      return gqlError('COMPLEXITY_BUDGET_EXHAUSTED', 'Complexity budget exhausted, query budget 10000000 is reset in 5 seconds', extensions);
    }

    let data: Record<string, any> = {};
    let cost = 10;
    const wantComplexity = /complexity\s*\{/.test(query);

    switch (req.op) {
      case 'MondayMe': data = { me: { id: '1', name: 'Fake Admin' } }; break;
      case 'MondayBoards': {
        const limit = Number(vars['limit'] ?? 25); const page = Number(vars['page'] ?? 1);
        const all = Object.values(boards);
        data = { boards: all.slice((page - 1) * limit, page * limit).map((b) => ({ id: b.id, name: b.name, type: b.type, items_count: b.items_count, workspace: b.workspace })) };
        cost = costOf(all.length / 4);
        break;
      }
      case 'MondayBoard': {
        const ids: string[] = vars['ids'] ?? [];
        data = { boards: ids.flatMap((id) => (boards[id] ? [{ id, name: boards[id]!.name, type: boards[id]!.type, items_count: boards[id]!.items_count, workspace: boards[id]!.workspace, groups: boards[id]!.groups, columns: boards[id]!.columns.map((c) => ({ id: c.id, title: c.title, type: c.type, settings_str: JSON.stringify(c.settings), archived: c.archived === true })) }] : [])) };
        cost = costOf(ids.length * 3);
        break;
      }
      case 'MondayItemsFirst': case 'MondayItemsNext': case 'MondayEdgesFirst': case 'MondayEdgesNext': {
        const first = req.op.endsWith('First');
        const limit = Number(vars['limit'] ?? 25);
        let board: FakeBoard | undefined; let offset = 0;
        if (first) board = boards[String((vars['board'] ?? [])[0])];
        else {
          const m = /^cur\.(\d+)\.(\d+)\.(\d+)$/.exec(String(vars['cursor']));
          if (!m || Number(m[1]) !== cursorGeneration) return gqlError('InvalidCursor', 'The cursor provided is invalid or has expired');
          board = boards[m[2]!]; offset = Number(m[3]);
        }
        if (!board) return gqlError('ResourceNotFoundException', 'Board not found');
        const slice = board.items.slice(offset, offset + limit);
        const nested = slice.reduce((n, i) => n + i.subitems.length, 0);
        cost = costOf(slice.length + nested);
        const only = req.op.startsWith('Edges') ? (vars['columns'] as string[]) : null;
        const sub = boards[B.projectSubs]!;
        const hasSub = board.columns.some((c) => c.type === 'subtasks');
        const items = slice.map((i) => (only ? { id: i.id, column_values: board!.columns.filter((c) => only.includes(c.id)).map((c) => cellOut(board!, i, c)), subitems: i.subitems.map((s) => ({ id: s.id })) } : itemOut(board!, i, null, /subitems\s*\{/.test(query) && hasSub ? sub : null)));
        const next = offset + limit < board.items.length ? cursorFor(board.id, offset + limit) : null;
        const page = { cursor: next, items };
        data = first ? { boards: [{ items_page: page }] } : { next_items_page: page };
        break;
      }
      case 'MondayUpdates': {
        const ids: string[] = vars['ids'] ?? []; const limit = Number(vars['limit'] ?? 25); const page = Number(vars['page'] ?? 1);
        const find = (id: string): FakeItem | undefined => Object.values(boards).flatMap((b) => b.items.flatMap((i) => [i, ...i.subitems])).find((i) => i.id === id);
        const out = ids.flatMap((id) => {
          const it = find(id);
          if (!it) return [];
          return [{ id, updates: it.updates.slice((page - 1) * limit, page * limit).map((u) => ({ id: u.id, text_body: u.text, created_at: u.created_at, creator: userOut(u.creator), replies: u.replies.map((r) => ({ id: r.id, text_body: r.text, created_at: r.created_at, creator: userOut(r.creator) })), assets: u.assets.map(assetOut) })) }];
        });
        data = { items: out };
        cost = costOf(out.reduce((n, i) => n + i.updates.length, 0) + 1);
        break;
      }
      case 'MondayUsers': data = { users: (vars['ids'] as string[]).flatMap((id) => (users[Number(id)] ? [{ ...users[Number(id)]! }] : [])) }; cost = costOf(2); break;
      case 'MondayAsset': {
        const id = String((vars['ids'] ?? [])[0]);
        const a = assetIndex.get(id);
        data = { assets: a ? [{ id, public_url: addressOf(a) }] : [] };
        break;
      }
      default: return gqlError('GRAPHQL_VALIDATION_FAILED', `Unknown operation ${req.op}`);
    }

    // The budget: a window that resets 60 s after its first call, a ceiling for one query, and the answer says what is left.
    if (clock.now - windowStart >= 60_000) { windowStart = clock.now; windowSpent = 0; }
    if (cost > maxQuery) return gqlError('REQUEST_MAX_COMPLEXITY_EXCEEDED', `Query has complexity of ${cost}, which exceeds max complexity of ${maxQuery}`);
    if (windowSpent + cost > budget) {
      const retry = Math.max(1, Math.ceil((windowStart + 60_000 - clock.now) / 1000));
      return gqlError('COMPLEXITY_BUDGET_EXHAUSTED', `Complexity budget exhausted, reset in ${retry} seconds`, { retry_in_seconds: retry });
    }
    const before = budget - windowSpent;
    windowSpent += cost; totalCharged += cost; worstWindow = Math.max(worstWindow, windowSpent);
    if (wantComplexity) data['complexity'] = { query: cost, before, after: before - cost };
    return json({ data, account_id: 1 });
  }) as typeof fetch;

  return {
    transport, clock, sleeps, requests, token: opts.token, boards, users,
    sleep: async (ms) => { sleeps.push(ms); clock.now += ms; },
    apiCalls: () => requests.filter((r) => r.host === 'api.monday.com'),
    fileCalls: () => requests.filter((r) => r.host === FILE_HOST),
    rateLimitNext: (n, how = 'graphql', retry = 5, after = 0) => { limitedN = n; limitedHow = how; limitedRetry = retry; limitedAfter = after; },
    setBudget: (p) => { budget = p; windowStart = clock.now; windowSpent = 0; },
    setMaxQueryPoints: (p) => { maxQuery = p; },
    setDailyAllowance: (n) => { dailyLeft = n; },
    resetDaily: () => { dailyLeft = null; },
    expireCursors: () => { cursorGeneration++; },
    issueExpiredUrls: (n) => { expiredUrls = n; },
    setAssetHost: (h) => { assetHost = h; },
    setFileStatus: (s) => { fileStatus = s; },
    failNext: (n) => { failing = n; },
    pointsCharged: () => totalCharged,
    maxPointsInWindow: () => worstWindow,
  };
}
