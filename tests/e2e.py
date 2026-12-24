"""End-to-end checks of the dashboard against a mock GitHub API.
Run from the repository root:  pip install playwright && playwright install chromium && python3 tests/e2e.py
The dashboard is served from this folder; every request to api.github.com is answered by the mock below.
"""
import base64, copy, functools, http.server, json, os, re, sys, threading
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

PORT = int(os.environ.get('E2E_PORT', 8790))
APP = f'http://127.0.0.1:{PORT}/'
NOW = '2026-12-19T12:00:00Z'  # a Saturday; its week starts on Monday 2026-12-14
REPO = 'G0FiN/idp-tracker-source'
VERSION = re.search(r"const VERSION = '([\d.]+)'", open('app.js').read()).group(1)  # the version every file must carry

results = []
def check(name, ok, info=''):
    ok = bool(ok); results.append(ok)
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else f'  [{str(info)[:300]}]'))


# ---------- test data: one backlog on master, an agent branch that moved items, a stale and a merged branch ----------
def item(iid, status, stage, created, transitions, **k):
    log = [{'date': d, 'text': f'moved. Status: `{s}`.'} for d, s in reversed(transitions)]
    d = {'id': iid, 'title': f'Item {iid}', 'type': 'feature', 'status': status, 'stage': stage,
         'stage_since': transitions[-1][0], 'priority': None, 'depends_on': [], 'created': created,
         'updated': transitions[-1][0], 'branch': None, 'blocked': None, 'open_questions': [],
         'transitions': [{'date': d, 'status': s} for d, s in transitions], 'log': log,
         'file': f'docs/backlog/{iid}-item.md'}
    d.update(k); return d

def q(qid, iid, kind, status, asked, title):
    return {'id': qid, 'item': iid, 'kind': kind, 'status': status, 'title': title, 'asked': asked, 'answered': None}

MASTER_BACKLOG = {'schema': 1, 'as_of': '2026-12-16', 'items': [
    item('BL-001', 'done', 'done', '2026-12-01', [('2026-12-01', 'refining'), ('2026-12-02', 'in-progress'), ('2026-12-05', 'testing'), ('2026-12-08', 'done')]),
    item('BL-002', 'testing', 'owner-check', '2026-12-10', [('2026-12-10', 'refining'), ('2026-12-11', 'in-progress'), ('2026-12-15', 'testing')], open_questions=['Q-002']),
    item('BL-003', 'planned', 'queue', '2026-12-12', [('2026-12-12', 'refining'), ('2026-12-13', 'agreed'), ('2026-12-14', 'planned')], priority=1),
    item('BL-004', 'in-progress', 'build', '2026-12-12', [('2026-12-12', 'refining'), ('2026-12-15', 'in-progress')], branch='claude/agent-y'),
    item('BL-005', 'in-progress', 'build', '2026-12-12', [('2026-12-12', 'refining'), ('2026-12-18', 'in-progress')], branch='claude/agent-z', blocked='Missing API key'),
    item('BL-006', 'refining', 'refinement', '2026-12-10', [('2026-12-10', 'refining')], open_questions=['Q-006']),
    item('BL-007', 'parked', 'parked', '2026-12-10', [('2026-12-10', 'refining'), ('2026-12-11', 'parked')], title='<b>bold</b> title'),
], 'questions': [
    q('Q-001', 'BL-001', 'question', 'answered', '2026-12-01', 'An answered question'),
    q('Q-002', 'BL-002', 'verify', 'open', '2026-12-15', 'Check BL-002 on the phone'),
    q('Q-006', 'BL-006', 'question', 'open', '2026-12-10', 'What should BL-006 do?'),
]}

def agent_backlog():
    b = copy.deepcopy(MASTER_BACKLOG)
    b3 = next(i for i in b['items'] if i['id'] == 'BL-003')
    b3.update(status='in-progress', stage='build', stage_since='2026-12-19', branch='claude/agent-x', updated='2026-12-19')
    b3['transitions'].append({'date': '2026-12-19', 'status': 'in-progress'})
    b3['log'].insert(0, {'date': '2026-12-19', 'text': 'started. Status: `in-progress`.'})
    b['items'].append(item('BL-008', 'idea', 'intake', '2026-12-19', [('2026-12-19', 'idea')]))
    next(x for x in b['questions'] if x['id'] == 'Q-006')['status'] = 'answered'
    b['questions'].append(q('Q-009', 'BL-008', 'question', 'open', '2026-12-19', 'New question on the branch'))
    return b

def stale_backlog():
    b = copy.deepcopy(MASTER_BACKLOG)
    b2 = next(i for i in b['items'] if i['id'] == 'BL-002')
    b2.update(status='in-progress', stage='build'); b2['log'] = b2['log'][1:]  # an older state of BL-002
    return b

def commit(sha, date, message):
    return {'sha': sha, 'commit': {'message': message, 'author': {'date': date}, 'committer': {'date': date}}}

def initial_repo():
    master_commits = [  # newest first, as the API answers
        commit('m6', '2026-12-16T09:00:00Z', 'BL-004 First step'),
        commit('m5', '2026-12-15T09:00:00Z', 'Merge branch next'),
        commit('m4', '2026-12-14T09:00:00Z', 'BL-002 BL-001 Shared change\n\nBL-006 named only in the body'),
        commit('m3', '2026-12-04T09:00:00Z', 'BL-001 Second step'),
        commit('m2', '2026-12-02T09:00:00Z', 'BL-001 First step'),
        commit('m1', '2026-12-01T09:00:00Z', 'Initial commit'),
    ]
    return {
        'branches': {'master': 'm6', 'claude/agent-x': 'x2', 'claude/stale': 's1', 'claude/old': 'm3', 'feature/other': 'f1'},
        'commits': {'m6': master_commits},
        'compare': {
            'x2': [commit('x1', '2026-12-19T10:00:00Z', 'BL-003 Claim the item'), commit('x2', '2026-12-19T11:00:00Z', 'BL-003 Add the tests')],
            's1': [commit('s1', '2026-12-10T10:00:00Z', 'BL-002 Old work')],
            'm3': [],
        },
        'contents': {'m6': MASTER_BACKLOG, 'x2': agent_backlog(), 's1': stale_backlog(), 'm3': MASTER_BACKLOG},
    }

mock = {'repo': initial_repo(), 'tokens': {'good': 'ok', 'expired': 401, 'other': 404, 'readonly': 'read'}, 'requests': [], 'offline': False, 'puts': [], 'conflicts': [], 'files': set(), 'put_tries': 0}

def answer(route):
    req = route.request
    if mock.get('hold') is not None: return mock['hold'].append(route)  # BL-087: held until the check lets it go
    mock['requests'].append(req.url)
    if mock['offline']:
        return route.abort('internetdisconnected')
    token = (req.headers.get('authorization') or '').replace('Bearer ', '')
    verdict = mock['tokens'].get(token, 401)
    send = lambda status, body, ct='application/json': route.fulfill(status=status, content_type=ct, body=body if isinstance(body, str) else json.dumps(body), headers={'Access-Control-Allow-Origin': '*'})
    if verdict == 401: return send(401, {'message': 'Bad credentials'})
    if verdict == 404: return send(404, {'message': 'Not Found'})
    u = urlparse(req.url); path = u.path; qs = parse_qs(u.query); repo = mock['repo']
    base = f'/repos/{REPO}'
    if path == base: return send(200, {'full_name': REPO, 'private': True})
    if mock.get('ratelimit'):  # BL-056: GitHub's request limit is used up
        return route.fulfill(status=403, content_type='application/json', body='{"message": "API rate limit exceeded"}',
                             headers={'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'x-ratelimit-remaining', 'x-ratelimit-remaining': '0'})  # GitHub exposes it too
    if path == base + '/branches':  # pages of per_page, as GitHub answers
        per, page = int(qs.get('per_page', ['30'])[0]), int(qs.get('page', ['1'])[0])
        return send(200, [{'name': n, 'commit': {'sha': s}} for n, s in repo['branches'].items()][(page - 1) * per:page * per])
    if path == base + '/commits':
        page = int(qs.get('page', ['1'])[0])
        return send(200, repo['commits'].get(qs['sha'][0], []) if page == 1 else [])
    m = re.match(re.escape(base) + r'/compare/(\w+)\.\.\.(\w+)$', path)
    if m:
        commits = repo['compare'].get(m.group(2), [])
        return send(200, {'ahead_by': len(commits), 'commits': commits})
    if path == base + '/contents/docs/backlog/inbox':
        names = repo.get('inbox', {}).get(qs['ref'][0])
        if names is None: return send(404, {'message': 'Not Found'})
        return send(200, [{'name': n, 'type': 'file'} for n in names] + [{'name': 'README.md', 'type': 'file'}, {'name': 'failed', 'type': 'dir'}])
    if req.method == 'PUT' and path.startswith(base + '/contents/docs/backlog/inbox/'):
        if verdict == 'read': return send(403, {'message': 'Resource not accessible by personal access token'})
        name = path.rsplit('/', 1)[1]; mock['put_tries'] += 1
        if mock['conflicts']:   # an agent pushed in the same second (BL-036); 422: an earlier try got through after all
            status = mock['conflicts'].pop(0)
            if status == 422: mock['files'].add(name)
            return send(status, {'message': 'conflict' if status == 409 else 'Invalid request. "sha" wasn\'t supplied.'})
        body = json.loads(req.post_data)
        fd = mock.setdefault('filedata', {})
        if 'sha' in body:  # BL-077: a change of a file that must still be there, in the version that was read
            if name not in fd: return send(404, {'message': 'Not Found'})
            if body['sha'] != fd[name]['sha']: return send(409, {'message': 'conflict'})
        mock['files'].add(name)
        f = json.loads(base64.b64decode(body['content']).decode('utf-8'))
        mock['puts'].append({'name': path.rsplit('/', 1)[1], 'message': body['message'], 'branch': body['branch'], 'file': f, 'sha': body.get('sha')})
        fd[name] = {'file': f, 'sha': 's%d' % len(mock['puts'])}
        return send(201, {'content': {'name': path.rsplit('/', 1)[1]}, 'commit': {'sha': 'c%d' % len(mock['puts'])}})
    if req.method == 'DELETE' and path.startswith(base + '/contents/docs/backlog/inbox/'):
        if verdict == 'read': return send(403, {'message': 'Resource not accessible by personal access token'})
        name = path.rsplit('/', 1)[1]; body = json.loads(req.post_data); fd = mock.setdefault('filedata', {})
        if name not in fd: return send(404, {'message': 'Not Found'})
        if body.get('sha') != fd[name]['sha']: return send(409, {'message': 'conflict'})
        del fd[name]; mock['files'].discard(name); mock.setdefault('deletes', []).append({'name': name, 'message': body['message']})
        return send(200, {'commit': {'sha': 'd%d' % len(mock['deletes'])}})
    if req.method == 'GET' and path.startswith(base + '/contents/docs/backlog/inbox/'):
        name = path.rsplit('/', 1)[1]; fd = mock.get('filedata', {})
        if name in fd:
            return send(200, {'name': name, 'type': 'file', 'sha': fd[name]['sha'], 'content': base64.b64encode(json.dumps(fd[name]['file']).encode('utf-8')).decode('ascii')})
        return send(200, {'name': name, 'type': 'file'}) if name in mock['files'] else send(404, {'message': 'Not Found'})
    # BL-072: /refine as a workflow, started only by a press
    # BL-072, BL-085: /refine, /work and /release as workflows, each started only by a press
    stores = {k: mock.setdefault(k, {'runs': [], 'dispatches': 0}) for k in ('refine', 'work', 'release')}
    first = {'refine': 900, 'work': 1900, 'release': 2900}
    m = re.match(re.escape(base) + r'/actions/workflows/(refine|work|release)\.yml/(dispatches|runs)$', path)
    if m:
        kind, what = m.groups(); rf = stores[kind]
        if what == 'dispatches' and req.method == 'POST':
            if verdict == 'read': return send(403, {'message': 'Resource not accessible by personal access token'})
            rf['dispatches'] += 1; rf['body'] = json.loads(req.post_data); rid = first[kind] + len(rf['runs'])
            rf['runs'].append({'id': rid, 'status': 'queued', 'conclusion': None, 'created_at': NOW, 'run_started_at': NOW,
                               'html_url': f'https://github.com/{REPO}/actions/runs/{rid}', 'steps': [], 'report': None})
            return route.fulfill(status=204, body='', headers={'Access-Control-Allow-Origin': '*'})
        return send(200, {'total_count': len(rf['runs']), 'workflow_runs': [{k: v for k, v in r.items() if k not in ('steps', 'report')} for r in rf['runs'][::-1][:1]]})
    every = [(k, r) for k, st in stores.items() for r in st['runs']]
    m = re.match(re.escape(base) + r'/actions/runs/(\d+)/jobs$', path)
    if m:
        r = next((r for _, r in every if r['id'] == int(m.group(1))), None)
        return send(200, {'jobs': [{'id': r['id'] * 10, 'steps': r['steps']}] if r else []})
    if '/check-runs/' in path: return send(403, {'message': 'Resource not accessible by personal access token'})  # as GitHub does for every fine-grained token
    m = re.match(re.escape(base) + r'/contents/run-reports/(\d+)-1\.md$', path)
    if m:
        r = next((r for _, r in every if r['id'] == int(m.group(1))), None)
        if mock.get('report_status'): return send(mock['report_status'], {'message': 'refused'})
        if not r or not r['report'] or qs.get('ref') != ['run-reports']: return send(404, {'message': 'Not Found'})
        return send(200, r['report'], 'application/vnd.github.raw+json')
    if path == base + '/contents/server/metrics-key.json':
        return send(200, json.dumps({**KEY, 'key': phone.get('repo_key', KEY['key'])}), 'application/vnd.github.raw+json')
    if path == base + '/contents/docs/backlog/backlog.json':
        data = repo['contents'].get(qs['ref'][0])
        if data is None: return send(404, {'message': 'Not Found'})
        return send(200, json.dumps(data), 'application/vnd.github.raw+json')
    return send(404, {'message': 'Not Found'})


# ---------- the phone server (BL-060): its key lies in the repository, its numbers come from its own address ----------
SERVER = 'https://idp-tracker.g0fin.workers.dev'
KEY = {'url': SERVER, 'key': 'metrics-key'}
phone = {'incidents': [], 'seen': [], 'tables': None, 'down': False, 'key': 'metrics-key', 'requests': [], 'now': None, 'change': {}, 'hole': True}

def server_answer(route):
    import datetime, math
    req = route.request; period = parse_qs(urlparse(req.url).query).get('period', [None])[0]; path = urlparse(req.url).path
    if req.method != 'OPTIONS': phone['requests'].append((period if path == '/api/metrics' else path, req.headers.get('authorization')))
    if phone['down']: return route.abort('connectionrefused')
    if phone.get('status'): return route.fulfill(status=phone['status'], headers={'Access-Control-Allow-Origin': '*'}, body='{"error": "phone_unreachable"}')
    cors = {'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization'}
    if req.method == 'OPTIONS': return route.fulfill(status=204, headers=cors)
    if req.headers.get('authorization') != 'Bearer ' + phone['key']: return route.fulfill(status=401, headers=cors, body='{"error":"wrong_key"}')
    send = lambda body: route.fulfill(status=200, headers=cors, content_type='application/json', body=json.dumps(body))
    if path == '/api/metrics/incidents':
        if req.method == 'POST':
            ids = json.loads(req.post_data)['seen']; phone['seen'].append(ids)
            for x in phone['incidents']:
                if x['id'] in ids: x['seen'] = 1
        return send({'at': 0, 'unseen': sum(x['seen'] is None for x in phone['incidents']), 'incidents': phone['incidents']})
    if path == '/api/metrics/schema':
        return send({'at': 0, 'databases': phone['tables'] or SCHEMA})
    ms = lambda iso: int(datetime.datetime.fromisoformat(iso.replace('Z', '+00:00')).timestamp() * 1000)
    now = phone['now'] or ms(NOW); GB = 1024 ** 3
    wave = lambda i, a, b: round(a + b * math.sin(i / 9) + b * .3 * math.sin(i * 1.7), 2)
    make = lambda i: {'load1': wave(i, 1, .5), 'load5': 1, 'load15': 1, 'cpu_speed': wave(i, 30, 9), 'mem_used': int(4.1 * GB + wave(i, 0, .2) * GB), 'swap_used': int(1.1 * GB), 'disk_used': 11 * GB,
        'bat_level': 80, 'bat_temp': wave(i, 29, 2), 'bat_current': wave(i, 20, 60), 'bat_plugged': 1, 'wifi_signal': wave(i, -50, 3), 'node_cpu': wave(i, 1, .4), 'node_mem': 64e6, 'tunnel_cpu': wave(i, 2.6, .5),
        'tunnel_mem': 50e6, 'tunnel_links': 4, 'tunnel_delay': wave(i, 28, 5), 'db_size': 36920, 'items': 12, 'requests': i % 4, 'refused': 0, 'errors': 0, 'answer_ms': None if i % 4 == 0 else 9}
    values = {**make(0), 'load1': 0.65, 'bat_temp': 28.4, **phone['change'].get('values', {})}
    body = {'at': now, 'values': values,
        'phone': {'model': 'Pixel 8', 'android': '17', 'cores': 8, 'up_since': now - 5 * 86400000, 'mem_total': 7940878336, 'swap_total': 4 * GB, 'disk_total': 110 * GB},
        'battery': {'status': 'NOT_CHARGING', 'health': 'GOOD', 'cycles': 858, 'plugged': 'PLUGGED_AC'}, 'wifi': {'speed': 866, 'frequency': 5500},
        'programs': {'server': {'version': '<b>v1</b>', 'runtime': 'Node.js v24', 'since': now - 86400000, 'commit': '80a0624abcdef'}, 'google': {'ok': True, 'checked_at': now - 120000}, 'updates': {'state': 'waiting', 'message': 'The tests on GitHub are still running.', 'checked_at': now - 60000}, 'tunnel': {'version': '2026.12.2', 'running': True, 'since': now - 86400000}},
        'database': {'size': 36920, 'metrics_size': 9e6, 'ok': True, 'checked_at': now, 'accounts': 1, 'sessions': 3, 'environments': 2, 'items': 12, 'deleted_items': 1, 'samples': 43000},
        'starts': {'total': 12, 'day': 1, 'recent': [{'at': '2026-12-18T10:0%d:00.000Z' % (9 - i), 'version': 'v1'} for i in range(5)]},
        'backups': phone.get('backups') or {'old': False, 'newest': '2026-12-18T09:00:00.000Z', 'failed': None, 'places': {
            'phone': {'count': 7, 'keep': 10, 'newest': '2026-12-18T09:00:00.000Z', 'oldest': '2026-12-12T09:00:00.000Z', 'version': '<i>v1</i>'},
            'drive': {'count': 0, 'keep': 30, 'newest': None, 'oldest': None, 'version': None, 'state': 'not set up', 'error': None},
            'mac': {'count': 3, 'keep': 30, 'newest': '2026-12-17T09:00:00.000Z', 'oldest': '2026-12-15T09:00:00.000Z', 'version': 'v1'}}}}
    if period:
        back, step = {'day': (86400000, 300000), 'week': (604800000, 1800000), 'month': (2592000000, 7200000)}[period]
        at = [t for i, t in enumerate(range((now - back) // step * step + step, now, step)) if not (phone['hole'] and 100 <= i < 130)]
        rows = [make(i) for i in range(len(at))]; keep = lambda f: {k: f([r[k] for r in rows if r[k] is not None]) for k in rows[0]}
        body['history'] = {'period': period, 'from': now - back, 'step': step, 'at': at, 'series': {k: [r[k] for r in rows] for k in rows[0]}, 'highest': {**keep(max), 'bat_temp': 39.9}, 'lowest': keep(min)}
    return route.fulfill(status=200, headers=cors, content_type='application/json', body=json.dumps(body))


col = lambda name, key=False, link=None, type='TEXT': {'name': name, 'type': type, 'key': key, **({'link': {'table': link, 'column': 'id'}} if link else {})}
SCHEMA = [{'name': 'app', 'file': 'idp.db', 'size': 36920, 'tables': [
    {'name': 'starts', 'about': 'Every start', 'rows': 12, 'columns': [col('id', True, type='INTEGER'), col('at'), col('version')]},
    {'name': 'users', 'about': 'People', 'rows': 1, 'columns': [col('id', True, type='INTEGER'), col('google_id'), col('email'), col('name'), col('rev', type='INTEGER'), col('created_at')]},
    {'name': 'sessions', 'about': 'Devices', 'rows': 3, 'columns': [col('token_hash', True), col('user_id', link='users'), col('used_at')]},
    {'name': 'environments', 'about': 'Environments', 'rows': 2, 'columns': [col('user_id', True, 'users'), col('id', True), col('name'), col('updated_at'), col('deleted_at'), col('rev')]},
    {'name': 'items', 'about': '<img src=x onerror=alert(1)>', 'rows': 13, 'columns': [col('user_id', True), col('env', True, 'environments'), col('id', True)] + [col(f'c{i}') for i in range(10)]}]},
    {'name': 'metrics', 'file': 'metrics.db', 'size': 9e6, 'tables': [{'name': 'samples', 'about': 'Measurements', 'rows': 43000, 'columns': [col('at', True)]}]}]

def serve(folder=None, port=None):
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = functools.partial(Quiet, directory=folder or os.getcwd())
    server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT if port is None else port), handler); server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def open_page(b, sw=False, token=None, csp=False, tab='#conveyor', app=None):
    # The checks evaluate scripts, which the page's own Content-Security-Policy forbids; one run keeps it (csp=True)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, service_workers='allow' if sw else 'block', bypass_csp=not csp)
    ctx.route('https://api.github.com/**', answer)
    ctx.route(SERVER + '/**', server_answer)
    page = ctx.new_page()
    page.clock.install(time=NOW)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto((app or APP) + tab)   # most checks start on the Conveyor; without a tab the dashboard opens on Waiting for you (BL-039)
    if token:
        page.fill('#token-input', token); page.click('#token-form button')
        page.wait_for_selector('#conveyor .card')
    return ctx, page, errors

def card(page, iid): return page.locator(f'#conveyor .card[data-id="{iid}"]')
def column_ids(page, stage): return page.eval_on_selector_all(f'#conveyor .column[data-stage="{stage}"] .card', 'els => els.map(e => e.dataset.id)')


def tab(page, name, unfold=True):  # opens a section the way a card does (BL-067), from wherever the page is
    page.evaluate('(n) => { location.hash = n; }', name); page.wait_for_timeout(50)
    if name == 'waiting' and unfold: unfold_all(page)

def unfold_all(page):  # BL-084: everything starts folded; the checks of the points unfold all, as the owner would, and it is kept
    page.wait_for_timeout(100)
    page.evaluate("document.querySelectorAll('#open-points details:not([open])').forEach((d) => { d.open = true; })"); page.wait_for_timeout(50)

def run(b):
    # --- no token ---
    mock['repo'] = initial_repo()
    ctx, page, errors = open_page(b)
    check('without a token the token screen is shown', page.is_visible('#token-view') and not page.is_visible('#home'))
    check('without a token no backlog data is in the page', page.locator('.card').count() == 0 and 'BL-00' not in page.inner_text('body'))
    check('the token screen names the repository and the permission', REPO in page.inner_text('#token-view') and 'Contents: Read and write' in page.inner_text('#token-view'))

    # --- wrong tokens ---
    page.fill('#token-input', 'expired'); page.click('#token-form button')
    page.wait_for_function("document.querySelector('#token-error').textContent.length > 0")
    check('a wrong or expired token is refused with the reason', 'wrong, expired or revoked' in page.inner_text('#token-error'), page.inner_text('#token-error'))
    page.fill('#token-input', 'other'); page.click('#token-form button')
    page.wait_for_function("document.querySelector('#token-error').textContent.includes('no access')")
    check('a token without access to the repository is refused', 'no access' in page.inner_text('#token-error'))
    check('a refused token is not stored', page.evaluate("localStorage.getItem('idp_factory_dashboard_token_v1')") is None)

    # --- good token ---
    page.fill('#token-input', 'good'); page.click('#token-form button')
    page.wait_for_selector('#conveyor .card')
    check('a good token is stored on the device', page.evaluate("localStorage.getItem('idp_factory_dashboard_token_v1')") == 'good')
    hosts = {urlparse(u).netloc for u in mock['requests']}
    check('the token is sent only to api.github.com', hosts == {'api.github.com'}, hosts)
    check('stages come from master', column_ids(page, 'done') == ['BL-001'] and column_ids(page, 'refinement') == ['BL-006'], (column_ids(page, 'done'), column_ids(page, 'refinement')))
    check('an item claimed on an agent branch shows the branch stage', 'BL-003' in column_ids(page, 'build') and 'BL-003' not in column_ids(page, 'queue'))
    check('the card says which branch', 'agent-x' in card(page, 'BL-003').inner_text())
    check('an item that exists only on a branch is shown', column_ids(page, 'intake') == ['BL-008'])
    check('an older branch never turns an item back', column_ids(page, 'owner-check') == ['BL-002'], column_ids(page, 'owner-check'))
    check('parked items are outside the conveyor', 'BL-007' not in sum((column_ids(page, s) for s in ['intake', 'refinement', 'ready-to-plan', 'queue', 'build', 'owner-check', 'done']), []))
    check('commits are counted per item from the first line, each commit once, on master and on branches', '3 commits' in card(page, 'BL-001').inner_text() and '2 commits' in card(page, 'BL-003').inner_text() and '2 commits' in card(page, 'BL-002').inner_text(), card(page, 'BL-001').inner_text())
    check('a commit body does not count', '0 commits' in card(page, 'BL-006').inner_text())
    check('days on the stage are shown', '4 days on stage' in card(page, 'BL-002').inner_text(), card(page, 'BL-002').inner_text())
    check('open points are shown on the card', 'open point' in card(page, 'BL-002').inner_text())

    # --- stuck ---
    tab(page, 'stuck')
    text = page.inner_text('#stuck')
    check('in progress without a commit for 2 days is stuck', 'BL-004' in text and 'No commit for 3 days' in text, text)
    check('a blocked item is listed with its reason', 'Blocked: Missing API key' in text)
    check('a fresh item is not stuck', 'BL-003' not in text)
    check('the tab shows how many are stuck', page.inner_text('#count-stuck') == '2')
    check('stuck cards are marked on the conveyor', card(page, 'BL-004').get_attribute('class').count('is-stuck') == 1)

    # --- agents ---
    tab(page, 'agents')
    text = page.inner_text('#agents')
    check('agent branches with work are listed, newest first', text.index('claude/agent-x') < text.index('claude/stale'), text)
    check('merged and non-agent branches are not listed', 'claude/old' not in text and 'feature/other' not in text)
    check('an agent shows its last commit and its items', 'BL-003 Add the tests' in text and '2 commits not in master' in text and 'BL-003' in text)

    # --- waiting ---
    tab(page, 'waiting')
    text = page.inner_text('#waiting')
    check('open points are listed by type (BL-078): the question before the check', 'Q-002' in text and 'Q-009' in text and text.index('Q-009') < text.index('Q-002'), text)
    check('a question answered on a branch is no longer waiting', 'Q-006' not in text and 'Q-001' not in text)
    check('the age of a question is shown', 'asked 4 days ago' in text and 'asked today' in text)
    check('the tab shows how many are waiting', page.inner_text('#count-waiting') == '2')

    # --- throughput ---
    tab(page, 'throughput')
    stats = page.eval_on_selector_all('#throughput .stat', 'els => els.map(e => e.querySelector(".stat-label").textContent + ": " + e.querySelector(".stat-value").textContent)')
    check('lead time is the median from created to Done', 'Lead time: 7 days' in stats, stats)
    check('build time is the median from In progress to Owner check', 'Build: 3.5 days' in stats)
    check('owner check time is the median from Owner check to Done', 'Owner check: 3 days' in stats)
    note = page.eval_on_selector_all('#throughput .stat', 'els => els.map(e => e.textContent)')
    check('BL-051 the Build tile says what it measures: In progress to Ready for release', any('In progress to Ready for release' in s for s in note) and not any('In progress to Owner check' in s for s in note), note)
    page.click('#throughput button.link')
    rows = page.eval_on_selector_all('#throughput table tbody tr', 'rs => rs.map(r => [...r.cells].map(c => c.textContent))')
    check('the table has 8 weeks', len(rows) == 8, rows)
    check('items per week to Owner check and Done', rows[-3] == ['Nov 30', '1', '0'] and rows[-2] == ['Dec 7', '0', '1'] and rows[-1] == ['Dec 14', '1', '0'], rows)
    page.click('#throughput button.link')
    page.locator('#throughput rect.hit').last.hover()
    check('hovering a week shows its numbers', 'Week of Dec 14' in page.inner_text('#tooltip') and 'Reached Owner check: 1' in page.inner_text('#tooltip'))

    # --- details, and text from the repository stays text ---
    tab(page, 'conveyor')
    card(page, 'BL-002').click()
    dlg = page.inner_text('#details')
    check('the details show no empty values', 'null' not in dlg and 'undefined' not in dlg, dlg[:300])
    check('the details show the log and the open points', 'Q-002: Check BL-002 on the phone' in dlg and 'Status: `testing`' in dlg, dlg)
    href = page.get_attribute('#details a', 'href')
    check('the details link to the item on GitHub', href == f'https://github.com/{REPO}/blob/master/docs/backlog/BL-002-item.md', href)
    page.click('#details-close')
    card(page, 'BL-003').click()
    check('an item from a branch links to that branch', page.get_attribute('#details a', 'href') == f'https://github.com/{REPO}/blob/claude/agent-x/docs/backlog/BL-003-item.md')
    page.click('#details-close')
    page.click('.out summary')
    check('titles are shown as text, never as HTML', '<b>bold</b> title' in page.inner_text('.out') and page.locator('.out .card b').count() == 0)

    # BL-087: a thin moving line at the top while the dashboard refreshes, gone after
    check('BL-087 no line at the top while nothing refreshes', page.locator('#progress-line').is_hidden())
    mock['hold'] = []; page.click('#refresh'); page.wait_for_selector('#progress-line.on')
    moving = page.eval_on_selector('#progress-line span', 'e => getComputedStyle(e).animationName')
    check('BL-087 while it refreshes a thin line moves at the top', page.is_visible('#progress-line') and moving == 'progress-move' and page.eval_on_selector('#progress-line', 'e => e.getBoundingClientRect().height') <= 4, moving)
    held, mock['hold'] = mock['hold'], None
    for r in held: answer(r)
    page.wait_for_selector('#progress-line', state='hidden')
    check('BL-087 when the refresh ends the line fades away', not page.is_visible('#progress-line'))
    page.emulate_media(reduced_motion='reduce'); mock['hold'] = []; page.click('#refresh'); page.wait_for_selector('#progress-line.on')
    check('BL-087 with "reduce motion" the line does not move', page.eval_on_selector('#progress-line span', 'e => getComputedStyle(e).animationName') == 'none')
    held, mock['hold'] = mock['hold'], None
    for r in held: answer(r)
    page.wait_for_selector('#progress-line', state='hidden'); page.emulate_media(reduced_motion='no-preference')

    # --- refreshing: cheap, and new pushes appear within a minute ---
    before = len(mock['requests'])
    page.click('#refresh'); page.wait_for_function("!document.querySelector('#status').textContent.includes('refreshing')")
    check('a refresh without new pushes costs one request', len(mock['requests']) - before == 1, mock['requests'][before:])
    repo = mock['repo']
    repo['branches']['claude/agent-x'] = 'x3'
    repo['compare']['x3'] = repo['compare']['x2'] + [commit('x3', '2026-12-19T11:30:00Z', 'BL-003 Fix the review')]
    repo['contents']['x3'] = agent_backlog()
    page.clock.run_for(61000)
    page.wait_for_function("document.querySelector('#conveyor .card[data-id=\"BL-003\"]').textContent.includes('3 commits')")
    check('a new push appears by itself within a minute', '3 commits' in card(page, 'BL-003').inner_text())
    check('the status says when it was updated', 'Updated' in page.inner_text('#status'))

    # --- BL-039, BL-067: it opens on the cards, Waiting for you first; a section in the address still opens that section ---
    tab(page, 'conveyor')
    page.goto(APP); page.wait_for_selector('#home .home-card')
    cards = page.eval_on_selector_all('#home .home-card', 'cs => cs.map(c => c.dataset.tab)')
    check('BL-067 a fresh start opens on the cards, not on the section used last', page.is_visible('#home') and not page.is_visible('#conveyor') and not page.is_visible('#waiting') and cards[0] == 'waiting', cards)
    check('BL-067 every section has its card', cards == ['waiting', 'conveyor', 'agents', 'stuck', 'throughput', 'server', 'incidents', 'database', 'infrastructure'], cards)
    check('BL-067 the counts on the cards are those of the sections', page.inner_text('#count-waiting') == '2' and page.inner_text('#count-stuck') == '2', (page.inner_text('#count-waiting'), page.inner_text('#count-stuck')))
    check('BL-067 Waiting for you is highlighted while something waits', 'attention' in page.get_attribute('#home [data-tab=waiting]', 'class') and '2 points for you' in page.inner_text('#home [data-tab=waiting]'))
    # BL-076: an icon and a colour per card; a red mark with the number and why while a section needs the owner
    looks = page.eval_on_selector_all('#home .home-card', "cs => cs.map(c => [c.querySelector('.home-icon svg') ? 1 : 0, getComputedStyle(c.querySelector('.home-icon')).color])")
    check('BL-076 every card has its own icon and colour', all(i for i, _ in looks) and len({c for _, c in looks}) == 9, looks)
    mark = lambda t: (page.is_visible(f'#mark-{t}'), page.inner_text(f'#mark-{t}') if page.is_visible(f'#mark-{t}') else '', page.inner_text(f'#line-{t}'))
    check('BL-076 a card whose section needs you has a red mark, the number and why', mark('waiting') == (True, '2', '2 points for you') and mark('stuck') == (True, '2', '2 items stuck or blocked') and mark('conveyor') == (True, '1', '1 item blocked'), [mark(t) for t in ('waiting', 'stuck', 'conveyor')])
    check('BL-076 a calm card has no mark and keeps its own line', mark('agents') == (False, '', 'Who works on what') and mark('database')[0] is False, mark('agents'))
    page.set_viewport_size({'width': 1200, 'height': 800})
    check('BL-076 the side menu on a wide screen shows the marks too', page.is_visible('#mark-waiting') and page.is_visible('#mark-stuck') and page.is_visible('#line-stuck'))
    page.set_viewport_size({'width': 390, 'height': 844}); tab(page, 'home')
    check('BL-067 no sideways scrolling on the cards at 360 px', (page.set_viewport_size({'width': 360, 'height': 800}) or True) and page.evaluate('document.documentElement.scrollWidth <= 360'), page.evaluate('document.documentElement.scrollWidth'))
    page.set_viewport_size({'width': 390, 'height': 400}); page.evaluate('window.scrollTo(0, 150)'); y = page.evaluate('window.scrollY')
    page.click('#home [data-tab=stuck]'); page.wait_for_timeout(100)
    check('BL-067 a card opens its section, with a Back button and no cards', page.is_visible('#stuck') and page.is_visible('#back') and not page.is_visible('#home') and page.url.endswith('#stuck'))
    page.click('#back'); page.wait_for_timeout(200)
    check('BL-067 Back returns to the cards at the same place', page.is_visible('#home') and not page.is_visible('#stuck') and page.evaluate('window.scrollY') == y, (y, page.evaluate('window.scrollY')))
    page.click('#home [data-tab=agents]'); page.wait_for_timeout(100); page.go_back(); page.wait_for_timeout(200)
    check('BL-067 the phone\'s Back gesture returns to the cards too', page.is_visible('#home') and not page.is_visible('#agents'))
    page.set_viewport_size({'width': 390, 'height': 844})
    page.goto(APP + '#server'); page.reload(); page.wait_for_selector('#server:not([hidden])')
    check('BL-067 a link to #server opens Server; Back from it opens the cards', page.is_visible('#server') and not page.is_visible('#home') and (page.click('#back') or True) and page.wait_for_timeout(100) is None and page.is_visible('#home'))
    page.set_viewport_size({'width': 1200, 'height': 800}); page.wait_for_timeout(200)
    check('BL-067 on a wide screen the cards are a menu at the left, next to Waiting for you', page.is_visible('#home') and page.is_visible('#waiting') and not page.is_visible('#back')
          and page.eval_on_selector('#home', 'e => e.getBoundingClientRect().right') <= page.eval_on_selector('#waiting', 'e => e.getBoundingClientRect().left'))
    page.click('#home [data-tab=conveyor]'); page.wait_for_timeout(100)
    check('BL-067 the menu stays and marks the open section', page.is_visible('#home') and page.is_visible('#conveyor') and page.get_attribute('#home [data-tab=conveyor]', 'aria-current') == 'page')
    page.set_viewport_size({'width': 390, 'height': 844}); page.wait_for_timeout(200)
    page.goto(APP + '#conveyor'); page.reload(); page.wait_for_selector('#conveyor .card')
    check('an address with a tab opens that tab', page.is_visible('#conveyor') and not page.is_visible('#waiting'))
    tab(page, 'agents'); page.click('#settings-btn'); page.click('#settings-close')
    check('switching tabs works as before', page.is_visible('#agents'))
    page.goto(APP + '#waiting'); page.wait_for_selector('#waiting li', state='attached')
    head = page.locator('#waiting .questions li', has_text='Q-002').locator('.item-link')
    check('a question shows the number and title of its item', head.count() == 1 and head.inner_text().startswith('BL-002 '), head.all_inner_texts())
    page.set_viewport_size({'width': 390, 'height': 300}); head.scroll_into_view_if_needed(); page.evaluate('window.scrollBy(0, -20)'); y = page.evaluate('window.scrollY')
    head.click()
    check('a tap on the item opens its details', page.is_visible('#details') and page.inner_text('#details-title').startswith('BL-002 '), page.inner_text('#details-title'))
    page.click('#details-close')
    check('Close returns to the same place in the list', not page.is_visible('#details') and page.is_visible('#waiting') and page.evaluate('window.scrollY') == y, (y, page.evaluate('window.scrollY')))
    page.set_viewport_size({'width': 390, 'height': 844})

    # --- offline: the last data with its time ---
    mock['offline'] = True
    page.goto(APP + '#conveyor'); page.reload(); page.wait_for_function("document.querySelector('#status').textContent.includes('offline')")
    check('offline it shows the saved data and says so', card(page, 'BL-001').count() == 1 and 'offline' in page.inner_text('#status'))
    mock['offline'] = False

    # --- an expired token later ---
    mock['tokens']['good'] = 401
    page.click('#refresh'); page.wait_for_selector('#token-view:not([hidden])')
    check('an expired token leads back to the token screen with the reason', 'wrong, expired or revoked' in page.inner_text('#token-error'))
    mock['tokens']['good'] = 'ok'
    page.fill('#token-input', 'good'); page.click('#token-form button'); page.wait_for_selector('#waiting li, #conveyor .card')

    # --- forget the token ---
    page.click('#settings-btn'); page.click('#forget')
    keys = page.evaluate("Object.keys(localStorage).filter(k => k.startsWith('idp_factory_dashboard_') && k !== 'idp_factory_dashboard_tab_v1')")
    check('Forget token removes the token and the saved data', keys == [] and page.is_visible('#token-view'), keys)
    check('after Forget no backlog data is in the page', page.locator('.card').count() == 0)
    check('no script errors', not errors, errors)
    ctx.close()

    # --- with the real Content-Security-Policy the dashboard works and breaks no rule ---
    mock['repo'] = initial_repo()
    ctx, page, errors = open_page(b, csp=True)
    violations = []
    page.on('console', lambda m: violations.append(m.text) if 'Content Security Policy' in m.text else None)
    page.fill('#token-input', 'good'); page.click('#token-form button'); page.wait_for_selector('#conveyor .card')
    tab(page, 'throughput'); page.click('#throughput button.link'); page.wait_for_timeout(300)
    check('the page keeps a Content-Security-Policy that allows only api.github.com and the phone server', "connect-src 'self' https://api.github.com https://idp-tracker.g0fin.workers.dev;" in (page.get_attribute('meta[http-equiv=Content-Security-Policy]', 'content') or ''))
    check('with that policy everything works and nothing is blocked', card(page, 'BL-001').count() == 1 and not violations and not errors, (violations, errors))
    ctx.close()

    # --- master without backlog.json yet ---
    mock['repo'] = initial_repo()
    mock['repo']['contents'] = {}
    ctx, page, errors = open_page(b)
    page.fill('#token-input', 'good'); page.click('#token-form button'); page.wait_for_selector('#conveyor .empty')
    check('without backlog.json the dashboard says what is missing', 'no docs/backlog/backlog.json' in page.inner_text('#conveyor'))
    ctx.close()

    # --- releases (BL-032): a release branch, a built item, agent branches made from release ---
    repo = initial_repo()
    bk = copy.deepcopy(MASTER_BACKLOG)
    bk['items'].append(item('BL-009', 'built', 'ready-for-release', '2026-12-12', [('2026-12-12', 'refining'), ('2026-12-14', 'in-progress'), ('2026-12-18', 'built')],
                           checks=['Open the app on the phone and see the new menu', 'Swipe <b>back</b> (test: tests/e2e.py › BL-069 Escape (or Back) goes one step back)', 'It feels right (by hand only: a real finger)']))
    repo['contents']['m6'] = bk
    repo['branches']['release'] = 'r2'
    repo['compare']['r2'] = [commit('r1', '2026-12-18T09:00:00Z', 'BL-009 Build the menu'), commit('r2', '2026-12-18T10:00:00Z', "Merge branch 'claude/agent-q' into release")]
    mock['repo'] = repo; mock['requests'] = []
    ctx, page, errors = open_page(b, token='good')
    check('built items are in the column Ready for release, between Build and Owner check', column_ids(page, 'ready-for-release') == ['BL-009'] and
          page.eval_on_selector_all('#conveyor .column', 'els => els.map(e => e.dataset.stage)').index('ready-for-release') == page.eval_on_selector_all('#conveyor .column', 'els => els.map(e => e.dataset.stage)').index('build') + 1)
    check('commits on the branch release count as iterations', '1 commit' in card(page, 'BL-009').inner_text(), card(page, 'BL-009').inner_text())
    cmp = [u for u in mock['requests'] if '/compare/' in u]
    check('release is compared with master, agent branches with release', any('/compare/m6...r2' in u for u in cmp) and any('/compare/r2...x2' in u for u in cmp), cmp)
    tab(page, 'agents')
    text = page.inner_text('#agents')
    check('the Agents tab shows what waits for /release, and release is not an agent', 'release: waiting for /release' in text and 'BL-009' in text and 'not in release' in text, text[:400])
    tab(page, 'conveyor'); card(page, 'BL-009').click()
    check('a built item shows the checks the release will ask', 'Your checks after /release' in page.inner_text('#details') and 'see the new menu' in page.inner_text('#details'))
    notes = page.locator('#details .owner-checks .check-test').all_inner_texts()
    check('BL-074 each check shows the test that covers it, or why only by hand, as text', notes == ['Test: tests/e2e.py › BL-069 Escape (or Back) goes one step back', 'By hand only: a real finger']
          and 'Swipe <b>back</b>' in page.inner_text('#details .owner-checks') and page.locator('#details .owner-checks b').count() == 0, notes)
    page.click('#details-close')
    check('no script errors with a release branch', not errors, errors)
    ctx.close()

    # --- dependencies (BL-043): a badge while one is not done; the details list them and open them ---
    repo = initial_repo()
    bk = copy.deepcopy(MASTER_BACKLOG)
    next(i for i in bk['items'] if i['id'] == 'BL-003')['depends_on'] = ['BL-001', 'BL-002']
    repo['branches'] = {'master': 'm6'}; repo['contents']['m6'] = bk
    mock['repo'] = repo
    ctx, page, errors = open_page(b, token='good')
    t = card(page, 'BL-003').locator('.badges').text_content()
    check('BL-050 a dependency in Owner check is shown as "after", not "waits for" (the rule of /work)', 'after BL-002' in t and '⛓' not in t and 'BL-001' not in t, t)
    card(page, 'BL-003').click()
    deps = page.locator('#details .detail-deps li')
    check('BL-043 the details list each dependency with its title and stage', deps.count() == 2 and 'BL-001 Item BL-001 · Done' in deps.nth(0).inner_text() and 'BL-002 Item BL-002 · Owner check' in deps.nth(1).inner_text(), deps.all_inner_texts())
    deps.nth(1).locator('button').click()
    check('BL-043 a tap on a dependency opens its details', page.is_visible('#details') and page.inner_text('#details-title') == 'BL-002 Item BL-002', page.inner_text('#details-title'))
    page.click('#details-close')
    two = copy.deepcopy(bk); next(i for i in two['items'] if i['id'] == 'BL-003')['depends_on'] = ['BL-002', 'BL-004']
    done = copy.deepcopy(bk); x = next(i for i in done['items'] if i['id'] == 'BL-002'); x['status'] = 'done'; x['stage'] = 'done'
    repo['branches']['master'] = 'm7'; repo['commits']['m7'] = [commit('m7', '2026-12-17T09:00:00Z', 'BL-003 Two')] + repo['commits']['m6']; repo['contents']['m7'] = two
    page.click('#refresh'); page.wait_for_function("document.querySelector('#conveyor .card[data-id=\"BL-003\"]').textContent.includes('waits for BL-004')")
    b3 = card(page, 'BL-003').locator('.badge', has_text='⛓')
    check('BL-043 a card shows what it waits for (a dependency that is not built)', b3.inner_text() == '⛓ waits for BL-004' and b3.get_attribute('title') == 'Waits for BL-004', (b3.inner_text(), b3.get_attribute('title')))
    check('BL-050 next to it the built dependency is "after"', card(page, 'BL-003').locator('.badge', has_text='after').inner_text() == 'after BL-002')
    three = copy.deepcopy(two); next(i for i in three['items'] if i['id'] == 'BL-003')['depends_on'] = ['BL-004', 'BL-005', 'BL-006']
    repo['branches']['master'] = 'm9'; repo['commits']['m9'] = [commit('m9', '2026-12-17T09:30:00Z', 'BL-003 Three')] + repo['commits']['m7']; repo['contents']['m9'] = three
    page.click('#refresh'); page.wait_for_function("document.querySelector('#conveyor .card[data-id=\"BL-003\"]').textContent.includes('3 items')")
    b3 = card(page, 'BL-003').locator('.badge', has_text='⛓')
    check('BL-043 several dependencies: a count, the names in the tooltip', b3.inner_text() == '⛓ waits for 3 items' and b3.get_attribute('title') == 'Waits for BL-004, BL-005, BL-006', (b3.inner_text(), b3.get_attribute('title')))
    repo['branches']['master'] = 'm8'; repo['commits']['m8'] = [commit('m8', '2026-12-17T10:00:00Z', 'BL-002 Done')] + repo['commits']['m7']; repo['contents']['m8'] = done
    page.click('#refresh'); page.wait_for_function("!document.querySelector('#conveyor .card[data-id=\"BL-003\"]').textContent.includes('3 items')")
    check('BL-043 the badges disappear once the dependency is done', '⛓' not in card(page, 'BL-003').inner_text() and 'after' not in card(page, 'BL-003').inner_text(), card(page, 'BL-003').inner_text())
    check('no script errors with dependencies', not errors, errors)
    ctx.close()

    # --- BL-052: an open item window follows a refresh and keeps a half-typed answer ---
    repo = initial_repo(); repo['branches'] = {'master': 'm6'}; mock['repo'] = repo
    ctx, page, errors = open_page(b, token='good')
    card(page, 'BL-002').click()
    page.locator('#details .q-actions[data-q="Q-002"] button', has_text='Feedback').click()
    page.fill('#details textarea', 'Half typed'); page.locator('#details-title').click()
    moved = copy.deepcopy(MASTER_BACKLOG); x = next(i for i in moved['items'] if i['id'] == 'BL-002')
    x.update(status='done', stage='done'); x['log'].insert(0, {'date': '2026-12-19', 'text': 'checked by the owner. Status: `done`.'})
    repo['branches']['master'] = 'm10'; repo['commits']['m10'] = [commit('m10', '2026-12-19T11:30:00Z', 'BL-002 Done')] + repo['commits']['m6']; repo['contents']['m10'] = moved
    page.evaluate("document.getElementById('refresh').click()")  # the automatic refresh, while the window covers the page
    page.wait_for_function("document.querySelector('#details-content').textContent.includes('checked by the owner')")
    check('BL-052 an open item window shows the new stage and log after a refresh', 'Done' in page.inner_text('#details-content') and page.is_visible('#details'), page.inner_text('#details-content'))
    check('BL-052 a half-typed answer in it survives the refresh', page.locator('#details textarea').count() == 1 and page.input_value('#details textarea') == 'Half typed')
    page.click('#details-close')
    check('no script errors with an open item window', not errors, errors)
    ctx.close()

    # --- BL-056: more than 100 branches come over two pages; the request limit keeps the saved data ---
    repo = initial_repo()
    for i in range(130): repo['branches'][f'claude/many-{i:03d}'] = 'm3'   # merged branches: nothing of their own
    del repo['branches']['claude/agent-x']; repo['branches']['claude/zz-last'] = 'x2'  # the agent's branch is on the second page
    mock['repo'] = repo; mock['requests'].clear()
    ctx, page, errors = open_page(b, token='good')
    pages = [u for u in mock['requests'] if '/branches?' in u]
    check('BL-056 more than 100 branches are read over two pages', len(pages) == 2 and 'page=2' in pages[1], pages)
    check('BL-056 a branch on the second page counts', 'BL-003' in column_ids(page, 'build') and 'zz-last' in card(page, 'BL-003').inner_text())
    mock['ratelimit'] = True
    page.click('#refresh'); page.wait_for_function("document.querySelector('#status').textContent.includes('limit')")
    check('BL-056 the request limit is named and the saved data stays', 'GitHub request limit reached' in page.inner_text('#status') and card(page, 'BL-001').count() == 1, page.inner_text('#status'))
    mock['ratelimit'] = False
    page.click('#refresh'); page.wait_for_function("!document.querySelector('#status').textContent.includes('limit')")
    check('BL-056 after the limit the next refresh works again', 'limit' not in page.inner_text('#status') and not errors, [page.inner_text('#status'), errors])
    ctx.close()

    # --- the owner's actions (BL-030): each one is a new file in the inbox on master ---
    run_actions(b)

    # --- BL-072: /refine from the dashboard ---
    run_refine(b)
    run_work_release(b)
    run_new_marks(b)
    run_folding(b)

    # --- PWA: installable, opens offline ---
    mock['repo'] = initial_repo()
    ctx, page, errors = open_page(b, sw=True, token='good')
    manifest = page.evaluate("fetch('manifest.webmanifest').then(r => r.json())")
    check('the manifest has a name, a start address and icons', manifest['name'] and manifest['start_url'] and len(manifest['icons']) >= 3)
    page.wait_for_function("navigator.serviceWorker.controller !== null || navigator.serviceWorker.ready.then(() => true)")
    page.evaluate("navigator.serviceWorker.ready")
    page.reload(); page.wait_for_function("navigator.serviceWorker.controller !== null")
    ctx.set_offline(True); mock['offline'] = True
    page.reload(); page.wait_for_selector('#conveyor .card')
    check('the installed dashboard opens offline with the last data', card(page, 'BL-001').count() == 1 and 'offline' in page.inner_text('#status'))
    mock['offline'] = False
    ctx.close()


def actions_repo():
    repo = initial_repo()
    b = copy.deepcopy(MASTER_BACKLOG)
    b['questions'] += [q('Q-010', 'BL-002', 'verify', 'open', '2026-12-16', 'Second check of BL-002'),
                       q('Q-011', 'GENERAL', 'action', 'open', '2026-12-16', 'Sent from another device'),
                       q('Q-012', 'GENERAL', 'action', 'open', '2026-12-16', 'Redeploy the script'),
                       {**q('Q-013', 'BL-006', 'decision', 'open', '2026-12-17', 'Do you approve the plan of BL-006?'), 'quick': ['Agreed and go', 'Change something']},
                       {**q('Q-014', 'BL-006', 'question', 'open', '2026-12-17', 'Which colour?'), 'quick': ['A: green', 'B: <b>blue</b>']}]
    next(i for i in b['items'] if i['id'] == 'BL-002')['open_questions'] = ['Q-002', 'Q-010']
    repo['branches'] = {'master': 'm7'}
    repo['commits']['m7'] = [commit('m7', '2026-12-17T09:00:00Z', 'BL-002 Ready')] + repo['commits']['m6']
    repo['contents']['m7'] = b
    repo['inbox'] = {'m7': ['20261219T100000Z-Q-011-abcdef.json']}
    return repo


def buttons(page, qid): return page.locator(f'#waiting .q-actions[data-q="{qid}"]')


def run_actions(b):
    mock['repo'] = actions_repo(); mock['puts'] = []
    ctx, page, errors = open_page(b, token='good')
    tab(page, 'waiting')
    check('a check has OK and Feedback', buttons(page, 'Q-002').locator('button', has_text='OK').count() == 1 and buttons(page, 'Q-002').locator('button', has_text='Feedback').count() == 1)
    check('BL-079 a check also has "Leave it to the agent"', buttons(page, 'Q-002').locator('button', has_text='Leave it to the agent').count() == 1 and buttons(page, 'Q-006').locator('button', has_text='Leave it').count() == 0)
    check('a question has Answer', buttons(page, 'Q-006').locator('button', has_text='Answer').count() == 1)
    check('an action has Done and Answer', buttons(page, 'Q-012').locator('button', has_text='Done').count() == 1)
    check('a question about no item says General and opens nothing', page.locator('#waiting .questions li', has_text='Q-012').locator('.item-link').count() == 0 and 'General' in page.locator('#waiting .questions li', has_text='Q-012').inner_text())
    groups = page.eval_on_selector_all('#open-points .point-group', "gs => gs.map(g => [g.querySelector(':scope > summary').textContent.trim(), [...g.querySelectorAll('[data-q-row]')].map(r => r.dataset.qRow)])")
    check('BL-078 BL-083 open points are grouped: Questions, Decisions, Actions, Checks, each with its count, oldest first',
          groups == [['Questions 2', ['Q-006', 'Q-014']], ['Decisions 1', ['Q-013']], ['Actions 1', ['Q-012']], ['Checks 2', ['Q-002', 'Q-010']]], groups)
    ids = [i for _, g in groups for i in g]
    check('BL-078 a point is in one group only, and a sent one in none', len(ids) == len(set(ids)) and 'Q-011' not in ids, ids)
    # BL-080: a group folds and unfolds by its header, kept on this device; chips jump to a group
    chips = page.eval_on_selector_all('#group-chips .chip', 'cs => cs.map(c => c.textContent)')
    check('BL-080 a row of chips names each group with its count', chips == ['Questions 2', 'Decisions 1', 'Actions 1', 'Checks 2'], chips)
    G = '.point-group[data-group=verify] > summary'
    page.click(G); page.wait_for_timeout(50)
    check('BL-080 a tap on a header folds its group; the count stays', not page.is_visible('.point-group[data-group=verify] ol') and page.inner_text(G + ' .group-count') == '2'
          and page.get_attribute('.point-group[data-group=verify]', 'open') is None)
    page.reload(); page.wait_for_selector('#open-points')
    check('BL-080 a folded group stays folded after a reload', not page.is_visible('.point-group[data-group=verify] ol') and page.is_visible('.point-group[data-group=question] ol'))
    page.evaluate('window.scrollTo(0, 0)'); page.click('#group-chips .chip[data-group=verify]'); page.wait_for_timeout(100)
    top, y, hgt = page.evaluate("[document.querySelector('.point-group[data-group=verify]').getBoundingClientRect().top, window.scrollY, innerHeight]")
    check('BL-080 a chip unfolds its group and scrolls to it', page.is_visible('.point-group[data-group=verify] ol') and y > 0 and 0 <= top < hgt / 2, (top, y, hgt))
    page.click(G); page.wait_for_timeout(50); page.click(G); page.wait_for_timeout(50)
    check('BL-080 a second tap unfolds it again', page.is_visible('.point-group[data-group=verify] ol'))
    # BL-082: groups and items are the same folding block as "Sent, waiting for /refine"
    looks = page.eval_on_selector_all('#open-points details, #sent-points', "ds => ds.map(d => [d.tagName, d.classList.contains('sent-box'), getComputedStyle(d).borderRadius])")
    check('BL-082 every group and every item is a folding block in the look of "Sent, waiting for /refine"', len(looks) >= 6 and all(t == 'DETAILS' and box for t, box, _ in looks), looks)
    I = '.point-group[data-group=question] .item-block[data-item=BL-006]'
    check('BL-082 an item inside a group shows its count', page.get_attribute(I, 'open') == '' and page.inner_text(I + ' > summary .group-count') == '2')
    page.click(I + ' > summary .item-name'); page.wait_for_timeout(50)
    check('BL-082 a tap on an item\'s header folds it', page.get_attribute(I, 'open') is None and not page.is_visible(I + ' ol'))
    page.reload(); page.wait_for_selector('#open-points')
    check('BL-082 a folded item stays folded after a reload, the rest open', page.get_attribute(I, 'open') is None and page.get_attribute('.point-group[data-group=question]', 'open') == '' and page.is_visible('.point-group[data-group=verify] .item-block ol'))
    check('BL-084 a tap on the item\'s name folds and unfolds it, it opens no card', not page.is_visible('#details[open]'))
    page.click(I + ' > summary .open-item'); page.wait_for_selector('#details[open]')
    check('BL-084 the small icon at the right opens the item\'s card, without folding it', 'BL-006' in page.inner_text('#details') and page.get_attribute(I, 'open') is None
          and page.get_attribute(I + ' .open-item', 'aria-label') == 'Open BL-006')
    page.keyboard.press('Escape'); page.click(I + ' > summary .item-name'); page.wait_for_timeout(50)
    page.click('#sent-points summary')
    check('BL-071 points already sent are apart, folded, under "Sent, waiting for /refine"', 'Sent, waiting for /refine (1)' in page.inner_text('#sent-points summary') and page.locator('#open-points [data-q-row="Q-011"]').count() == 0)
    check('an action already in the inbox shows as being applied, without buttons', 'Sent; the next /refine applies it' in buttons(page, 'Q-011').inner_text() and buttons(page, 'Q-011').locator('button').count() == 0)

    # BL-071: the owner's numbers at the top; they follow what he sends
    value = lambda i: page.locator('#owner-numbers .stat').nth(i).locator('.stat-value').inner_text()
    labels = page.locator('#owner-numbers .stat-label').all_inner_texts()
    check('BL-071 a line of numbers: today, 7 days, in total, waiting', labels == ['Today', '7 days', 'In total', 'Waiting'] and value(3) == page.inner_text('#count-waiting'), (labels, value(3)))
    today0, total0 = int(value(0)), int(value(2))
    # OK needs a second tap
    buttons(page, 'Q-002').locator('button', has_text='OK').click()
    check('one tap on OK sends nothing and asks to confirm', not mock['puts'] and 'Tap again' in buttons(page, 'Q-002').inner_text())
    page.clock.run_for(5000)
    check('the confirmation goes away by itself', 'Tap again' not in buttons(page, 'Q-002').inner_text())
    buttons(page, 'Q-002').locator('button', has_text='OK').click(); buttons(page, 'Q-002').locator('button', has_text='Tap again').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-002\"]').textContent.includes('Sent')")
    put = mock['puts'][-1] if mock['puts'] else {}
    check('a passed check is one new file in the inbox on master', len(mock['puts']) == 1 and re.fullmatch(r'\d{8}T\d{6}Z-Q-002-[0-9a-f]{6}\.json', put.get('name', '')) and put['branch'] == 'master', put)
    check('BL-071 a check passed here counts at once today and in total', int(value(0)) > today0 and int(value(2)) > total0 and 'passed' in page.inner_text('#owner-numbers'), (value(0), today0))
    f = put.get('file', {})
    check('the file says what was decided', f.get('schema') == 1 and f.get('type') == 'check' and f.get('question') == 'Q-002' and f.get('verdict') == 'pass' and f.get('device') == 'dashboard ' + VERSION, f)
    check('the commit is named BL-000, so it is not an iteration', put.get('message') == 'BL-000 Dashboard: Q-002 passed', put.get('message'))
    check('after sending it says it is being applied', 'Sent; the next /refine applies it' in buttons(page, 'Q-002').inner_text() and buttons(page, 'Q-002').locator('button').count() == 0)
    badges = lambda pg, iid: pg.locator(f'#conveyor .card[data-id="{iid}"] .badges').text_content()
    t = badges(page, 'BL-002')
    check('BL-042 with one of two points answered the card counts only the open one, next to the sent one', '? 1 open point' in t and '✓ 1 sent' in t, t)

    # Feedback needs words; a half-typed answer survives a refresh
    buttons(page, 'Q-010').locator('button', has_text='Feedback').click()
    send = buttons(page, 'Q-010').locator('button', has_text='Send')
    check('feedback cannot be sent empty', send.is_disabled())
    buttons(page, 'Q-010').locator('textarea').fill('Кнопка «Оновити» не з\'являється')
    page.click('#waiting .intro')
    page.clock.run_for(61000); page.wait_for_timeout(300)
    check('a half-typed feedback survives the refresh', buttons(page, 'Q-010').locator('textarea').input_value() == 'Кнопка «Оновити» не з\'являється')
    buttons(page, 'Q-010').locator('button', has_text='Send').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-010\"]').textContent.includes('Sent')")
    f = mock['puts'][-1]['file']
    check('feedback is sent word for word, in any language', f['verdict'] == 'fail' and f['text'] == 'Кнопка «Оновити» не з\'являється' and mock['puts'][-1]['message'] == 'BL-000 Dashboard: Q-010 did not pass', f)
    t = badges(page, 'BL-002')
    check('BL-042 with every point answered the card has no yellow badge, only All answered', t == '✓ All answered, waiting for /refine', t)
    still = page.eval_on_selector_all('#waiting .questions .q-actions', "els => els.filter(e => !e.textContent.includes('Sent')).length")
    check('BL-042 answered points no longer count on the tab', page.inner_text('#count-waiting') == str(still) and still == 4, (page.inner_text('#count-waiting'), still))
    mock['repo']['inbox']['m7'] = mock['repo']['inbox']['m7'] + [x['name'] for x in mock['puts']]
    ctx2, page2, _ = open_page(b, token='good')
    t = badges(page2, 'BL-002')
    check('BL-042 on another device the answers in the inbox count as sent', t == '✓ All answered, waiting for /refine', t)
    ctx2.close()

    # Answer
    buttons(page, 'Q-006').locator('button', has_text='Answer').click()
    buttons(page, 'Q-006').locator('textarea').fill('agreed and go')
    buttons(page, 'Q-006').locator('button', has_text='Send').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-006\"]').textContent.includes('Sent')")
    f = mock['puts'][-1]['file']
    check('an answer is sent as an answer', f['type'] == 'answer' and f['question'] == 'Q-006' and f['text'] == 'agreed and go' and 'verdict' not in f, f)

    # Offline: queued on the device, sent when the connection is back
    mock['offline'] = True
    buttons(page, 'Q-012').locator('button', has_text='Done').click(); buttons(page, 'Q-012').locator('button', has_text='Tap again').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-012\"]').textContent.includes('Waiting for a connection')")
    check('offline an action waits on the device', 'Waiting for a connection' in buttons(page, 'Q-012').inner_text() and len(mock['puts']) == 3)
    page.reload(); page.wait_for_selector('#waiting li', state='attached')
    check('a waiting action survives closing the dashboard', 'Waiting for a connection' in buttons(page, 'Q-012').text_content())
    mock['offline'] = False
    page.click('#refresh')
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-012\"]').textContent.includes('Sent')")
    check('it is sent when the connection is back', len(mock['puts']) == 4 and mock['puts'][-1]['file']['text'] == 'Done.', mock['puts'][-1:])

    # The source applied the actions: the questions are answered, one file could not be applied
    repo = mock['repo']
    applied = copy.deepcopy(repo['contents']['m7'])
    for x in applied['questions']:
        if x['id'] in ('Q-002', 'Q-010', 'Q-006'): x['status'] = 'answered'
    next(i for i in applied['items'] if i['id'] == 'BL-002')['open_questions'] = []
    applied['inbox_failed'] = [{'file': 'docs/backlog/inbox/failed/' + mock['puts'][3]['name'], 'question': 'Q-012', 'type': 'answer', 'text': 'Done.', 'error': 'Q-012 is already answered'}]
    repo['branches']['master'] = 'm8'
    repo['commits']['m8'] = [commit('m8', '2026-12-19T12:01:00Z', 'BL-000 Inbox: Q-002 passed')] + repo['commits']['m7']
    repo['contents']['m8'] = applied
    repo['inbox']['m8'] = []
    page.click('#refresh'); page.wait_for_function("!document.querySelector('#waiting').textContent.includes('Q-010')")
    text = page.inner_text('#waiting')
    check('applied answers leave the list', 'Q-002' not in text.split('Could not be applied')[-1] and 'Q-006' not in text)
    t = badges(page, 'BL-002')
    check('BL-042 once /refine applied the answers the grey badge is gone', 'sent' not in t and 'answered' not in t and 'open point' not in t, t)
    check('an action that could not be applied is shown with the reason', 'Could not be applied' in text and 'Q-012 is already answered' in text, text[:400])
    left = page.evaluate("JSON.parse(localStorage.getItem('idp_factory_dashboard_outbox_v1') || '[]').map(a => a.question)")
    check('the device forgets actions once they are applied', left == [], left)

    # BL-071: "+ Add idea" floats on every page and opens a text box
    on_every = []
    for t in ('waiting', 'conveyor', 'server', 'throughput'):
        tab(page, t); on_every.append(page.is_visible('#idea-fab'))
    tab(page, 'waiting')
    check('BL-071 the idea button floats on every page, and no longer sits in Waiting for you', all(on_every) and page.locator('#waiting #ideas').count() == 0, on_every)
    page.click('#idea-fab'); page.wait_for_timeout(250)
    check('BL-071 a tap opens a floating text box, ready to type', page.is_visible('#idea-panel') and 'shown' in page.get_attribute('#idea-panel', 'class') and page.evaluate("document.activeElement.closest('#idea-panel') !== null"))
    page.keyboard.press('Escape'); page.wait_for_timeout(300)
    check('BL-071 Escape closes it', not page.is_visible('#idea-panel') and page.get_attribute('#idea-fab', 'aria-expanded') == 'false')
    # Ideas (BL-027): one text, a new inbox file; listed until an agent run files it and turns it into an item
    page.click('#idea-fab'); page.wait_for_timeout(250)
    send = page.locator('#ideas button', has_text='Send')
    check('an idea cannot be sent empty', send.is_disabled())
    page.fill('#ideas textarea', 'Темна тема | для ночі\nі більший шрифт')
    page.click('#ideas button:has-text("Send")')
    page.wait_for_function("document.querySelector('#ideas').textContent.includes('Waiting for /refine')")
    put = mock['puts'][-1]; first = put['name']
    check('an idea is a new file in the inbox, word for word', re.fullmatch(r'\d{8}T\d{6}Z-IDEA-[0-9a-f]{6}\.json', put['name']) and put['file'] == {**put['file'], 'schema': 1, 'type': 'idea', 'text': 'Темна тема | для ночі\nі більший шрифт'} and 'question' not in put['file'] and put['message'] == 'BL-000 Dashboard: new idea', put)
    check('the idea is listed as sent, with its text', 'Темна тема | для ночі' in page.inner_text('#ideas') and page.locator('#ideas > .q-form textarea').count() == 0)
    # BL-077: each sent idea is a card of its own: two lines (tap for all), when, its state
    c = page.locator(f'#ideas .idea-card[data-file="{first}"]')
    check('BL-077 a sent idea is a card of its own with its time and state', c.count() == 1 and 'Waiting for /refine' in c.inner_text() and 'Dec 19' in c.inner_text() and c.locator('.idea-text').count() == 1, c.inner_text() if c.count() else '')
    h1, lines = c.locator('.idea-text').evaluate("e => [e.getBoundingClientRect().height, parseFloat(getComputedStyle(e).lineHeight)]")
    check('BL-084 a sent idea shows its whole text, its lines kept, without a tap', c.locator('.idea-text').inner_text() == 'Темна тема | для ночі\nі більший шрифт' and h1 >= 1.9 * lines, (h1, lines))
    # Edit: the same file in the inbox gets the new text
    c.locator('button', has_text='Edit').click()
    check('BL-077 Edit opens the text of the idea', c.locator('textarea').input_value() == 'Темна тема | для ночі\nі більший шрифт')
    c.locator('textarea').fill('Темна тема для ночі'); c.locator('button', has_text='Save').click()
    page.wait_for_function(f"document.querySelector('#ideas .idea-card[data-file=\"{first}\"] .idea-text') && document.querySelector('#ideas .idea-card[data-file=\"{first}\"] .idea-text').textContent === 'Темна тема для ночі'")
    put = mock['puts'][-1]
    check('BL-077 Save writes the same file again with the new text, so /refine sees only that', put['name'] == first and put['sha'] and put['file']['text'] == 'Темна тема для ночі' and put['file']['type'] == 'idea' and put['message'] == 'BL-000 Dashboard: idea changed' and mock['filedata'][first]['file']['text'] == 'Темна тема для ночі', put)
    # Delete: the file leaves the inbox
    page.fill('#ideas > .q-form textarea', 'Second idea') if page.locator('#ideas > .q-form textarea').count() else (page.click('#ideas .add-idea'), page.fill('#ideas > .q-form textarea', 'Second idea'))
    page.click('#ideas > .q-form button:has-text("Send")'); page.wait_for_function("document.querySelectorAll('#ideas .idea-card').length === 2 && document.querySelector('#ideas').textContent.split('Waiting for /refine').length === 3")
    second = mock['puts'][-1]['name']; c2 = page.locator(f'#ideas .idea-card[data-file="{second}"]')
    c2.locator('button', has_text='Delete').click(); c2.locator('button', has_text='Tap again').click()
    page.wait_for_function("document.querySelector('#ideas').textContent.includes('Idea deleted.')")
    check('BL-077 Delete takes the idea out of the inbox', [d['name'] for d in mock.get('deletes', [])] == [second] and second not in mock['filedata'] and 'Second idea' not in page.inner_text('#ideas'), mock.get('deletes'))
    # /refine took an idea while it was being changed: nothing is lost, it is filed as it was
    page.click('#ideas .add-idea'); page.fill('#ideas > .q-form textarea', 'Third idea'); page.click('#ideas > .q-form button:has-text("Send")')
    page.wait_for_function("document.querySelector('#ideas').textContent.includes('Third idea')"); page.wait_for_timeout(100)
    third = mock['puts'][-1]['name']; c3 = page.locator(f'#ideas .idea-card[data-file="{third}"]')
    c3.locator('button', has_text='Edit').click(); c3.locator('textarea').fill('Third idea, changed')
    del mock['filedata'][third]; puts = len(mock['puts'])
    c3.locator('button', has_text='Save').click(); page.wait_for_function("document.querySelector('#ideas').textContent.includes('already taken')")
    check('BL-077 an idea /refine took in the meantime is not changed: the card says it was filed as it was', len(mock['puts']) == puts and 'filed as it was' in page.inner_text('#ideas'))
    # The agent run took the files and filed the first idea in INTAKE.md
    filed = copy.deepcopy(repo['contents']['m8']); filed['ideas'] = [{'date': '2026-12-19', 'text': 'Темна тема для ночі', 'item': '-', 'result': 'to process'}, {'date': '2026-12-18', 'text': 'Older idea', 'item': 'BL-042', 'result': 'BL-042'}]
    repo['branches']['master'] = 'm9'
    repo['commits']['m9'] = [commit('m9', '2026-12-19T12:05:00Z', 'BL-000 Inbox: 1 idea filed')] + [commit('c%d' % k, '2026-12-19T12:02:00Z', 'BL-000 Dashboard: new idea') for k in range(1, len(mock['puts']) + 1)] + repo['commits']['m8']
    other = '20261219T120500Z-IDEA-0a0b0c.json'
    mock['filedata'][other] = {'file': {'schema': 1, 'type': 'idea', 'text': 'From the <b>phone</b>', 'at': '2026-12-19T11:00:00Z'}, 'sha': 'o1'}
    repo['contents']['m9'] = filed; repo['inbox']['m9'] = [other]
    page.click('#refresh'); page.wait_for_function("document.querySelector('#ideas').textContent.includes('Filed') && document.querySelector('#ideas').textContent.includes('From the')")
    text = page.inner_text('#ideas')
    check('a filed idea is shown until it becomes an item, and the device forgets its copy', 'Filed; the next /refine makes it an item' in text and first not in page.evaluate("localStorage.getItem('idp_factory_dashboard_outbox_v1')"), text)
    check('BL-077 a filed idea names its item and cannot be edited', 'Filed as BL-042' in text and page.locator('#ideas .idea-card', has_text='Older idea').locator('button').count() == 0, text)
    oc = page.locator(f'#ideas .idea-card[data-file="{other}"]')
    check('BL-077 an idea sent from another device shows its text, as text, and can be edited too', oc.count() == 1 and 'From the <b>phone</b>' in oc.inner_text() and 'from another device' in oc.inner_text() and oc.locator('b').count() == 0 and oc.locator('button', has_text='Edit').count() == 1, oc.inner_text() if oc.count() else '')
    check('ideas are not counted as open points', page.inner_text('#count-waiting') == '5', page.inner_text('#count-waiting'))
    # BL-086: the ideas waiting for /refine are in the Intake column of the Conveyor
    tab(page, 'conveyor'); page.wait_for_selector(f'#conveyor .column[data-stage=intake] .idea-intake[data-idea="{other}"]:has-text("From the")')
    col = page.locator('#conveyor .column[data-stage=intake]'); ctext = col.inner_text()
    n_ideas = col.locator('.idea-intake').count()
    check('BL-086 Intake shows the ideas waiting for /refine, as text, and not the ones already made into an item', 'Темна тема для ночі' in ctext and 'From the <b>phone</b>' in ctext
          and col.locator('b').count() == 0 and 'Older idea' not in ctext and 'waits for /refine' in ctext, ctext)
    check('BL-086 the Intake count counts them', col.locator('.column-head .count').inner_text() == str(n_ideas + col.locator('.card:not(.idea-intake)').count()) and n_ideas >= 2, (n_ideas, ctext))
    if page.is_visible('#idea-panel'): page.click('#idea-close'); page.wait_for_selector('#idea-panel', state='hidden')
    col.locator(f'.idea-intake[data-idea="{other}"]').click(); page.wait_for_selector('#idea-panel:not([hidden])')
    check('BL-086 a tap on an idea in Intake opens it in the + window, with Edit', page.locator(f'#ideas .idea-card[data-file="{other}"] button', has_text='Edit').count() == 1)
    page.click('#idea-close'); page.wait_for_selector('#idea-panel', state='hidden'); page.click('#idea-fab'); tab(page, 'waiting')
    # BL-073: quick answers written by the agent are buttons; one tap answers
    labels = buttons(page, 'Q-013').locator('button').all_inner_texts()
    check('BL-073 a question that needs only agreement shows its short answers as buttons', labels == ['Agreed and go', 'Change something'], labels)
    labels = buttons(page, 'Q-014').locator('button').all_inner_texts()
    check('BL-073 a question with options shows them as buttons, as text, with Other answer', labels == ['A: green', 'B: <b>blue</b>', 'Other answer'] and buttons(page, 'Q-014').locator('b').count() == 0, labels)
    check('BL-073 a point without quick answers keeps its buttons as before', buttons(page, 'Q-012').locator('button').all_inner_texts() == ['Done', 'Answer'], buttons(page, 'Q-012').locator('button').all_inner_texts())
    puts = len(mock['puts'])
    buttons(page, 'Q-014').locator('button', has_text='A: green').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-014\"]').textContent.includes('Sent')")
    check('BL-073 one tap sends that answer, as a typed one', len(mock['puts']) == puts + 1 and mock['puts'][-1]['file']['question'] == 'Q-014' and mock['puts'][-1]['file']['text'] == 'A: green', mock['puts'][-1:])
    buttons(page, 'Q-013').locator('button', has_text='Change something').click()
    check('BL-073 "Change something" opens the text box and sends nothing', buttons(page, 'Q-013').locator('textarea').count() == 1 and len(mock['puts']) == puts + 1)
    ctx.close()

    # Read-only token

    mock['repo'] = actions_repo(); mock['puts'] = []; mock['files'] = set()
    mock['tokens']['good'] = 'ok'
    ctx, page, errors2 = open_page(b, token='readonly')
    tab(page, 'waiting')
    buttons(page, 'Q-006').locator('button', has_text='Answer').click()
    buttons(page, 'Q-006').locator('textarea').fill('yes')
    buttons(page, 'Q-006').locator('button', has_text='Send').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-006\"]').textContent.includes('Not sent')")
    check('a read-only token says what to change', 'Contents: Read and write' in buttons(page, 'Q-006').inner_text() and not mock['puts'])
    mock['tokens']['readonly'] = 'ok'
    buttons(page, 'Q-006').locator('button', has_text='Send again').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-006\"]').textContent.includes('Sent')")
    check('after fixing the token Send again sends it', len(mock['puts']) == 1)

    # The same buttons in the item details
    tab(page, 'conveyor'); card(page, 'BL-002').click()
    check('an item in Owner check has OK and Feedback for each check', page.locator('#details .q-actions[data-q="Q-002"] button', has_text='OK').count() == 1 and page.locator('#details .q-actions[data-q="Q-010"] button', has_text='Feedback').count() == 1)
    page.locator('#details .q-actions[data-q="Q-002"] button', has_text='OK').click(); page.locator('#details .q-actions[data-q="Q-002"] button', has_text='Tap again').click()
    page.wait_for_function("document.querySelector('#details .q-actions[data-q=\"Q-002\"]').textContent.includes('Sent')")
    check('OK in the details sends the check', mock['puts'][-1]['file']['question'] == 'Q-002' and mock['puts'][-1]['file']['verdict'] == 'pass')
    # BL-036: an agent pushes at the same moment; GitHub answers "conflict"
    def tick(seconds):
        for _ in range(seconds * 4): page.clock.run_for(250); page.wait_for_timeout(20)
    page.click('#details-close'); tab(page, 'waiting')
    mock['conflicts'] = [409]; tries = mock['put_tries']
    buttons(page, 'Q-012').locator('button', has_text='Done').click(); buttons(page, 'Q-012').locator('button', has_text='Tap again').click()
    tick(2)
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-012\"]').textContent.includes('Sent')")
    check('a conflict is retried by itself and the action is sent, with no button pressed', len(mock['puts']) == 3 and mock['put_tries'] - tries == 2 and mock['puts'][-1]['file']['question'] == 'Q-012', mock['put_tries'] - tries)
    mock['conflicts'] = [409] * 4; tries = mock['put_tries']
    buttons(page, 'Q-010').locator('button', has_text='Feedback').click()
    buttons(page, 'Q-010').locator('textarea').fill('still broken')
    buttons(page, 'Q-010').locator('button', has_text='Send').click()
    tick(4)
    check('while retrying it does not say Not sent', 'Not sent' not in buttons(page, 'Q-010').inner_text())
    tick(4)
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-010\"]').textContent.includes('Not sent')")
    check('after 3 retries it shows Not sent with Send again, and the action stays saved', mock['put_tries'] - tries == 4 and 'GitHub was busy; send again.' in buttons(page, 'Q-010').inner_text()
          and buttons(page, 'Q-010').locator('button', has_text='Send again').count() == 1
          and 'Q-010' in page.evaluate("JSON.parse(localStorage.getItem('idp_factory_dashboard_outbox_v1') || '[]').map(a => a.question)"), mock['put_tries'] - tries)
    mock['conflicts'] = [422]; puts = len(mock['puts'])
    buttons(page, 'Q-010').locator('button', has_text='Send again').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-010\"]').textContent.includes('Sent;')")
    check('a file that is already there counts as sent, never as a duplicate', len(mock['puts']) == puts)
    hosts = {re.match(r'https?://([^/]+)', u).group(1) for u in mock['requests']}
    check('actions go only to api.github.com', hosts == {'api.github.com'}, hosts)
    check('no script errors while acting', not errors and not errors2, errors + errors2)
    ctx.close()
    mock['tokens']['readonly'] = 'read'


def run_new_marks(b):  # BL-088: "New" on the points not shown on this device yet
    repo = actions_repo(); mock['repo'] = repo
    ctx, page, errors = open_page(b, token='good')
    tab(page, 'waiting', unfold=False); page.wait_for_selector('#open-points')
    check('BL-088 the first visit marks nothing', page.locator('.new-pill').count() == 0 and page.locator('li.is-new').count() == 0)
    bk = copy.deepcopy(repo['contents']['m7'])
    bk['questions'].append(q('Q-801', 'BL-005', 'question', 'open', '2026-12-19', 'A brand new question'))
    repo['contents']['m8'] = bk; repo['branches']['master'] = 'm8'
    page.click('#refresh'); page.wait_for_selector('.point-group[data-group=question] > summary .new-pill')
    G = '.point-group[data-group=question]'
    check('BL-088 a new point marks its group with "1 new"', page.inner_text(G + ' > summary .new-pill') == '1 new' and page.locator('#open-points > details > summary .new-pill').count() == 1)
    page.click(G + ' > summary'); page.wait_for_timeout(50)
    blk = page.locator(G + ' .item-block[data-item="BL-005"]')
    check('BL-088 and its item block with "1 new"', blk.locator('> summary .new-pill').inner_text() == '1 new')
    seen0 = page.evaluate("JSON.parse(localStorage.getItem('idp_factory_dashboard_seen_v1'))")
    check('BL-088 a point in a folded block is not seen yet', 'Q-801' not in seen0)
    blk.locator('> summary').click(); page.wait_for_selector('li.is-new[data-q-row="Q-801"]')
    row = page.locator('li[data-q-row="Q-801"]')
    check('BL-088 the new point shows "New" and a stripe; the others do not', row.locator('.new-pill').inner_text() == 'New' and page.locator('li.is-new').count() == 1)
    page.wait_for_function("JSON.parse(localStorage.getItem('idp_factory_dashboard_seen_v1')).includes('Q-801')")
    check('BL-088 once shown on the screen it is seen, and the mark stays for this visit', row.locator('.new-pill').count() == 1)
    page.reload(); tab(page, 'waiting', unfold=False); page.wait_for_selector('#open-points')
    check('BL-088 on the next visit the marks are gone', page.locator('.new-pill').count() == 0)
    check('BL-088 no script errors', not errors, errors)
    ctx.close()


def run_folding(b):  # BL-080, BL-084: on a first visit everything is folded
    repo = actions_repo(); bk = repo['contents']['m7']
    bk['questions'] += [q(f'Q-{500 + k}', 'BL-002', 'verify', 'open', '2026-12-17', f'Extra check {k}') for k in range(11)]
    bk['questions'] += [q(f'Q-{600 + k}', 'BL-006', 'decision', 'open', '2026-12-17', f'Extra decision {k}') for k in range(11)]
    bk['questions'] += [q('Q-702', 'BL-005', 'verify', 'open', '2026-12-18', 'A check of a newer item'), q('Q-701', 'BL-005', 'verify', 'open', '2026-12-19', 'Its first check')]
    mock['repo'] = repo
    ctx, page, errors = open_page(b, token='good')
    tab(page, 'waiting', unfold=False); page.wait_for_selector('#open-points')
    check('BL-084 on a first visit every group and every item block is folded', page.locator('#open-points details').count() >= 8 and page.locator('#open-points details[open]').count() == 0
          and not page.is_visible('#open-points ol') and page.inner_text('.point-group[data-group=verify] > summary .group-count') == '15')
    page.click('.point-group[data-group=question] > summary'); page.wait_for_timeout(50)
    I = '.point-group[data-group=question] .item-block'
    check('BL-084 an unfolded group shows its items folded', page.locator(I).count() >= 1 and page.locator(I + '[open]').count() == 0 and page.is_visible(I + ' > summary'))
    page.click(I + ' > summary'); page.wait_for_timeout(50)
    check('BL-084 a tap anywhere on an item header unfolds it and opens no card', page.get_attribute(I, 'open') == '' and page.is_visible(I + ' ol') and not page.is_visible('#details[open]'))
    page.reload(); page.wait_for_selector('#open-points')
    check('BL-084 what was unfolded stays so after a reload; the rest stays folded', page.get_attribute(I, 'open') == '' and page.get_attribute('.point-group[data-group=question]', 'open') == ''
          and page.get_attribute('.point-group[data-group=decision]', 'open') is None)
    unfold_all(page)
    # BL-081: points kept together by their item, the newest item first; a sort switch kept on this device
    page.click('#group-chips .chip[data-group=verify]')
    blocks = page.eval_on_selector_all('.point-group[data-group=verify] .item-block', "bs => bs.map(b => [b.dataset.item, b.querySelector('.item-head').textContent, [...b.querySelectorAll('[data-q-row]')].map(r => r.dataset.qRow)])")
    check('BL-081 by default the points of one item are together, in their order, the newest item first, with its heading',
          [b[0] for b in blocks] == ['BL-005', 'BL-002'] and blocks[0][2] == ['Q-701', 'Q-702'] and blocks[0][1].startswith('BL-005 ') and blocks[1][2][:3] == ['Q-002', 'Q-010', 'Q-500'], blocks)
    check('BL-083 no dropdown on the page; sorting is a small icon button with its order in its name', page.locator('#waiting select').count() == 0
          and page.inner_text('#sort-btn').strip() == '' and page.get_attribute('#sort-btn', 'aria-label') == 'Sort: Newest item first' and not page.is_visible('#sort-menu'))
    page.click('#sort-btn')
    check('BL-083 the button opens a menu of the three orders, the chosen one ticked', page.is_visible('#sort-menu') and page.eval_on_selector_all('#sort-menu [role=menuitemradio]', "bs => bs.map(b => [b.dataset.order, b.getAttribute('aria-checked')])")
          == [['newest-item', 'true'], ['oldest-item', 'false'], ['oldest-question', 'false']])
    page.keyboard.press('Escape')
    check('BL-083 Escape closes the menu', not page.is_visible('#sort-menu') and page.get_attribute('#sort-btn', 'aria-expanded') == 'false')
    page.click('#sort-btn'); page.mouse.click(5, 5)
    check('BL-083 a tap outside closes it', not page.is_visible('#sort-menu'))
    page.click('#sort-btn'); page.click('#sort-menu [data-order=oldest-item]')
    check('BL-081 Oldest item first turns the items around', page.eval_on_selector_all('.point-group[data-group=verify] .item-block', 'bs => bs.map(b => b.dataset.item)') == ['BL-002', 'BL-005'])
    page.click('#sort-btn'); page.click('#sort-menu [data-order=oldest-question]'); page.reload(); page.wait_for_selector('#open-points')
    rows = page.eval_on_selector_all('.point-group[data-group=verify] [data-q-row]', 'rs => rs.map(r => r.dataset.qRow)')
    check('BL-081 Oldest question first is the old order without item headings, and the choice is kept after a reload',
          page.get_attribute('#sort-btn', 'aria-label') == 'Sort: Oldest question first' and page.locator('#open-points .item-head').count() == 0 and rows[0] == 'Q-002' and rows.index('Q-702') < rows.index('Q-701'), rows)
    check('BL-080 no script errors', not errors, errors)
    ctx.close()


def run_work_release(b):  # BL-085: Work on top of Queue, Release on top of Ready for release, one run at a time with Refine
    for k in ('refine', 'work', 'release'): mock[k] = {'runs': [], 'dispatches': 0}
    mock['repo'] = actions_repo()
    ctx, page, errors = open_page(b, token='good')
    page.wait_for_selector('#conveyor #work-btn')
    check('BL-085 Work sits at the top of the Queue column, Release at the top of Ready for release', page.locator('#conveyor .column[data-stage=queue] #work-btn').count() == 1
          and page.locator('#conveyor .column[data-stage="ready-for-release"] #release-btn').count() == 1, page.inner_text('#conveyor')[:300])
    check('BL-085 Release is off while its column is empty, and says why', page.is_disabled('#release-btn') and 'Nothing is Ready for release' in page.inner_text('#release-box'))
    check('BL-085 Work is on with the items in Queue; nothing runs unless pressed', not page.is_disabled('#work-btn') and page.inner_text('#work-btn') == 'Work' and mock['work']['dispatches'] == 0)
    page.click('#work-btn'); page.wait_for_selector('#work-bar')
    w = mock['work']
    check('BL-085 one press starts one /work run of master', w['dispatches'] == 1 and w['body'] == {'ref': 'master'} and mock['refine']['dispatches'] == 0 and mock['release']['dispatches'] == 0, w)
    check('BL-085 while it runs its button is off and says so', page.is_disabled('#work-btn') and 'Running' in page.inner_text('#work-btn'))
    tab(page, 'waiting'); page.wait_for_selector('#refine-btn')
    check('BL-085 one run at a time: Refine is off while /work runs, and says why', page.is_disabled('#refine-btn') and 'Another run is going' in page.inner_text('#refine-box'), page.inner_text('#refine-box'))
    page.locator('#refine-btn').click(force=True); page.wait_for_timeout(100)
    check('BL-085 a press on another button meanwhile starts nothing', mock['refine']['dispatches'] == 0)
    run = w['runs'][-1]; run.update(status='completed', conclusion='success', report='Built BL-003.\n<b>x</b>')
    run['steps'] = [{'name': 'Run /work', 'status': 'completed', 'conclusion': 'success'}]
    tab(page, 'conveyor'); page.clock.run_for(6000); page.wait_for_selector('#work-report', state='attached')
    page.click('#work-box .run-report summary'); page.wait_for_selector('#work-report .report-body')
    check('BL-085 at the end its report, folded, as text', page.inner_text('#work-report .report-body') == 'Built BL-003.\n<b>x</b>' and page.locator('#work-report b').count() == 0 and page.get_attribute('#work-link', 'href') == run['html_url'])
    tab(page, 'waiting'); page.wait_for_selector('#refine-btn')
    check('BL-085 after it ended Refine works again', not page.is_disabled('#refine-btn'))
    # something Ready for release: Release starts /release
    bk = copy.deepcopy(mock['repo']['contents']['m7'])
    bk['items'].append(item('BL-009', 'built', 'ready-for-release', '2026-12-12', [('2026-12-12', 'refining'), ('2026-12-16', 'built')]))
    mock['repo']['contents']['m8'] = bk; mock['repo']['branches']['master'] = 'm8'
    page.click('#refresh'); tab(page, 'conveyor'); page.wait_for_selector('#release-btn:not([disabled])')
    check('BL-085 with an item Ready for release, Release is on', page.inner_text('#release-btn') == 'Release')
    page.click('#release-btn'); page.wait_for_selector('#release-bar')
    check('BL-085 Release starts one /release run', mock['release']['dispatches'] == 1 and mock['release']['body'] == {'ref': 'master'} and page.is_disabled('#work-btn'))
    check('BL-085 no script errors', not errors, errors)
    ctx.close()


REPORT = '''Applied 3 answers, see [the dashboard](https://example.com/d).
<b>BL-090</b> planned.

**What needs you:**
- **Q-371 (BL-089):** one item <img src=x>
- [bad](javascript:alert(1))

**Next for `/work`:** nothing.'''

def run_refine(b):
    mock['repo'] = actions_repo(); mock['refine'] = {'runs': [], 'dispatches': 0}
    ctx, page, errors = open_page(b, token='readonly')
    tab(page, 'waiting')
    page.wait_for_selector('#refine-btn')
    check('BL-072 BL-085 Waiting for you has "Refine (N waiting)" with what waits in the inbox', page.inner_text('#refine-btn') == 'Refine (1 waiting)', page.inner_text('#refine-btn'))
    check('BL-072 nothing runs unless the owner presses', mock['refine']['dispatches'] == 0 and not any('dispatches' in u for u in mock['requests']))
    page.click('#refine-btn'); page.wait_for_selector('#refine-error')
    check('BL-072 a token without Actions says what to change', 'Actions: Read and write' in page.inner_text('#refine-error') and mock['refine']['dispatches'] == 0, page.inner_text('#refine-error'))
    ctx.close()
    ctx, page, errors = open_page(b, token='good')
    tab(page, 'waiting'); page.wait_for_selector('#refine-btn')
    page.click('#refine-btn')
    page.wait_for_selector('#refine-bar')
    rf = mock['refine']
    check('BL-072 one press starts one run of master', rf['dispatches'] == 1 and rf['body'] == {'ref': 'master'}, rf)
    check('BL-072 while it runs the button is off and says so', page.is_disabled('#refine-btn') and 'running' in page.inner_text('#refine-btn'), page.inner_text('#refine-btn'))
    page.locator('#refine-btn').click(force=True); page.wait_for_timeout(100)
    check('BL-072 a second press while it runs does nothing', rf['dispatches'] == 1)
    run = rf['runs'][-1]
    run['status'] = 'in_progress'
    run['steps'] = [{'name': n, 'status': st, 'conclusion': 'success' if st == 'completed' else None} for n, st in
                    [('Check out master', 'completed'), ('Install Claude Code', 'completed'), ('Run /refine', 'in_progress'), ('Report', 'queued')]]
    page.clock.run_for(3 * 60000 + 5000); page.wait_for_function("document.querySelector('#refine-bar').getAttribute('aria-valuenow') === '50'")
    check('BL-072 the bar moves by the run\'s steps and shows the step and the minutes', 'Running: Run /refine' in page.inner_text('#refine-status') and '3 minutes' in page.inner_text('#refine-status'), page.inner_text('#refine-status'))
    run['status'] = 'completed'; run['conclusion'] = 'success'; run['report'] = REPORT; run['updated_at'] = page.evaluate('new Date(Date.now() - 60000).toISOString()')
    for st in run['steps']: st['status'] = 'completed'
    page.clock.run_for(6000); page.wait_for_selector('#refine-report')
    check('BL-072 at the end one line says how it went, when and how long; the bar is gone', all(w in page.inner_text('#refine-status') for w in ('Finished 1 min ago', 'took 2 minutes', 'Open the run')) and page.locator('#refine-bar').count() == 0, page.inner_text('#refine-status'))
    check('BL-072 the report opens with its first paragraph, the rest is folded', page.inner_text('#refine-report > p') == 'Applied 3 answers, see the dashboard.\n<b>BL-090</b> planned.' and not page.locator('#refine-report .report-body').is_visible(), page.inner_text('#refine-report'))
    page.click('#refine-report summary'); page.wait_for_selector('#refine-report .report-body')
    body = page.inner_text('#refine-report .report-body')
    check('BL-072 Markdown is shown formatted: headings, lists, bold, code; no marks left', not re.search(r'\*\*|`', page.inner_text('#refine-report')) and page.locator('#refine-report .report-head').count() == 1
          and page.locator('#refine-report li').count() == 2 and page.inner_text('#refine-report li strong') == 'Q-371 (BL-089):' and page.inner_text('#refine-report code') == '/work', body)
    check('BL-072 the report is text and never HTML; only https links become links', page.locator('#refine-report b, #refine-report img').count() == 0 and '<img src=x>' in body and '[bad](javascript:alert(1))' in body
          and page.eval_on_selector_all('#refine-report a', 'els => els.map(e => e.href)') == ['https://example.com/d'], body)
    page.click('#refresh'); page.wait_for_timeout(200)
    check('BL-072 the unfolded report stays open after a refresh', page.locator('#refine-report .report-body').is_visible())
    check('BL-072 and a link to the run', page.get_attribute('#refine-link', 'href') == run['html_url'])
    check('BL-072 after it ended the button works again', not page.is_disabled('#refine-btn') and 'Refine (' in page.inner_text('#refine-btn'))
    # Q-316: a report that GitHub refuses never hides that the run ended
    mock['report_status'] = 403
    page.click('#refine-btn'); page.wait_for_function("document.querySelector('#refine-btn').disabled")
    page.clock.run_for(6000); page.wait_for_selector('#refine-bar')
    rf['runs'][-1].update(status='completed', conclusion='success', report='hidden')
    page.clock.run_for(6000); page.wait_for_selector('#refine-no-report')
    check('BL-072 a refused report (403): the run still ends, the button works, no error', not page.is_disabled('#refine-btn') and 'Finished' in page.inner_text('#refine-status')
          and page.locator('#refine-error').count() == 0 and page.get_attribute('#refine-link', 'href') == rf['runs'][-1]['html_url'], page.inner_text('#refine-box'))
    check('BL-072 the annotations of a run, closed to every fine-grained token, are never asked', not any('/check-runs/' in u for u in mock['requests']))
    mock['report_status'] = None
    hosts = {re.match(r'https?://([^/]+)', u).group(1) for u in mock['requests']}
    check('BL-072 runs are started only through api.github.com', hosts <= {'api.github.com', 'idp-tracker.g0fin.workers.dev'}, hosts)
    # BL-079: a check can be left to the agent without marking it failed
    buttons(page, 'Q-002').locator('button', has_text='Leave it to the agent').click(); buttons(page, 'Q-002').locator('button', has_text='Tap again').click()
    page.wait_for_function("document.querySelector('#waiting .q-actions[data-q=\"Q-002\"]').textContent.includes('Sent')")
    put = mock['puts'][-1]
    check('BL-079 "Leave it to the agent" sends the check with the verdict agent, never as failed', put['file']['question'] == 'Q-002' and put['file']['verdict'] == 'agent' and put['message'] == 'BL-000 Dashboard: Q-002 left to the agent', put)
    check('BL-072 no script errors', not errors, errors)
    ctx.close()


# BL-056: the dashboard's numbers, tested directly (tests/model_check.js, Node)
import subprocess
unit = subprocess.run(['node', 'tests/model_check.js'], capture_output=True, text=True, timeout=60)
for line in [l for l in unit.stdout.splitlines() if l.startswith(('PASS ', 'FAIL '))]: check(line[5:], line.startswith('PASS '))
check('BL-056 the model checks ran to their end', unit.returncode == 0 and unit.stdout.strip().endswith('checks passed'), unit.stderr[-300:])

# BL-051: every file the page loads carries the current version, so a new version never mixes with an old one
loaded = ['styles.css', 'model.js', 'github.js', 'metrics.js', 'incidents.js', 'database.js', 'infrastructure.js', 'app.js', 'updates.js', 'sw.js']
index, sw = open('index.html').read(), open('sw.js').read()
wrong = [f for f in loaded if not open(f).readline().startswith(f'/* factory-dashboard-v{VERSION} */')]
check('BL-051 every loaded file starts with the current version line', not wrong, wrong)
check('BL-051 index.html and sw.js ask for the current version of each file',
      all(f'{f}?v={VERSION}' in index and f'{f}?v={VERSION}' in sw for f in loaded if f != 'sw.js') and f"'factory-dashboard-v{VERSION}'" in sw)

def run_server(b):
    """The tab Server (BL-060), with the page's own Content-Security-Policy in force."""
    mock['repo'] = initial_repo(); mock['requests'].clear(); phone['requests'].clear()
    ctx, page, errors = open_page(b, token='good', csp=True)
    refused = []; page.on('console', lambda m: refused.append(m.text) if 'Content Security Policy' in m.text else None)
    check('BL-060 BL-061 on other tabs the server is asked only for incidents', {p for p, _ in phone['requests']} <= {'/api/metrics/incidents'})
    tab(page, 'server'); page.wait_for_selector('#server-charts .chart svg'); text = page.inner_text('#server')
    check('BL-060 the newest values are shown', all(x in text for x in ('0.65', '28.4 °C', '80%', 'on power', '12 activities', 'All good')), text)
    check('BL-060 every chart has a line', page.locator('#server-charts .chart').count() == 17 and page.locator('#server-charts .chart:not(:has(.line))').count() == 0)
    check('BL-060 a time without measurements is a gap', page.locator('[data-chart=load1] .line').count() == 2, page.locator('[data-chart=load1] .line').count())
    check('BL-060 the highest value of the period is named', 'highest 39.9 °C' in page.inner_text('[data-chart=bat_temp]'))
    check('BL-060 texts of the server are never HTML', '<b>v1</b>' in page.inner_text('#server-facts'))
    facts = page.inner_text('#server-facts'); check('BL-064 the running commit and the state of the updates are named', '80a0624' in facts and '80a0624a' not in facts and 'waiting: The tests on GitHub are still running. (checked 1 min ago)' in facts, facts)
    bk = page.inner_text('#server-backups')
    check('BL-024 the copies of the database are shown per place: how many, newest, oldest, server version; Drive not set up yet',
          '7 of 10' in bk and 'server <i>v1</i>' in bk and 'Google Drive' in bk and 'none yet (not set up yet)' in bk and '3 of 30' in bk and 'All good' in text and 'older than 2 days' not in bk, bk)
    check("BL-024 a place without copies is marked", page.get_attribute('#server-backups tr[data-place=drive]', 'class') == 'missing')
    check('BL-060 the GitHub token is never sent to the server', {a for _, a in phone['requests'] if a} == {'Bearer metrics-key'}, phone['requests'])
    check('BL-060 nothing is wider than a phone', page.locator('body').evaluate('e => document.documentElement.scrollWidth') <= 390)
    page.locator('[data-chart=node_cpu] svg').scroll_into_view_if_needed(); page.locator('[data-chart=node_cpu] svg').hover()
    tip = page.inner_text('#tooltip'); check('BL-060 pointing at a chart names the time and every line', 'Server' in tip and 'Tunnel' in tip and '%' in tip and 'Dec' in tip, tip)
    page.locator('[data-chart=bat_temp] svg').focus(); page.keyboard.press('ArrowLeft')
    check('BL-060 the arrow keys show the values too', '°C' in page.inner_text('#tooltip'))
    page.click('[data-chart=bat_temp] button.link')
    check('BL-060 a chart can be read as a table', page.locator('[data-chart=bat_temp] tbody tr').count() > 200)
    phone['change'] = {'values': {'load1': 3.21, 'bat_plugged': 0, 'bat_level': 61, 'bat_temp': 44}}; n = len(phone['requests'])
    page.clock.run_for(11000); page.wait_for_selector('#server-now:has-text("3.21")')
    check('BL-060 the values refresh by themselves, without the history', [p for p, a in phone['requests'][n:] if a][:1] == [None], phone['requests'][n:])
    text = page.inner_text('#server-now'); check('BL-060 no power and heat are pointed out', 'hot: 44.0 °C' in text and 'not on power, 61% left' in text and 'All good' not in text, text)
    check('BL-060 the open table stays open', page.locator('[data-chart=bat_temp] tbody tr').count() > 200)
    page.click('#server-periods button:has-text("30 days")'); page.wait_for_selector('#server-charts:not(.waiting)')
    check('BL-060 the period changes every chart', phone['requests'][-1][0] == 'month' and '30 days' in page.get_attribute('[data-chart=load1] svg', 'aria-label'))
    phone['backups'] = {'old': True, 'newest': '2026-12-15T09:00:00.000Z', 'failed': None, 'places': {
        'phone': {'count': 1, 'keep': 10, 'newest': '2026-12-15T09:00:00.000Z', 'oldest': '2026-12-15T09:00:00.000Z', 'version': 'v1'},
        'drive': {'count': 0, 'keep': 30, 'newest': None, 'oldest': None, 'version': None, 'state': 'failing', 'error': 'Google Drive answered 403'},
        'mac': {'count': 0, 'keep': 30, 'newest': None, 'oldest': None, 'version': None}}}
    page.clock.run_for(11000); page.wait_for_selector('#server-now:has-text("No copy of the database")')
    text = page.inner_text('#server'); bk = page.inner_text('#server-backups')
    check('BL-024 a newest copy older than 2 days and a failing Drive are pointed out', 'No copy of the database for 2 days' in text and 'Copies cannot reach Google Drive' in text
          and 'older than 2 days' in bk and 'failing: Google Drive answered 403' in bk and 'waiting' in page.get_attribute('#server-backups', 'class'), text)
    phone.pop('backups')
    phone['down'] = True; page.clock.run_for(11000); page.wait_for_selector('#server-now:has-text("No answer")')
    text = page.inner_text('#server-now'); check('BL-060 a silent server is said with the time of its last answer', 'does not answer' in text and 'Last answer' in text and page.locator('[data-chart=load1] .line').count() > 0, text)
    page.reload(); page.wait_for_selector('#server-now:has-text("No answer")')
    check('BL-060 the last values and the period are kept on the device', '3.21' in page.inner_text('#server-now') and page.get_attribute('#server-periods button:has-text("30 days")', 'aria-pressed') == 'true', page.inner_text('#server-now'))
    phone.update(down=False, key='new-key', repo_key='new-key', change={}); page.click('#refresh'); page.wait_for_selector('#server-now:has-text("All good")')
    check('BL-060 the key of the repository is used', phone['requests'][-1][1] == 'Bearer new-key')
    phone.update(key='newer', repo_key='newer'); page.clock.run_for(11000); page.wait_for_timeout(500)
    check('BL-060 a replaced key is read again by itself', phone['requests'][-1][1] == 'Bearer newer' and 'All good' in page.inner_text('#server-now'))
    phone.update(repo_key='old'); page.reload(); page.wait_for_selector('#server-now:has-text("refuses the key")')
    check('BL-060 a key that does not fit is explained', 'server/deploy.sh' in page.inner_text('#server-now'))
    phone.update(key='metrics-key', repo_key='metrics-key'); tab(page, 'waiting'); page.wait_for_timeout(300); n = len(phone['requests'])
    page.clock.run_for(30000); page.wait_for_timeout(200)
    check('BL-060 on another tab the server is left alone, but for incidents', {p for p, _ in phone['requests'][n:]} <= {'/api/metrics/incidents'}, phone['requests'][n:])
    page.click('#settings-btn'); page.click('#forget')
    check('BL-060 forgetting the token removes the server data too', not any('server' in k or 'period' in k for s in ctx.storage_state()['origins'] for k in [x['name'] for x in s['localStorage']]))
    check('BL-060 the security policy refuses nothing and no script fails', not refused and not errors, (refused, errors))
    ctx.close()

def run_incidents(b):
    """Tabs Incidents (BL-061) and Database (BL-062), with the page's own Content-Security-Policy."""
    mock['repo'] = initial_repo(); phone.update(requests=[], seen=[], down=False, key='metrics-key', change={}); phone.pop('repo_key', None)
    import datetime; t0 = int(datetime.datetime.fromisoformat(NOW.replace('Z', '+00:00')).timestamp() * 1000) - 2400000  # 40 minutes before NOW
    phone['incidents'] = [
        {'id': 3, 'kind': 'power', 'began': t0, 'ended': None, 'worst': 61, 'seen': None},
        {'id': 2, 'kind': 'crash', 'began': t0 - 7200000, 'ended': t0 - 7140000, 'worst': 3, 'seen': None},
        {'id': 4, 'kind': 'deploy', 'began': t0 - 9000000, 'ended': t0 - 9000000, 'worst': None, 'seen': 1},
        {'id': 1, 'kind': '<b>new kind</b>', 'began': t0 - 90000000, 'ended': t0 - 89000000, 'worst': None, 'seen': 1}]
    ctx, page, errors = open_page(b, token='good', csp=True)
    page.wait_for_selector('#count-incidents:has-text("2")', state='attached')
    check('BL-061 the tab counts the incidents not seen yet, from any tab', page.inner_text('#count-incidents') == '2')
    tab(page, 'incidents'); page.wait_for_selector('#incidents .incident'); text = page.inner_text('#incidents')
    check('BL-061 what is wrong now comes first, with how long and how bad', text.index('Not on power') < text.index('Earlier') < text.index('stopped unexpectedly') and '40 min so far' in text and 'lowest charge 61%' in text and '3 times in a row' in text, text)
    check('BL-061 an unknown kind is shown as text', '<b>new kind</b>' in text)
    check('BL-064 a version that did not start is explained', 'A new version did not start' in text and 'went back to the version before' in text)
    page.click('#incidents [data-id="2"] button'); page.wait_for_selector('#count-incidents:has-text("1")', state='attached')
    check('BL-061 Seen is sent to the server and the number goes down', phone['seen'] == [[2]] and 'New' not in page.inner_text('#incidents [data-id="2"]'))
    check('BL-076 the Incidents and Server cards follow: 1 new, 1 problem now', page.inner_text('#mark-incidents') == '1' and page.inner_text('#line-incidents') == '1 new incident' and page.inner_text('#mark-server') == '1', (page.inner_text('#mark-incidents'), page.inner_text('#line-server')))
    phone['down'] = True; page.clock.run_for(61000); page.wait_for_selector('#incidents:has-text("does not answer now")')
    check('BL-061 a server that does not answer is an incident now', page.inner_text('#count-incidents') == '2' and 'Not on power' in page.inner_text('#incidents'))
    phone['down'] = False; page.clock.run_for(61000); page.wait_for_selector('#incidents [data-id="3"] button')
    page.click('#incidents [data-id="3"] button'); page.wait_for_selector('#line-incidents:has-text("What went wrong")', state='attached', timeout=5000)
    check('BL-076 once seen, the Incidents card loses its mark and gets its own line back', not page.is_visible('#mark-incidents') and page.inner_text('#line-incidents').strip() == 'What went wrong on the server', repr(page.inner_text('#line-incidents')))
    tab(page, 'database'); page.wait_for_selector('#database .table-card'); n = len(phone['requests'])
    cards = page.eval_on_selector_all('#database [data-db=app] .layer', 'ls => ls.map(l => [...l.querySelectorAll(".table-card")].map(c => c.dataset.table))')
    check('BL-062 every table is a block, below the tables it links to', cards == [['app.starts', 'app.users'], ['app.sessions', 'app.environments'], ['app.items']], cards)
    check('BL-062 links are lines between the blocks', page.locator('#database [data-db=app] .link-line').count() == 3)
    check('BL-062 each block has its purpose, its links and its number of records', '13 records' in page.inner_text('[data-table="app.items"]') and '→ environments' in page.inner_text('[data-table="app.items"]') and '<img' in page.inner_text('[data-table="app.items"]'))
    page.click('[data-table="app.items"] button.link')
    check('BL-062 a long table shows all its columns on request', page.locator('[data-table="app.items"] li').count() == 13)
    phone['tables'] = json.loads(json.dumps(SCHEMA)); phone['tables'][0]['tables'][4]['rows'] = 14
    page.clock.run_for(5500); page.wait_for_selector('[data-table="app.items"]:has-text("14 records")')
    check('BL-062 the numbers refresh live without a redraw', page.locator('[data-table="app.items"] li').count() == 13 and len(phone['requests']) > n)
    phone['tables'][0]['tables'].append({'name': 'backups', 'about': 'Copies', 'rows': 0, 'columns': [col('id', True), col('user_id', link='users')]})
    page.clock.run_for(5500); page.wait_for_selector('[data-table="app.backups"]')
    check('BL-062 a new table and its link appear by themselves', page.locator('#database [data-db=app] .link-line').count() == 4)
    check('BL-062 nothing is wider than a phone', page.evaluate('document.documentElement.scrollWidth') <= 390)
    check('BL-061 BL-062 no script fails', not errors, errors)
    ctx.close()

def run_infrastructure(b):
    """Tab Infrastructure (BL-066), with the page's own Content-Security-Policy."""
    mock['repo'] = initial_repo(); phone.update(requests=[], down=False, key='metrics-key', change={}, incidents=[]); phone.pop('repo_key', None); phone.pop('status', None)
    pages = {'status': 200}
    ctx, page, errors = open_page(b, token='good', csp=True)
    ctx.route('**/idp-tracker/', lambda r: r.fulfill(status=pages['status'], content_type='text/html', body='<script src="app.js?v=1.6.0"></script>'))
    state = lambda: page.eval_on_selector_all('#infrastructure .infra-card', 'cs => Object.fromEntries(cs.map(c => [c.dataset.part, c.classList[1]]))')
    tab(page, 'infrastructure'); page.wait_for_selector('#infrastructure .status-line:has-text("Checked")')
    s = state()
    check('BL-066 every part is drawn with its state', len(s) == 10 and all(v == 'ok' for k, v in s.items() if k != 'updater') and s['updater'] == 'ok', s)
    text = page.inner_text('#infrastructure')
    check('BL-066 each part says why', 'version 1.6.0 is published' in text and '4 connections' in text and 'reached from the phone' in text and '12 activities' in text and 'Pixel 8' in text and 'on power' in text, text)
    check('BL-066 the parts on the phone are inside the phone', page.locator('.phone-box [data-part]').count() == 5 and page.locator('.phone-box [data-part=github]').count() == 0)
    check('BL-066 every connection is a line', page.locator('#infrastructure .link-line').count() == 10 and page.locator('.link-line.broken').count() == 0)
    phone['status'] = 502; page.clock.run_for(10500); page.wait_for_selector('[data-part=tunnel].down'); s = state()
    check('BL-066 the Worker answers but the phone does not: the way to the phone is down, the rest behind it unknown', s['worker'] == 'ok' and s['tunnel'] == 'down' and s['server'] == s['appdb'] == 'unknown' and page.locator('.link-line.broken').count() >= 2, s)
    phone.pop('status'); phone['down'] = True; page.clock.run_for(10500); page.wait_for_selector('[data-part=worker].down'); s = state()
    check('BL-066 nothing answers: the Worker is down', s['worker'] == 'down' and s['tunnel'] == 'unknown' and s['github'] == 'ok', s)
    phone['down'] = False; pages['status'] = 404; page.clock.run_for(10500); page.wait_for_selector('[data-part=app].down')
    check('BL-066 a missing page of the app is down, the rest works again', state()['server'] == 'ok')
    check('BL-066 nothing is wider than a phone', page.evaluate('document.documentElement.scrollWidth') <= 390)
    check('BL-066 no script fails', not errors, errors)
    ctx.close()

def run_updates(b):
    """BL-090: a new version is offered and taken, with the real service worker, on a copy of the dashboard that gets published anew."""
    import shutil, tempfile
    files = ['index.html', *loaded]
    mock['repo'] = actions_repo(); mock['puts'] = []; phone.update(down=False, key='metrics-key', change={}, incidents=[]); phone.pop('repo_key', None); phone.pop('status', None)
    with tempfile.TemporaryDirectory() as tmp:
        site = os.path.join(tmp, 'site'); shutil.copytree('.', site, ignore=shutil.ignore_patterns('.git', 'tests', '.claude'))
        now = [VERSION]
        def publish(version):
            for f in files:
                path = os.path.join(site, f); text = open(path, encoding='utf-8').read(); open(path, 'w', encoding='utf-8').write(text.replace(now[0], version))
            now[0] = version
        web = serve(site, 0); app = f'http://127.0.0.1:{web.server_address[1]}/'
        ctx, page, errors = open_page(b, sw=True, token='good', app=app)
        page.evaluate('navigator.serviceWorker.ready.then(() => true)'); page.reload(); page.wait_for_function('navigator.serviceWorker.controller !== null')
        bar = lambda: page.is_visible('#update-bar-btn')
        def asked(act):
            with page.expect_response(lambda r: 'index.html?check=' in r.url): act()
            page.wait_for_timeout(150)
        asked(lambda: page.click('#refresh'))
        check('BL-090 no bar on the latest version', not bar())
        page.click('#settings-btn'); asked(lambda: page.click('#update-check'))
        check('BL-090 Settings says that the version is the latest', page.inner_text('#update-result') == 'You have the latest version.' and not page.is_visible('#update-install'), page.inner_text('#settings'))
        page.click('#settings-close')
        publish('0.9.0'); asked(lambda: page.click('#refresh'))
        check('BL-090 a lower version is never offered', not bar())
        publish('90.0.0'); tab(page, 'waiting')
        asked(lambda: page.click('#refresh'))
        check('BL-090 a press on refresh shows "New version available" with Update', bar() and page.inner_text('#update-bar-text') == 'New version available')
        box, fab = page.locator('#update-bar').bounding_box(), page.locator('#idea-fab').bounding_box()
        check('BL-090 the bar leaves the round + free and fits a phone', box['x'] + box['width'] <= fab['x'] and box['x'] >= 0 and page.evaluate('document.documentElement.scrollWidth') <= 390, (box, fab))
        page.click('#update-bar-dismiss'); asked(lambda: page.click('#refresh'))
        check('BL-090 the cross hides the bar for that version', not bar())
        publish('91.0.0'); page.clock.run_for(29 * 60000)
        for _ in range(30):  # small steps: one long jump would also pass the check's own 8 second limit before the answer comes
            if bar(): break
            page.clock.run_for(3000); page.wait_for_timeout(300)
        check('BL-090 a still newer version shows it again by itself within 30 minutes', bar())
        page.wait_for_timeout(1200)
        check('BL-090 nothing loads by itself without a press', page.evaluate('window.DASHBOARD_VERSION') == VERSION)
        unfold_all(page); buttons(page, 'Q-006').locator('button', has_text='Answer').click(); page.fill('#waiting .q-actions[data-q="Q-006"] textarea', 'Half an answer')
        page.click('#idea-fab'); page.fill('#idea-panel textarea', 'Half an idea')
        page.click('#update-bar-btn'); page.wait_for_function("window.DASHBOARD_VERSION === '91.0.0'"); page.wait_for_selector('#idea-panel textarea')
        check('BL-090 Update loads the new version, on the same page, still signed in, the bar gone', not bar() and page.evaluate('location.hash') == '#waiting' and page.is_visible('#waiting') and page.text_content('#version') == '91.0.0')
        check('BL-090 a half-typed answer and idea are still there', page.input_value('#waiting .q-actions[data-q="Q-006"] textarea') == 'Half an answer' and page.input_value('#idea-panel textarea') == 'Half an idea')
        check('BL-090 nothing typed stays behind in the browser\'s storage, nothing was sent', page.evaluate('sessionStorage.length') == 0 and not mock['puts'])
        page.keyboard.press('Escape'); page.click('#settings-btn')
        publish('92.0.0'); asked(lambda: page.click('#update-check'))
        check('BL-090 Settings offers the newer version', page.inner_text('#update-result') == 'Version 92.0.0 is available.' and page.is_visible('#update-install') and not page.is_visible('#update-check'))
        page.click('#update-install'); page.wait_for_function("window.DASHBOARD_VERSION === '92.0.0'")
        check('BL-090 Update in Settings loads it', page.text_content('#version') == '92.0.0')
        web.shutdown(); web.server_close()
        page.click('#settings-btn'); page.click('#update-check'); page.wait_for_function("document.querySelector('#update-result').textContent.startsWith('No connection')")
        check('BL-090 without a connection Settings says so', page.inner_text('#update-result') == 'No connection. Try again later.')
        check('BL-090 no script fails', not errors, errors)
        ctx.close()

server = serve()
with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        run(browser)
        run_server(browser)
        run_incidents(browser)
        run_infrastructure(browser)
        run_updates(browser)
    except Exception as e:
        check('the run finished', False, repr(e)); print(str(e)[:3000])
    browser.close()
server.shutdown()
print(f'\n{sum(results)}/{len(results)} checks passed')
sys.exit(0 if all(results) else 1)
