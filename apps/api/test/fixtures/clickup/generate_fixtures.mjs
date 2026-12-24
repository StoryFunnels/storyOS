#!/usr/bin/env node
/**
 * Ticket #1504 - writes the fake "Pinewood Builders" ClickUp workspace the importer's tests run against.
 *
 * HAND-WRITTEN FROM CLICKUP'S PUBLISHED API DOCUMENTATION (developer.clickup.com), NOT RECORDED. Every name, person and number is invented.
 * Deterministic: running it twice writes the same files.   node generate_fixtures.mjs
 *
 * Shape of the workspace (the numbers the tests rely on are in the comment above each list):
 *   team 9001 "Pinewood Builders"
 *     space 1001 "Pinewood Projects"
 *       folder 2001 "Active Jobs": list 3001 "Kitchen & Bath Jobs" (112 tasks: 100 + a second page, 12 subtasks, closed tasks, every custom
 *                                   field type), list 3002 "Site Visits" (20 tasks)
 *       (no folder)               : list 3003 "Backlog" (12 tasks; links into 3001; one subtask whose parent is not imported)
 *     space 1002 "Pinewood Office"
 *       (no folder)               : list 3004 "Office Admin" (16 tasks; dependencies; one task with 30 comments)
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = dirname(fileURLToPath(import.meta.url)) + '/pinewood';
const write = (name, value) => { mkdirSync(dirname(join(OUT, name)), { recursive: true }); writeFileSync(join(OUT, name), JSON.stringify(value) + '\n'); };

const T0 = Date.UTC(2026, 0, 5, 9, 0, 0); // a Monday
const DAY = 86_400_000;
const AVERY = { id: 501, username: 'Avery Pine', email: 'avery@example.com' };
const SAM = { id: 502, username: 'Sam Example', email: 'sam.example@example.com' };
const people = [AVERY, SAM];
const STATUSES = [
  { status: 'to do', type: 'open', orderindex: 0, color: '#d3d3d3' },
  { status: 'site visit', type: 'custom', orderindex: 1, color: '#4194f6' },
  { status: 'in progress', type: 'custom', orderindex: 2, color: '#f9d900' },
  { status: 'on hold', type: 'custom', orderindex: 3, color: '#ff7800' },
  { status: 'complete', type: 'done', orderindex: 4, color: '#6bc950' },
  { status: 'closed', type: 'closed', orderindex: 5, color: '#008844' },
];
const SIMPLE = [STATUSES[0], STATUSES[2], STATUSES[4]].map((s, i) => ({ ...s, orderindex: i }));
const ms = (n) => String(n);
const taskId = (list, n) => `86${list - 3000}a${String(n).padStart(4, '0')}`; // 861a0001 ...
const WORDS = ['Kitchen refit', 'Bathroom remodel', 'Roof repair', 'Deck build', 'Window install', 'Floor sanding', 'Extension survey', 'Garage conversion'];
const STREETS = ['Mill Lane', 'Quarry Hill', 'Alder Row', 'Birch Close', 'Fern Gully', 'Oak Rise'];
const title = (i) => `${WORDS[i % WORDS.length]} ${STREETS[(i * 3) % STREETS.length]} ${i + 1}`;

const fieldIds = {
  code: 'cf_code', notes: 'cf_notes', sqm: 'cf_sqm', quote: 'cf_quote', trade: 'cf_trade', materials: 'cf_materials', siteDate: 'cf_site_date',
  permit: 'cf_permit', spec: 'cf_spec', email: 'cf_email', phone: 'cf_phone', score: 'cf_score', lead: 'cf_lead', address: 'cf_address',
  drawings: 'cf_drawings', related: 'cf_related', visits: 'cf_visits', margin: 'cf_margin', roll: 'cf_rollup', progress: 'cf_progress',
  auto: 'cf_auto_progress', button: 'cf_button', votes: 'cf_votes', ctype: 'cf_custom_type', widget: 'cf_future_widget',
};
const TRADES = [
  { id: 'opt_trade_0', name: 'Carpentry', orderindex: 0, color: '#2ecd6f' },
  { id: 'opt_trade_1', name: 'Plumbing', orderindex: 1, color: '#0231e8' },
  { id: 'opt_trade_2', name: 'Electrical', orderindex: 2, color: '#f9d900' },
  { id: 'opt_trade_3', name: 'Roofing', orderindex: 3, color: '#e50000' },
];
const MATERIALS = [
  { id: 'opt_mat_0', label: 'Oak', color: '#b5651d' },
  { id: 'opt_mat_1', label: 'Slate', color: '#667684' },
  { id: 'opt_mat_2', label: 'Copper', color: '#ff7800' },
];
const fieldDefs3001 = [
  { id: fieldIds.code, name: 'Job code', type: 'short_text', type_config: {} },
  { id: fieldIds.notes, name: 'Site notes', type: 'text', type_config: {} },
  { id: fieldIds.sqm, name: 'Square metres', type: 'number', type_config: { precision: 1 } },
  { id: fieldIds.quote, name: 'Quote', type: 'currency', type_config: { currency_type: 'USD', precision: 2 } },
  { id: fieldIds.trade, name: 'Trade', type: 'drop_down', type_config: { options: TRADES } },
  { id: fieldIds.materials, name: 'Materials', type: 'labels', type_config: { options: MATERIALS } },
  { id: fieldIds.siteDate, name: 'Site date', type: 'date', type_config: {} },
  { id: fieldIds.permit, name: 'Permit approved', type: 'checkbox', type_config: {} },
  { id: fieldIds.spec, name: 'Spec link', type: 'url', type_config: {} },
  { id: fieldIds.email, name: 'Client email', type: 'email', type_config: {} },
  { id: fieldIds.phone, name: 'Client phone', type: 'phone', type_config: {} },
  { id: fieldIds.score, name: 'Client rating', type: 'emoji', type_config: { count: 5, code_point: '2b50' } },
  { id: fieldIds.lead, name: 'Site lead', type: 'users', type_config: {} },
  { id: fieldIds.address, name: 'Site address', type: 'location', type_config: {} },
  { id: fieldIds.drawings, name: 'Drawings', type: 'attachment', type_config: {} },
  { id: fieldIds.related, name: 'Related jobs', type: 'tasks', type_config: {} },
  { id: fieldIds.visits, name: 'Visits', type: 'list_relationship', type_config: { subcategory_id: '3002' } },
  { id: fieldIds.margin, name: 'Margin label', type: 'formula', type_config: {} },
  { id: fieldIds.roll, name: 'Visit count', type: 'rollup', type_config: {} },
  { id: fieldIds.progress, name: 'Progress', type: 'manual_progress', type_config: {} },
  { id: fieldIds.auto, name: 'Auto progress', type: 'automatic_progress', type_config: {} },
  { id: fieldIds.button, name: 'Open ticket', type: 'button', type_config: {} },
  { id: fieldIds.votes, name: 'Votes', type: 'voting', type_config: {} },
  { id: fieldIds.ctype, name: 'Job type', type: 'custom_type', type_config: {} },
  { id: fieldIds.widget, name: 'Future widget', type: 'quantum_gauge', type_config: {} },
];
const fieldDefs3002 = [
  { id: 'cf_visit_code', name: 'Visit code', type: 'short_text', type_config: {} },
  { id: 'cf_visit_type', name: 'Visit type', type: 'drop_down', type_config: { options: [
    { id: 'opt_vt_0', name: 'Survey', orderindex: 0, color: '#0231e8' }, { id: 'opt_vt_1', name: 'Snagging', orderindex: 1, color: '#e50000' } ] } },
];
const fieldDefs3003 = [];
const fieldDefs3004 = [{ id: 'cf_cost_centre', name: 'Cost centre', type: 'short_text', type_config: {} }];

const attach = (task, n, name, ext, size) => ({ id: `att_${task}_${n}`, title: name, extension: ext, size, url: `https://attachments.clickup.com/${task}/${name}.${ext}` });

const STATUS_PATTERN = [0, 1, 2, 2, 4, 5, 3, 2, 1, 0, 4, 2]; // which of the list's statuses task i has, so every status and both finished types appear
function baseTask(list, i, statuses, extra = {}) {
  const id = taskId(list, i + 1);
  const st = statuses[STATUS_PATTERN[i % 12] % statuses.length];
  const created = T0 + i * 3600_000 * 7;
  const done = st.type === 'done' || st.type === 'closed';
  return {
    id, name: title(i), url: `https://app.clickup.com/t/${id}`,
    status: { status: st.status, type: st.type, color: st.color, orderindex: st.orderindex },
    priority: i % 4 === 3 ? null : { priority: ['urgent', 'high', 'normal', 'low'][i % 4] },
    assignees: i % 5 === 0 ? [AVERY] : i % 7 === 0 ? [AVERY, SAM] : i % 11 === 0 ? [SAM] : [],
    tags: i % 6 === 0 ? [{ name: 'Rush', tag_bg: '#e50000' }] : i % 9 === 0 ? [{ name: 'Rush', tag_bg: '#e50000' }, { name: 'Warranty', tag_bg: '#2ecd6f' }] : [],
    markdown_description: i % 4 === 0 ? `Scope for **${title(i)}**.\n\n- strip out\n- first fix\n- second fix` : '',
    start_date: i % 3 === 0 ? ms(created + DAY) : null,
    due_date: i % 2 === 0 ? ms(created + (5 + (i % 20)) * DAY) : null,
    due_date_time: i % 10 === 0,
    date_created: ms(created), date_updated: ms(created + DAY * (1 + (i % 3))), date_closed: done ? ms(created + 4 * DAY) : null,
    time_estimate: i % 5 === 0 ? 7_200_000 * (1 + (i % 3)) : null, time_spent: i % 8 === 0 ? 3_600_000 * 3 : null,
    points: i % 6 === 1 ? 3 : null,
    parent: null, linked_tasks: [], dependencies: [], checklists: [], attachments: [], custom_fields: [],
    ...extra,
  };
}

/** The comments of a task, newest first (as ClickUp answers). */
const comments = {};
function addComments(taskIdv, n, seed) {
  const rows = [];
  for (let k = 0; k < n; k++) {
    const who = people[(seed + k) % 2];
    rows.push({ id: `${taskIdv}_c${k + 1}`, comment_text: `Note ${k + 1} on ${taskIdv}: ${['Measured twice.', 'Client wants the oak.', 'Waiting on the permit.', 'Delivered to site.'][(seed + k) % 4]}`, user: { id: who.id, username: who.username, email: who.email }, date: ms(T0 + (seed * 11 + k) * 3600_000) });
  }
  rows.sort((a, b) => Number(b.date) - Number(a.date));
  if (rows.length) comments[taskIdv] = rows;
}

// ───── list 3001: 112 tasks, ids 861a0001..861a0112; the last 12 are subtasks of the first 12 ─────
const L1 = [];
for (let i = 0; i < 112; i++) {
  const sub = i >= 100;
  const cf = [
    { id: fieldIds.code, value: `JC-${String(i + 1).padStart(4, '0')}` },
    ...(i % 3 === 0 ? [{ id: fieldIds.notes, value: `Access via the side gate. Dog on site (${i + 1}).` }] : []),
    { id: fieldIds.sqm, value: String(12 + i * 0.5) },
    ...(i % 2 === 0 ? [{ id: fieldIds.quote, value: String(1000 + i * 125) }] : []),
    ...(i % 4 !== 3 ? [{ id: fieldIds.trade, value: i % 4 }] : []),
    ...(i % 5 === 0 ? [{ id: fieldIds.materials, value: ['opt_mat_0', 'opt_mat_2'] }] : i % 5 === 1 ? [{ id: fieldIds.materials, value: ['opt_mat_1'] }] : []),
    ...(i % 6 === 0 ? [{ id: fieldIds.siteDate, value: ms(T0 + (i + 3) * DAY) }] : []),
    { id: fieldIds.permit, value: i % 2 === 0 },
    ...(i % 7 === 0 ? [{ id: fieldIds.spec, value: `https://specs.example.com/jobs/${i + 1}` }] : []),
    ...(i % 7 === 1 ? [{ id: fieldIds.email, value: `client${i}@example.com` }] : []),
    ...(i % 7 === 2 ? [{ id: fieldIds.phone, value: `+1 555 01${String(i).padStart(2, '0')}` }] : []),
    ...(i % 4 === 1 ? [{ id: fieldIds.score, value: String(1 + (i % 5)) }] : []),
    ...(i % 9 === 0 ? [{ id: fieldIds.lead, value: [AVERY] }] : i % 13 === 0 ? [{ id: fieldIds.lead, value: [SAM] }] : []),
    ...(i % 8 === 0 ? [{ id: fieldIds.address, value: { formatted_address: `${i + 1} ${STREETS[i % 6]}, Pinewood`, location: { lat: 40.1, lng: -105.2 } } }] : []),
    ...(i % 10 === 0 ? [{ id: fieldIds.margin, value: `${15 + (i % 10)}% margin` }] : []),
    ...(i % 10 === 0 ? [{ id: fieldIds.roll, value: String(i % 4) }] : []),
    ...(i % 4 === 0 ? [{ id: fieldIds.progress, value: { current: String(i % 100) } }] : []),
    ...(i % 4 === 2 ? [{ id: fieldIds.auto, value: { percent_complete: 0.25 } }] : []),
    ...(i % 15 === 0 ? [{ id: fieldIds.widget, value: 'beta' }] : []),
  ];
  L1.push(baseTask(3001, i, STATUSES, {
    custom_fields: cf,
    ...(sub ? { parent: taskId(3001, i - 99) } : {}),
  }));
}
// every field type's value shapes that need a link target, set below once all ids exist
L1[0].checklists = [{ id: 'chk1', name: 'Handover', items: [{ id: 'ci1', name: 'Final clean', resolved: true }, { id: 'ci2', name: 'Snag list signed', resolved: false }, { id: 'ci3', name: 'Keys returned', resolved: false, children: [{ id: 'ci4', name: 'Garage remote', resolved: true }] }] }];
L1[4].checklists = [{ id: 'chk2', name: 'Permits', items: [{ id: 'ci5', name: 'Building permit', resolved: true }] }];
// a status the list never declared (a task moved from a renamed status): added as an option when it is met
L1[7].status = { status: 'legacy review', type: 'custom', color: '#7c4dff', orderindex: 9 };
// links: same list, and across lists
L1[1].linked_tasks = [{ task_id: taskId(3001, 2), link_id: taskId(3001, 6), date_created: ms(T0) }, { task_id: taskId(3001, 2), link_id: taskId(3003, 1), date_created: ms(T0) }];
L1[1].id === taskId(3001, 2) || (() => { throw new Error('id drift'); })();
L1[5].linked_tasks = [{ task_id: taskId(3001, 2), link_id: taskId(3001, 6), date_created: ms(T0) }];
L1[2].dependencies = [{ task_id: taskId(3001, 3), depends_on: taskId(3001, 4), type: 1 }]; // 3 is blocked by 4
L1[3].dependencies = [{ task_id: taskId(3001, 3), depends_on: taskId(3001, 4), type: 1 }, { task_id: taskId(3001, 9), depends_on: taskId(3001, 4), type: 0 }]; // the reverse side shows as waiting-on-me: not ours
// custom relationship fields
L1[10].custom_fields.push({ id: fieldIds.related, value: [{ id: taskId(3001, 12), name: title(11) }, { id: taskId(3001, 13), name: title(12) }] });
L1[12].custom_fields.push({ id: fieldIds.related, value: [{ id: taskId(3001, 11), name: title(10) }] });
L1[14].custom_fields.push({ id: fieldIds.visits, value: [{ id: taskId(3002, 1), name: title(0) }, { id: taskId(3002, 2), name: title(1) }] });
// attachments: a pdf and a png on a task, a markdown note on another, and files in the "Drawings" field
L1[0].attachments = [attach(L1[0].id, 1, 'sample', 'pdf', 642), attach(L1[0].id, 2, 'sample', 'png', 1796)];
L1[3].attachments = [attach(L1[3].id, 1, 'notes', 'md', 40)];
L1[16].custom_fields.push({ id: fieldIds.drawings, value: [attach(L1[16].id, 1, 'sample', 'png', 1796)] });
// comments
for (let i = 0; i < 112; i += 4) addComments(L1[i].id, 1 + (i % 3), i);

// ───── list 3002: 20 tasks, ids 862a0001.. ─────
const L2 = [];
for (let i = 0; i < 20; i++) {
  L2.push(baseTask(3002, i, SIMPLE, { custom_fields: [{ id: 'cf_visit_code', value: `SV-${i + 1}` }, ...(i % 3 !== 2 ? [{ id: 'cf_visit_type', value: i % 2 }] : [])] }));
}
for (let i = 0; i < 20; i += 5) addComments(L2[i].id, 2, i);

// ───── list 3003: 12 tasks, ids 863a0001.. (no folder) ─────
const L3 = [];
for (let i = 0; i < 12; i++) L3.push(baseTask(3003, i, SIMPLE, {}));
L3[0].linked_tasks = [{ task_id: taskId(3001, 2), link_id: taskId(3003, 1), date_created: ms(T0) }];
L3[5].parent = '86zzzz9999'; // its parent is not in anything that is imported
L3[6].name = '  '; // an empty title
L3[7].markdown_description = 'Plain note with a [link](https://example.com).';
for (let i = 0; i < 12; i += 6) addComments(L3[i].id, 1, i);

// ───── list 3004: 16 tasks, ids 864a0001.. (space 1002, no folder) ─────
const L4 = [];
for (let i = 0; i < 16; i++) L4.push(baseTask(3004, i, SIMPLE, { custom_fields: [{ id: 'cf_cost_centre', value: `CC-${100 + i}` }] }));
L4[2].dependencies = [{ task_id: taskId(3004, 3), depends_on: taskId(3004, 5), type: 1 }];
L4[4].dependencies = [{ task_id: taskId(3004, 3), depends_on: taskId(3004, 5), type: 1 }];
L4[1].parent = taskId(3004, 1);
L4[0].tags = [{ name: 'rush', tag_bg: '#e50000' }]; // a tag whose case differs from "Rush" elsewhere
addComments(L4[0].id, 30, 3); // 30 comments: more than one comments page (ClickUp answers 25 at a time)
addComments(L4[1].id, 1, 1);

// ───── hierarchy ─────
const listInfo = (id, name, statuses, count) => ({ id: String(id), name, task_count: count, statuses });
const LISTS = {
  3001: listInfo(3001, 'Kitchen & Bath Jobs', STATUSES, L1.length),
  3002: listInfo(3002, 'Site Visits', SIMPLE, L2.length),
  3003: listInfo(3003, 'Backlog', SIMPLE, L3.length),
  3004: listInfo(3004, 'Office Admin', SIMPLE, L4.length),
};

write('team.json', { teams: [{ id: '9001', name: 'Pinewood Builders', color: '#536cfe', members: [] }] });
write('spaces-9001.json', { spaces: [{ id: '1001', name: 'Pinewood Projects' }, { id: '1002', name: 'Pinewood Office' }] });
write('space-1001.json', { id: '1001', name: 'Pinewood Projects' });
write('space-1002.json', { id: '1002', name: 'Pinewood Office' });
write('folders-1001.json', { folders: [{ id: '2001', name: 'Active Jobs', lists: [LISTS[3001], LISTS[3002]] }] });
write('folders-1002.json', { folders: [] });
write('folderless-1001.json', { lists: [LISTS[3003]] });
write('folderless-1002.json', { lists: [LISTS[3004]] });
write('folder-2001.json', { id: '2001', name: 'Active Jobs', space: { id: '1001' }, lists: [LISTS[3001], LISTS[3002]] });
for (const [id, spaceId, spaceName, folder] of [[3001, '1001', 'Pinewood Projects', { id: '2001', name: 'Active Jobs' }], [3002, '1001', 'Pinewood Projects', { id: '2001', name: 'Active Jobs' }], [3003, '1001', 'Pinewood Projects', { id: '8003', name: 'hidden', hidden: true }], [3004, '1002', 'Pinewood Office', { id: '8004', name: 'hidden', hidden: true }]]) {
  write(`list-${id}.json`, { ...LISTS[id], space: { id: spaceId, name: spaceName }, folder });
}
write('fields-3001.json', { fields: fieldDefs3001 });
write('fields-3002.json', { fields: fieldDefs3002 });
write('fields-3003.json', { fields: fieldDefs3003 });
write('fields-3004.json', { fields: fieldDefs3004 });
write('tasks-3001.json', L1);
write('tasks-3002.json', L2);
write('tasks-3003.json', L3);
write('tasks-3004.json', L4);
write('comments.json', comments);
console.log(`Wrote ${L1.length + L2.length + L3.length + L4.length} tasks and ${Object.values(comments).reduce((n, c) => n + c.length, 0)} comments to ${OUT}`);
