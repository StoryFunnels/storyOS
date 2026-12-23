#!/usr/bin/env python3
"""
Regenerates the HAND-WRITTEN Airtable fixtures in this folder (ticket #548).

These are NOT recordings of a live Airtable base. They are written from Airtable's published Web API documentation
(https://airtable.com/developers/web/api), in the shape the API answers, for the fake "Pinewood" sample base (all data invented):
Clients 12 rows, Projects 155 rows, Tasks 40 rows, linked both ways, a self-link, selects with colours, every computed field type,
collaborators, attachments. The three CSVs it reads are the sample files the base is built from by hand
(a copy of them is NOT kept in this repo; pass the folder that has clients.csv, projects.csv, tasks.csv).

    python3 generate_fixtures.py /path/to/csv-folder

It writes: bases.json, schema.json, records/<tableId>.json (records keyed by FIELD ID, as `returnFieldsByFieldId=true` answers).
When a real recording exists (test/fixtures/airtable/README.md), drop its files over these (same names) and the fake serves them instead.
"""
import csv, json, sys, os, re

src = sys.argv[1]
here = os.path.dirname(os.path.abspath(__file__))
read = lambda name: list(csv.DictReader(open(os.path.join(src, name + '.csv'), newline='', encoding='utf-8')))
clients, projects, tasks = read('clients'), read('projects'), read('tasks')

BASE = 'appPinewood00001'
T = {'clients': 'tblClients0000001', 'projects': 'tblProjects000001', 'tasks': 'tblTasks00000001'}
def F(name): return 'fld' + re.sub(r'[^A-Za-z0-9]', '', name).ljust(14, '0')[:14]
FC = {k: F('C' + k) for k in ['name','notes','rating','budget','completion','start','active','phone','email','website','projects']}
FP = {k: F('P' + k) for k in ['name','status','tags','client','depends','blocks','hours','owner','files','label','clientemail','taskhours','taskcount','number','created','code','button','summary','tasks']}
FT = {k: F('T' + k) for k in ['name','project','hours','notes']}

COLORS = ['blueLight2','cyanLight2','tealLight2','greenLight2','yellowLight2','orangeLight2','redLight2','pinkLight2','purpleLight2','grayLight2']
def choice(i, name): return {'id': 'sel' + re.sub(r'[^A-Za-z0-9]', '', name).ljust(14, '0')[:14], 'name': name, 'color': COLORS[i % len(COLORS)]}
STATUS = ['Planned', 'Active', 'Blocked', 'Done']
TAGS = ['Residential', 'Commercial', 'Urgent', 'Warranty', 'Inspection', 'Permit']

schema = {'tables': [
  {'id': T['clients'], 'name': 'Clients', 'primaryFieldId': FC['name'], 'fields': [
    {'id': FC['name'], 'name': 'Name', 'type': 'singleLineText'},
    {'id': FC['notes'], 'name': 'Notes', 'type': 'richText'},
    {'id': FC['rating'], 'name': 'Rating', 'type': 'rating', 'options': {'max': 5, 'icon': 'star', 'color': 'yellowBright'}},
    {'id': FC['budget'], 'name': 'Budget', 'type': 'currency', 'options': {'precision': 2, 'symbol': '$'}},
    {'id': FC['completion'], 'name': 'Completion', 'type': 'percent', 'options': {'precision': 0}},
    {'id': FC['start'], 'name': 'Start date', 'type': 'date', 'options': {'dateFormat': {'name': 'iso', 'format': 'YYYY-MM-DD'}}},
    {'id': FC['active'], 'name': 'Active', 'type': 'checkbox', 'options': {'icon': 'check', 'color': 'greenBright'}},
    {'id': FC['phone'], 'name': 'Phone', 'type': 'phoneNumber'},
    {'id': FC['email'], 'name': 'Email', 'type': 'email'},
    {'id': FC['website'], 'name': 'Website', 'type': 'url'},
    {'id': FC['projects'], 'name': 'Projects', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['projects'], 'inverseLinkFieldId': FP['client'], 'isReversed': False, 'prefersSingleRecordLink': False}},
  ]},
  {'id': T['projects'], 'name': 'Projects', 'primaryFieldId': FP['name'], 'fields': [
    {'id': FP['name'], 'name': 'Name', 'type': 'singleLineText'},
    {'id': FP['status'], 'name': 'Status', 'type': 'singleSelect', 'options': {'choices': [choice(i, n) for i, n in enumerate(STATUS)]}},
    {'id': FP['tags'], 'name': 'Tags', 'type': 'multipleSelects', 'options': {'choices': [choice(i + 3, n) for i, n in enumerate(TAGS)]}},
    {'id': FP['client'], 'name': 'Client', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['clients'], 'inverseLinkFieldId': FC['projects'], 'isReversed': False, 'prefersSingleRecordLink': True}},
    {'id': FP['depends'], 'name': 'Depends on', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['projects'], 'inverseLinkFieldId': FP['blocks'], 'isReversed': False, 'prefersSingleRecordLink': False}},
    {'id': FP['blocks'], 'name': 'Blocks', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['projects'], 'inverseLinkFieldId': FP['depends'], 'isReversed': False, 'prefersSingleRecordLink': False}},
    {'id': FP['hours'], 'name': 'Hours estimate', 'type': 'number', 'options': {'precision': 0}},
    {'id': FP['owner'], 'name': 'Owner', 'type': 'singleCollaborator'},
    {'id': FP['files'], 'name': 'Files', 'type': 'multipleAttachments', 'options': {'isReversed': False}},
    {'id': FP['label'], 'name': 'Label', 'type': 'formula', 'options': {'formula': '{Name} & " (" & {Status} & ")"', 'isValid': True, 'referencedFieldIds': [FP['name'], FP['status']], 'result': {'type': 'singleLineText'}}},
    {'id': FP['clientemail'], 'name': 'Client email', 'type': 'multipleLookupValues', 'options': {'isValid': True, 'recordLinkFieldId': FP['client'], 'fieldIdInLinkedTable': FC['email'], 'result': {'type': 'multipleLookupValues', 'options': {'result': {'type': 'email'}}}}},
    {'id': FP['taskhours'], 'name': 'Task hours', 'type': 'rollup', 'options': {'isValid': True, 'recordLinkFieldId': FP['tasks'], 'fieldIdInLinkedTable': FT['hours'], 'referencedFieldIds': [FP['tasks'], FT['hours']], 'result': {'type': 'number', 'options': {'precision': 1}}}},
    {'id': FP['taskcount'], 'name': 'Task count', 'type': 'count', 'options': {'isValid': True, 'recordLinkFieldId': FP['tasks']}},
    {'id': FP['number'], 'name': 'Number', 'type': 'autoNumber'},
    {'id': FP['created'], 'name': 'Created', 'type': 'createdTime', 'options': {'result': {'type': 'dateTime', 'options': {'dateFormat': {'name': 'iso'}, 'timeFormat': {'name': '24hour'}, 'timeZone': 'utc'}}}},
    {'id': FP['code'], 'name': 'Code', 'type': 'barcode'},
    {'id': FP['button'], 'name': 'Open', 'type': 'button'},
    {'id': FP['summary'], 'name': 'Summary', 'type': 'aiText', 'options': {'prompt': ['Summarise ', {'field': {'fieldId': FP['name']}}], 'referencedFieldIds': [FP['name']]}},
    {'id': FP['tasks'], 'name': 'Tasks', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['tasks'], 'inverseLinkFieldId': FT['project'], 'isReversed': False, 'prefersSingleRecordLink': False}},
  ]},
  {'id': T['tasks'], 'name': 'Tasks', 'primaryFieldId': FT['name'], 'fields': [
    {'id': FT['name'], 'name': 'Name', 'type': 'singleLineText'},
    {'id': FT['project'], 'name': 'Project', 'type': 'multipleRecordLinks', 'options': {'linkedTableId': T['projects'], 'inverseLinkFieldId': FP['tasks'], 'isReversed': False, 'prefersSingleRecordLink': False}},
    {'id': FT['hours'], 'name': 'Hours', 'type': 'number', 'options': {'precision': 1}},
    {'id': FT['notes'], 'name': 'Notes', 'type': 'multilineText'},
  ]},
]}

def rid(prefix, i): return 'rec' + prefix + str(i).rjust(14 - len(prefix), '0')
cid = {c['Name']: rid('C', i + 1) for i, c in enumerate(clients)}
pid = {p['Name']: rid('P', i + 1) for i, p in enumerate(projects)}
tid = {t['Name']: rid('T', i + 1) for i, t in enumerate(tasks)}
cemail = {c['Name']: c['Email'] for c in clients}
# the sample CSV names its first owner with a real person's first name: the fixtures use an invented one
for _p in projects:
    if _p['Owner'] and _p['Owner'] != 'sam.example@example.com':
        _p['Owner'] = 'avery@example.com'
USERS = {'avery@example.com': {'id': 'usrAvery00000001', 'email': 'avery@example.com', 'name': 'Avery Example'},
         'sam.example@example.com': {'id': 'usrSam000000001', 'email': 'sam.example@example.com', 'name': 'Sam Example'}}
def pct(v): return round(float(v.rstrip('%')) / 100, 4) if v else None
def money(v): return float(v.replace('$', '').replace(',', '')) if v else None

projects_by_client, tasks_by_project, deps_by_project, blocks_by_project = {}, {}, {}, {}
for p in projects:
    projects_by_client.setdefault(p['Client'], []).append(pid[p['Name']])
    if p['Depends on']:
        deps_by_project[p['Name']] = [pid[p['Depends on']]]
        blocks_by_project.setdefault(p['Depends on'], []).append(pid[p['Name']])
for t in tasks:
    for pn in [x.strip() for x in t['Project'].split(',') if x.strip()]:
        tasks_by_project.setdefault(pn, []).append(tid[t['Name']])
hours_by_project = {}
for t in tasks:
    for pn in [x.strip() for x in t['Project'].split(',') if x.strip()]:
        hours_by_project[pn] = hours_by_project.get(pn, 0) + float(t['Hours'] or 0)

FILES = [('sample.pdf', 'application/pdf'), ('sample.png', 'image/png'), ('sample.mp4', 'video/mp4')]
sizes = {n: os.path.getsize(os.path.join(src, n)) for n, _ in FILES}

crec = []
for c in clients:
    f = {FC['name']: c['Name'], FC['notes']: c['Notes'], FC['rating']: int(c['Rating']), FC['budget']: money(c['Budget']), FC['completion']: pct(c['Completion']),
         FC['start']: c['Start date'], FC['phone']: c['Phone'], FC['email']: c['Email'], FC['website']: c['Website'],
         FC['projects']: projects_by_client.get(c['Name'], [])}
    if c['Active']: f[FC['active']] = True
    crec.append({'id': cid[c['Name']], 'createdTime': '2025-01-0%dT09:00:00.000Z' % (1 + len(crec) % 9), 'fields': {k: v for k, v in f.items() if v not in (None, [], '')}})

prec = []
for i, p in enumerate(projects):
    f = {FP['name']: p['Name'], FP['client']: [cid[p['Client']]] if p['Client'] else [], FP['hours']: float(p['Hours estimate']) if p['Hours estimate'] else None,
         FP['label']: '%s (%s)' % (p['Name'], p['Status'] or 'no status'), FP['number']: i + 1,
         FP['created']: '2025-02-%02dT10:30:00.000Z' % (1 + i % 28), FP['button']: {'label': 'Open', 'url': 'https://example.com'},
         FP['taskcount']: len(tasks_by_project.get(p['Name'], []))}
    if p['Status']: f[FP['status']] = p['Status']
    tags = [x.strip() for x in p['Tags'].split(',') if x.strip()]
    if tags: f[FP['tags']] = tags
    if p['Name'] in deps_by_project: f[FP['depends']] = deps_by_project[p['Name']]
    if p['Name'] in blocks_by_project: f[FP['blocks']] = blocks_by_project[p['Name']]
    if p['Owner']: f[FP['owner']] = USERS[p['Owner']]
    if p['Client']: f[FP['clientemail']] = [cemail[p['Client']]]
    if p['Name'] in tasks_by_project:
        f[FP['tasks']] = tasks_by_project[p['Name']]
        f[FP['taskhours']] = hours_by_project[p['Name']]
    if i < 3:
        name, mime = FILES[i]
        f[FP['files']] = [{'id': 'att' + str(i + 1).rjust(14, '0'), 'url': 'https://dl.airtable.com/.attachments/%s/%s/%s' % ('a1b2c3', 'd4e5f6' + str(i), name), 'filename': name, 'size': sizes[name], 'type': mime,
                           'thumbnails': {'small': {'url': 'https://dl.airtable.com/.attachments/thumb/%d' % i, 'width': 36, 'height': 36}}}]
    if i == 0: f[FP['code']] = {'type': 'code39', 'text': 'PW-0001'}
    if i < 2: f[FP['summary']] = {'state': 'generated', 'isStale': False, 'value': 'A short summary of ' + p['Name']}
    if i == 2: f[FP['summary']] = {'state': 'error', 'errorType': 'emptyDependency'}
    prec.append({'id': pid[p['Name']], 'createdTime': '2025-02-%02dT10:30:00.000Z' % (1 + i % 28), 'fields': {k: v for k, v in f.items() if v not in (None, [], '')}})

trec = []
for t in tasks:
    f = {FT['name']: t['Name'], FT['project']: [pid[x.strip()] for x in t['Project'].split(',') if x.strip()], FT['hours']: float(t['Hours']) if t['Hours'] else None, FT['notes']: t['Notes']}
    trec.append({'id': tid[t['Name']], 'createdTime': '2025-03-01T08:00:00.000Z', 'fields': {k: v for k, v in f.items() if v not in (None, [], '')}})

dump = lambda path, obj: open(os.path.join(here, path), 'w').write(json.dumps(obj, indent=1, ensure_ascii=False) + '\n')
dump('bases.json', {'bases': [{'id': BASE, 'name': 'Pinewood Import Test', 'permissionLevel': 'read'}]})
dump('schema.json', schema)
dump('records/%s.json' % T['clients'], crec)
dump('records/%s.json' % T['projects'], prec)
dump('records/%s.json' % T['tasks'], trec)
os.makedirs(os.path.join(here, 'files'), exist_ok=True)
for n, _ in FILES:
    open(os.path.join(here, 'files', n), 'wb').write(open(os.path.join(src, n), 'rb').read())
print('clients', len(crec), 'projects', len(prec), 'tasks', len(trec))
