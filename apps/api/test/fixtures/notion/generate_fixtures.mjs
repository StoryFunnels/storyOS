// Ticket #258 - writes the fake Notion workspace in ./pinewood from Notion's PUBLISHED developer documentation (object shapes for databases,
// pages, properties, blocks and rich text; API version 2022-06-28). It is NOT a recording of a live workspace: no integration token existed
// when this was written. All data is the fake "Pinewood" company, never real data. Run: node generate_fixtures.mjs
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = join(dirname(fileURLToPath(import.meta.url)), 'pinewood');
rmSync(OUT, { recursive: true, force: true });
mkdirSync(join(OUT, 'files'), { recursive: true });
const COMBINED = { databases: {}, rows: {}, pages: {}, blocks: {} };
const write = (p, v) => {
  const m = /^(databases|rows|pages|blocks)\/(.+)\.json$/.exec(p);
  if (m) { COMBINED[m[1]][m[2]] = v; return; }
  writeFileSync(join(OUT, p), typeof v === 'string' || Buffer.isBuffer(v) ? v : JSON.stringify(v, null, 2) + '\n');
};

const uid = (kind, n) => `${kind}${String(n).padStart(7, '0')}-0000-4000-8000-${String(n).padStart(12, '0')}`.replace(/^[^0-9a-f]/, 'a');
const DB_CLIENTS = 'db000001-0000-4000-8000-000000000001'.replace('db', 'dc');
const DB_PROJECTS = 'dc000002-0000-4000-8000-000000000002';
const T = '2026-03-01T09:00:00.000Z';
const E = '2026-03-02T10:30:00.000Z';

const rt = (text, ann = {}, href = null) => ({ type: 'text', text: { content: text, link: href ? { url: href } : null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: 'default', ...ann }, plain_text: text, href });
const FILE_HOST = 'https://prod-files-secure.s3.us-west-2.amazonaws.com/pinewood-ws';
const signed = (name) => `${FILE_HOST}/${name}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600&X-Amz-Signature=fake`;

// ---- files the file host serves (a 1x1 PNG, a tiny PDF) ----
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==', 'base64');
write('files/logo.png', PNG);
write('files/site-photo.png', Buffer.concat([PNG, Buffer.from('')]));
write('files/handbook.pdf', '%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n');

// ---- property schemas (Retrieve a database: `properties` keyed by name) ----
const opt = (name, color) => ({ id: `o-${name}`, name, color });
const clientsProps = {
  Name: { id: 'title', name: 'Name', type: 'title', title: {} },
  Industry: { id: 'p-industry', name: 'Industry', type: 'select', select: { options: [opt('Timber', 'green'), opt('Hospitality', 'orange'), opt('Retail', 'yellow')] } },
  Tier: { id: 'p-tier', name: 'Tier', type: 'status', status: { options: [opt('Prospect', 'gray'), opt('Active', 'green'), opt('Churned', 'red')], groups: [] } },
  Tags: { id: 'p-tags', name: 'Tags', type: 'multi_select', multi_select: { options: [opt('Priority', 'red'), opt('Local', 'blue'), opt('Export', 'purple')] } },
  Website: { id: 'p-web', name: 'Website', type: 'url', url: {} },
  'Contact Email': { id: 'p-mail', name: 'Contact Email', type: 'email', email: {} },
  Phone: { id: 'p-phone', name: 'Phone', type: 'phone_number', phone_number: {} },
  Since: { id: 'p-since', name: 'Since', type: 'date', date: {} },
  Active: { id: 'p-active', name: 'Active', type: 'checkbox', checkbox: {} },
  Notes: { id: 'p-notes', name: 'Notes', type: 'rich_text', rich_text: {} },
  'Account Owner': { id: 'p-owner', name: 'Account Owner', type: 'people', people: {} },
  Projects: { id: 'p-projects', name: 'Projects', type: 'relation', relation: { database_id: DB_PROJECTS, type: 'dual_property', dual_property: { synced_property_name: 'Client', synced_property_id: 'p-client' } } },
  Logo: { id: 'p-logo', name: 'Logo', type: 'files', files: {} },
  Revenue: { id: 'p-rev', name: 'Revenue', type: 'number', number: { format: 'dollar' } },
  'Total Budget': { id: 'p-total', name: 'Total Budget', type: 'rollup', rollup: { rollup_property_name: 'Budget', relation_property_name: 'Projects', function: 'sum' } },
  Label: { id: 'p-label', name: 'Label', type: 'formula', formula: { expression: 'prop("Name") + " (" + prop("Industry") + ")"' } },
  Created: { id: 'p-created', name: 'Created', type: 'created_time', created_time: {} },
  Edited: { id: 'p-edited', name: 'Edited', type: 'last_edited_time', last_edited_time: {} },
  Code: { id: 'p-code', name: 'Code', type: 'unique_id', unique_id: { prefix: 'CL' } },
  'Created By': { id: 'p-cby', name: 'Created By', type: 'created_by', created_by: {} },
};
const projectsProps = {
  Name: { id: 'title', name: 'Name', type: 'title', title: {} },
  Client: { id: 'p-client', name: 'Client', type: 'relation', relation: { database_id: DB_CLIENTS, type: 'dual_property', dual_property: { synced_property_name: 'Projects', synced_property_id: 'p-projects' } } },
  Status: { id: 'p-status', name: 'Status', type: 'status', status: { options: [opt('Not started', 'gray'), opt('In progress', 'blue'), opt('Done', 'green')], groups: [] } },
  Due: { id: 'p-due', name: 'Due', type: 'date', date: {} },
  Budget: { id: 'p-budget', name: 'Budget', type: 'number', number: { format: 'number' } },
  Related: { id: 'p-related', name: 'Related', type: 'relation', relation: { database_id: DB_PROJECTS, type: 'single_property', single_property: {} } },
};
const dbObject = (id, title, properties) => ({ object: 'database', id, title: [rt(title)], properties, parent: { type: 'page_id', page_id: 'a0000000-0000-4000-8000-0000000000aa' }, archived: false, url: `https://www.notion.so/${id.replace(/-/g, '')}`, created_time: T, last_edited_time: E });
write(`databases/${DB_CLIENTS}.json`, dbObject(DB_CLIENTS, 'Clients', clientsProps));
write(`databases/${DB_PROJECTS}.json`, dbObject(DB_PROJECTS, 'Projects', projectsProps));

// ---- projects: 34 rows ----
const N_PROJECTS = 34;
const projectId = (i) => `ac${String(i).padStart(6, '0')}-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
const clientId = (i) => `cc${String(i).padStart(6, '0')}-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
const clientOf = (i) => (i <= 20 ? 1 : i <= 30 ? 2 : 3);
const prop = (id, type, value) => ({ id, type, [type]: value });
const projects = [];
for (let i = 1; i <= N_PROJECTS; i++) {
  const name = i === 1 ? 'Riverside Lodge refit' : i === 2 ? 'Cedar Hall roof' : i === 3 ? 'Harbour deck' : i === 4 ? 'Mill Street shopfront' : `Pinewood project ${String(i).padStart(2, '0')}`;
  const related = i === 1 ? Array.from({ length: 30 }, (_, k) => ({ id: projectId(k + 2 > N_PROJECTS ? 2 : k + 2) })).slice(0, 30) : i === 2 ? [{ id: projectId(1) }] : [];
  projects.push({
    object: 'page', id: projectId(i), created_time: T, last_edited_time: E, archived: false, url: `https://www.notion.so/${projectId(i).replace(/-/g, '')}`,
    parent: { type: 'database_id', database_id: DB_PROJECTS },
    properties: {
      Name: prop('title', 'title', [rt(name)]),
      Client: prop('p-client', 'relation', [{ id: clientId(clientOf(i)) }]),
      Status: prop('p-status', 'status', i % 3 === 0 ? { id: 'x', name: 'Done', color: 'green' } : i % 3 === 1 ? { id: 'y', name: 'In progress', color: 'blue' } : null),
      Due: prop('p-due', 'date', i <= 4 ? { start: `2026-0${i + 3}-15T14:00:00.000+00:00`, end: i === 1 ? '2026-06-30T17:00:00.000+00:00' : null, time_zone: null } : null),
      Budget: prop('p-budget', 'number', i * 1000),
      Related: prop('p-related', 'relation', related),
    },
  });
}
write(`rows/${DB_PROJECTS}.json`, projects);
const projectsOf = (c) => projects.filter((_, k) => clientOf(k + 1) === c);

// ---- clients: 3 rows ----
const clients = [
  { n: 'Riverside Lodge', ind: 'Hospitality', tier: 'Active', tags: ['Priority', 'Local'], mail: 'orders@riverside.example.com', owner: 'avery@example.com', logo: true },
  { n: 'Cedar & Sons', ind: 'Timber', tier: 'Prospect', tags: [], mail: 'hello@cedar.example.com', owner: 'jo@example.net', logo: false },
  { n: 'Harbour Retail', ind: 'Retail', tier: 'Active', tags: ['Export'], mail: null, owner: null, logo: false },
].map((c, k) => {
  const rel = projectsOf(k + 1);
  const budget = rel.reduce((s, p) => s + p.properties.Budget.number, 0);
  return {
    object: 'page', id: clientId(k + 1), created_time: T, last_edited_time: E, archived: false, url: `https://www.notion.so/${clientId(k + 1).replace(/-/g, '')}`,
    parent: { type: 'database_id', database_id: DB_CLIENTS },
    properties: {
      Name: prop('title', 'title', [rt(c.n)]),
      Industry: prop('p-industry', 'select', { id: 'i', name: c.ind, color: 'green' }),
      Tier: prop('p-tier', 'status', { id: 't', name: c.tier, color: 'green' }),
      Tags: prop('p-tags', 'multi_select', c.tags.map((t) => ({ id: t, name: t, color: 'red' }))),
      Website: prop('p-web', 'url', k === 0 ? 'https://riverside.example.com' : null),
      'Contact Email': prop('p-mail', 'email', c.mail),
      Phone: prop('p-phone', 'phone_number', k === 0 ? '+44 20 7946 0000' : null),
      Since: prop('p-since', 'date', { start: `2024-0${k + 2}-01`, end: null, time_zone: null }),
      Active: prop('p-active', 'checkbox', k !== 1),
      Notes: prop('p-notes', 'rich_text', k === 0 ? [rt('Long-standing '), rt('account', { bold: true }), rt('; renews in spring.')] : []),
      'Account Owner': prop('p-owner', 'people', c.owner ? [{ object: 'user', id: `u-${k}`, name: k === 0 ? 'Avery Hart' : 'Jo Outsider', type: 'person', person: { email: c.owner } }] : []),
      Projects: prop('p-projects', 'relation', rel.slice(0, 25).map((p) => ({ id: p.id }))),
      Logo: prop('p-logo', 'files', c.logo ? [{ name: 'logo.png', type: 'file', file: { url: signed('logo.png'), expiry_time: '2026-03-01T10:00:00.000Z' } }, { name: 'brand-guide', type: 'external', external: { url: 'https://assets.example.org/brand-guide.pdf' } }] : []),
      Revenue: prop('p-rev', 'number', 12000 * (k + 1)),
      'Total Budget': prop('p-total', 'rollup', { type: 'number', number: budget, function: 'sum' }),
      Label: prop('p-label', 'formula', { type: 'string', string: `${c.n} (${c.ind})` }),
      Created: prop('p-created', 'created_time', T),
      Edited: prop('p-edited', 'last_edited_time', E),
      Code: prop('p-code', 'unique_id', { prefix: 'CL', number: k + 1 }),
      'Created By': prop('p-cby', 'created_by', { object: 'user', id: 'u-bot' }),
    },
    _projectCount: rel.length,
  };
});
// A relation longer than 25 carries has_more (Notion sends at most 25 inline).
clients[0].properties.Projects.has_more = projectsOf(1).length > 25;
for (const c of clients) delete c._projectCount;
write(`rows/${DB_CLIENTS}.json`, clients);
// Project 1's "Related" links 30 pages: only 25 inline, has_more true.
projects[0].properties.Related.relation = projects[0].properties.Related.relation.slice(0, 25);
projects[0].properties.Related.has_more = true;
write(`rows/${DB_PROJECTS}.json`, projects);
// The full relation list the property-item endpoint returns for project 1.
write('relation-items.json', { [`${projectId(1)}.p-related`]: Array.from({ length: 30 }, (_, k) => projectId(k + 2)) , [`${clientId(1)}.p-projects`]: projectsOf(1).map((p) => p.id) });

// ---- blocks ----
let b = 0;
const bid = () => `b${String(++b).padStart(7, '0')}-0000-4000-8000-${String(b).padStart(12, '0')}`;
const block = (type, data, extra = {}) => ({ object: 'block', id: bid(), type, has_children: false, archived: false, created_time: T, last_edited_time: E, [type]: data, ...extra });
const para = (...r) => block('paragraph', { rich_text: r, color: 'default' });
const children = {}; // parent id -> blocks
const withKids = (blk, kids) => { blk.has_children = true; children[blk.id] = kids; return blk; };

// Riverside Lodge's body: headings, lists, links, a table, an image, a pdf, an expired-style image is injected by tests; plus unmapped blocks.
const lodgeBody = [
  block('heading_1', { rich_text: [rt('Account overview')], is_toggleable: false, color: 'default' }),
  para(rt('Riverside Lodge has been with Pinewood since 2024. See the '), rt('site plan', {}, 'https://plans.example.com/riverside'), rt(' and the '), rt('contract', { italic: true, underline: true }), rt('.')),
  block('heading_2', { rich_text: [rt('Scope')], is_toggleable: true, color: 'default' }),
  withKids(block('bulleted_list_item', { rich_text: [rt('Refit the lodge dining hall')], color: 'default' }), [block('bulleted_list_item', { rich_text: [rt('Oak flooring, 120 m'), rt('2', { code: true })], color: 'default' })]),
  block('numbered_list_item', { rich_text: [rt('Survey')], color: 'default' }),
  block('numbered_list_item', { rich_text: [rt('Quote')], color: 'default' }),
  block('to_do', { rich_text: [rt('Confirm the delivery window')], checked: true, color: 'default' }),
  block('to_do', { rich_text: [rt('Send the final invoice')], checked: false, color: 'default' }),
  withKids(block('toggle', { rich_text: [rt('Access notes')], color: 'default' }), [para(rt('Use the side gate after 8am.'))]),
  block('quote', { rich_text: [rt('Measure twice, cut once.')], color: 'default' }),
  block('callout', { rich_text: [rt('Payment terms are net 30.', { bold: true })], icon: { type: 'emoji', emoji: '💡' }, color: 'yellow_background' }),
  block('code', { rich_text: [rt('SELECT * FROM jobs;')], language: 'sql', caption: [] }),
  block('divider', {}),
  block('image', { type: 'file', file: { url: signed('site-photo.png'), expiry_time: '2026-03-01T10:00:00.000Z' }, caption: [rt('The dining hall')] }),
  block('image', { type: 'external', external: { url: 'https://images.example.org/chart.png' }, caption: [rt('Quarterly chart')] }),
  block('pdf', { type: 'file', file: { url: signed('handbook.pdf'), expiry_time: '2026-03-01T10:00:00.000Z' }, caption: [rt('Handbook')] }),
  block('bookmark', { url: 'https://riverside.example.com/news', caption: [rt('Riverside news')] }),
  block('equation', { expression: 'E = mc^2' }),
  withKids(block('table', { table_width: 2, has_column_header: true, has_row_header: false }), [
    block('table_row', { cells: [[rt('Item')], [rt('Cost')]] }),
    block('table_row', { cells: [[rt('Oak')], [rt('£4,000')]] }),
  ]),
  withKids(block('column_list', {}), [
    withKids(block('column', {}), [para(rt('Left column text'))]),
    withKids(block('column', {}), [para(rt('Right column text'))]),
  ]),
  // blocks with NO equivalent: they must be dropped AND reported
  block('table_of_contents', { color: 'default' }),
  block('child_database', { title: 'Embedded tasks' }),
  block('link_to_page', { type: 'page_id', page_id: projectId(1) }),
  block('breadcrumb', {}),
  block('some_future_block_type', { note: 'a type this importer has never seen' }),
];
const synced = block('synced_block', { synced_from: null });
withKids(synced, [para(rt('Shared footer: Pinewood Ltd, registered in England.'))]);
lodgeBody.push(synced);
lodgeBody.push(block('synced_block', { synced_from: { type: 'block_id', block_id: synced.id } }));
children[clientId(1)] = lodgeBody;
children[clientId(2)] = [para(rt('Cedar & Sons: a prospect. No work booked yet.'))];
children[clientId(3)] = [];
for (let i = 1; i <= N_PROJECTS; i++) children[projectId(i)] = i === 1 ? [para(rt('Refit of the dining hall.')), block('child_page', { title: 'A page inside a row' })] : [];

// ---- standalone page tree ----
const HB = 'a1000000-0000-4000-8000-000000000001';
const ONB = 'a1000000-0000-4000-8000-000000000002';
const POL = 'a1000000-0000-4000-8000-000000000003';
const HOL = 'a1000000-0000-4000-8000-000000000004';
const pageObj = (id, title, parent) => ({ object: 'page', id, created_time: T, last_edited_time: E, archived: false, url: `https://www.notion.so/${title.replace(/\W+/g, '-')}-${id.replace(/-/g, '')}`, parent, properties: { title: prop('title', 'title', [rt(title)]) } });
write(`pages/${HB}.json`, pageObj(HB, 'Pinewood Handbook', { type: 'workspace', workspace: true }));
write(`pages/${ONB}.json`, pageObj(ONB, 'Onboarding', { type: 'page_id', page_id: HB }));
write(`pages/${POL}.json`, pageObj(POL, 'Policies', { type: 'page_id', page_id: HB }));
write(`pages/${HOL}.json`, pageObj(HOL, 'Holidays', { type: 'page_id', page_id: POL }));
write(`pages/a0000000-0000-4000-8000-0000000000aa.json`, pageObj('a0000000-0000-4000-8000-0000000000aa', 'Pinewood HQ', { type: 'workspace', workspace: true }));
children[HB] = [
  block('heading_1', { rich_text: [rt('Welcome to Pinewood')], is_toggleable: false, color: 'default' }),
  para(rt('This handbook covers how we work.')),
  block('child_page', { title: 'Onboarding' }, { id: ONB }),
  block('child_page', { title: 'Policies' }, { id: POL }),
  block('table_of_contents', { color: 'default' }),
];
children[ONB] = [block('heading_2', { rich_text: [rt('Your first week')], is_toggleable: false, color: 'default' }), block('numbered_list_item', { rich_text: [rt('Meet the team')], color: 'default' })];
children[POL] = [para(rt('Our policies.')), block('child_page', { title: 'Holidays' }, { id: HOL })];
children[HOL] = [para(rt('25 days a year, plus bank holidays.'))];
children['a0000000-0000-4000-8000-0000000000aa'] = [];
for (const [pid, kids] of Object.entries(children)) write(`blocks/${pid}.json`, kids);
write('users-me.json', { object: 'user', id: 'u-bot', type: 'bot', name: 'StoryOS import', bot: { owner: { type: 'workspace', workspace: true }, workspace_name: 'Pinewood' } });
for (const [kind, all] of Object.entries(COMBINED)) writeFileSync(join(OUT, `${kind}.json`), JSON.stringify(all, null, 1) + '\n');
console.log('wrote', OUT);
