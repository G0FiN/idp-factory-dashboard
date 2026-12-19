"""End-to-end checks of the dashboard against a mock GitHub API.
Run from the repository root:  pip install playwright && playwright install chromium && python3 tests/e2e.py
The dashboard is served from this folder; every request to api.github.com is answered by the mock below.
"""
import copy, functools, http.server, json, os, re, sys, threading
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

PORT = int(os.environ.get('E2E_PORT', 8790))
APP = f'http://127.0.0.1:{PORT}/'
NOW = '2026-12-19T12:00:00Z'  # a Saturday; its week starts on Monday 2026-12-14
REPO = 'G0FiN/idp-tracker-source'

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

mock = {'repo': initial_repo(), 'tokens': {'good': 'ok', 'expired': 401, 'other': 404}, 'requests': [], 'offline': False}

def answer(route):
    req = route.request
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
    if path == base + '/branches':
        return send(200, [{'name': n, 'commit': {'sha': s}} for n, s in repo['branches'].items()])
    if path == base + '/commits':
        page = int(qs.get('page', ['1'])[0])
        return send(200, repo['commits'].get(qs['sha'][0], []) if page == 1 else [])
    m = re.match(re.escape(base) + r'/compare/(\w+)\.\.\.(\w+)$', path)
    if m:
        commits = repo['compare'].get(m.group(2), [])
        return send(200, {'ahead_by': len(commits), 'commits': commits})
    if path == base + '/contents/docs/backlog/backlog.json':
        data = repo['contents'].get(qs['ref'][0])
        if data is None: return send(404, {'message': 'Not Found'})
        return send(200, json.dumps(data), 'application/vnd.github.raw+json')
    return send(404, {'message': 'Not Found'})


def serve():
    class Quiet(http.server.SimpleHTTPRequestHandler):
        def log_message(self, *a): pass
    handler = functools.partial(Quiet, directory=os.getcwd())
    server = http.server.ThreadingHTTPServer(('127.0.0.1', PORT), handler); server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def open_page(b, sw=False, token=None, csp=False):
    # The checks evaluate scripts, which the page's own Content-Security-Policy forbids; one run keeps it (csp=True)
    ctx = b.new_context(viewport={'width': 390, 'height': 844}, service_workers='allow' if sw else 'block', bypass_csp=not csp)
    ctx.route('https://api.github.com/**', answer)
    page = ctx.new_page()
    page.clock.install(time=NOW)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(APP)
    if token:
        page.fill('#token-input', token); page.click('#token-form button')
        page.wait_for_selector('#conveyor .card')
    return ctx, page, errors

def card(page, iid): return page.locator(f'#conveyor .card[data-id="{iid}"]')
def column_ids(page, stage): return page.eval_on_selector_all(f'#conveyor .column[data-stage="{stage}"] .card', 'els => els.map(e => e.dataset.id)')


def run(b):
    # --- no token ---
    mock['repo'] = initial_repo()
    ctx, page, errors = open_page(b)
    check('without a token the token screen is shown', page.is_visible('#token-view') and not page.is_visible('#tabs'))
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
    page.click('a[data-tab=stuck]')
    text = page.inner_text('#stuck')
    check('in progress without a commit for 2 days is stuck', 'BL-004' in text and 'No commit for 3 days' in text, text)
    check('a blocked item is listed with its reason', 'Blocked: Missing API key' in text)
    check('a fresh item is not stuck', 'BL-003' not in text)
    check('the tab shows how many are stuck', page.inner_text('#count-stuck') == '2')
    check('stuck cards are marked on the conveyor', card(page, 'BL-004').get_attribute('class').count('is-stuck') == 1)

    # --- agents ---
    page.click('a[data-tab=agents]')
    text = page.inner_text('#agents')
    check('agent branches with work are listed, newest first', text.index('claude/agent-x') < text.index('claude/stale'), text)
    check('merged and non-agent branches are not listed', 'claude/old' not in text and 'feature/other' not in text)
    check('an agent shows its last commit and its items', 'BL-003 Add the tests' in text and '2 commits not in master' in text and 'BL-003' in text)

    # --- waiting ---
    page.click('a[data-tab=waiting]')
    text = page.inner_text('#waiting')
    check('open points are listed oldest first', 'Q-002' in text and 'Q-009' in text and text.index('Q-002') < text.index('Q-009'), text)
    check('a question answered on a branch is no longer waiting', 'Q-006' not in text and 'Q-001' not in text)
    check('the age of a question is shown', 'asked 4 days ago' in text and 'asked today' in text)
    check('the tab shows how many are waiting', page.inner_text('#count-waiting') == '2')

    # --- throughput ---
    page.click('a[data-tab=throughput]')
    stats = page.eval_on_selector_all('#throughput .stat', 'els => els.map(e => e.querySelector(".stat-label").textContent + ": " + e.querySelector(".stat-value").textContent)')
    check('lead time is the median from created to Done', 'Lead time: 7 days' in stats, stats)
    check('build time is the median from In progress to Owner check', 'Build: 3.5 days' in stats)
    check('owner check time is the median from Owner check to Done', 'Owner check: 3 days' in stats)
    page.click('#throughput button.link')
    rows = page.eval_on_selector_all('#throughput table tbody tr', 'rs => rs.map(r => [...r.cells].map(c => c.textContent))')
    check('the table has 8 weeks', len(rows) == 8, rows)
    check('items per week to Owner check and Done', rows[-3] == ['Nov 30', '1', '0'] and rows[-2] == ['Dec 7', '0', '1'] and rows[-1] == ['Dec 14', '1', '0'], rows)
    page.click('#throughput button.link')
    page.locator('#throughput rect.hit').last.hover()
    check('hovering a week shows its numbers', 'Week of Dec 14' in page.inner_text('#tooltip') and 'Reached Owner check: 1' in page.inner_text('#tooltip'))

    # --- details, and text from the repository stays text ---
    page.click('a[data-tab=conveyor]')
    card(page, 'BL-002').click()
    dlg = page.inner_text('#details')
    check('the details show the log and the open points', 'Q-002: Check BL-002 on the phone' in dlg and 'Status: `testing`' in dlg, dlg)
    href = page.get_attribute('#details a', 'href')
    check('the details link to the item on GitHub', href == f'https://github.com/{REPO}/blob/master/docs/backlog/BL-002-item.md', href)
    page.click('#details-close')
    card(page, 'BL-003').click()
    check('an item from a branch links to that branch', page.get_attribute('#details a', 'href') == f'https://github.com/{REPO}/blob/claude/agent-x/docs/backlog/BL-003-item.md')
    page.click('#details-close')
    page.click('.out summary')
    check('titles are shown as text, never as HTML', '<b>bold</b> title' in page.inner_text('.out') and page.locator('.out .card b').count() == 0)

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

    # --- the tab is remembered ---
    page.click('a[data-tab=waiting]')
    page.goto(APP); page.wait_for_selector('#waiting li')
    check('the dashboard opens on the last tab', page.is_visible('#waiting') and not page.is_visible('#conveyor'))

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
    page.click('a[data-tab=throughput]'); page.click('#throughput button.link'); page.wait_for_timeout(300)
    check('the page keeps a Content-Security-Policy that allows only api.github.com', 'connect-src https://api.github.com' in (page.get_attribute('meta[http-equiv=Content-Security-Policy]', 'content') or ''))
    check('with that policy everything works and nothing is blocked', card(page, 'BL-001').count() == 1 and not violations and not errors, (violations, errors))
    ctx.close()

    # --- master without backlog.json yet ---
    mock['repo'] = initial_repo()
    mock['repo']['contents'] = {}
    ctx, page, errors = open_page(b)
    page.fill('#token-input', 'good'); page.click('#token-form button'); page.wait_for_selector('#conveyor .empty')
    check('without backlog.json the dashboard says what is missing', 'no docs/backlog/backlog.json' in page.inner_text('#conveyor'))
    ctx.close()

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


server = serve()
with sync_playwright() as p:
    browser = p.chromium.launch()
    try:
        run(browser)
    except Exception as e:
        check('the run finished', False, repr(e))
    browser.close()
server.shutdown()
print(f'\n{sum(results)}/{len(results)} checks passed')
sys.exit(0 if all(results) else 1)
