/* factory-dashboard-v1.22.0 */
// The tab "Server" (BL-060): how the phone server is doing, live and for a day, a week or 30 days.
// The server's address and its read-only key lie in the private source repository, read with the owner's GitHub token.
(function (root) {
  'use strict';

  const DATA_KEY = 'idp_factory_dashboard_server_v1';
  const PERIOD_KEY = 'idp_factory_dashboard_period_v1';
  const PERIODS = [['day', 'Day'], ['week', 'Week'], ['month', '30 days']];
  const LIVE_MS = 10000, HISTORY_MS = 60000;
  const GB = 1024 ** 3, MB = 1024 ** 2;

  const fixed = (n, unit) => (v) => v.toFixed(n) + unit;
  const whole = (v) => Math.round(v).toLocaleString('en');
  const bytes = (v) => (v >= GB ? (v / GB).toFixed(1) + ' GB' : v >= MB ? (v / MB).toFixed(1) + ' MB' : Math.round(v / 1024) + ' KB');
  const known = (v) => v !== null && v !== undefined;

  // One chart = one unit. zero: the axis starts at zero; otherwise it follows the values.
  const GROUPS = [
    ['Phone', [
      { title: 'Processor load', note: 'busy tasks, 8 cores', lines: [['load1', 'Load']], text: fixed(2, ''), zero: true },
      { title: 'Speed of the cores', note: 'of their top speed', lines: [['cpu_speed', 'Speed']], text: fixed(0, '%'), zero: true },
      { title: 'Memory used', lines: [['mem_used', 'Memory']], text: bytes, unit: GB, zero: true },
      { title: 'Swap used', lines: [['swap_used', 'Swap']], text: bytes, unit: GB, zero: true },
      { title: 'Storage used', lines: [['disk_used', 'Storage']], text: bytes, unit: GB, zero: true },
      { title: 'Wi-Fi signal', note: 'closer to 0 is better', lines: [['wifi_signal', 'Signal']], text: fixed(0, ' dBm') }]],
    ['Battery', [
      { title: 'Temperature', note: 'of the battery', lines: [['bat_temp', 'Temperature']], text: fixed(1, ' °C') },
      { title: 'Charge', lines: [['bat_level', 'Charge']], text: fixed(0, '%'), zero: true, max: 100 },
      { title: 'Current', note: 'below 0: running on the battery', lines: [['bat_current', 'Current']], text: fixed(0, ' mA') }]],
    ['Server programs', [
      { title: 'Processor use', note: 'of one core', lines: [['node_cpu', 'Server'], ['tunnel_cpu', 'Tunnel']], text: fixed(1, '%'), zero: true },
      { title: 'Memory', lines: [['node_mem', 'Server'], ['tunnel_mem', 'Tunnel']], text: bytes, unit: MB, zero: true },
      { title: 'Requests from the app', note: 'added up per point', lines: [['requests', 'All'], ['errors', 'Failed']], text: whole, zero: true, whole: true, sum: true },
      { title: 'Answer time', lines: [['answer_ms', 'Time']], text: fixed(0, ' ms'), zero: true },
      { title: 'Delay to Cloudflare', lines: [['tunnel_delay', 'Delay']], text: fixed(0, ' ms'), zero: true },
      { title: 'Connections to Cloudflare', note: '4 are normal', lines: [['tunnel_links', 'Connections']], text: whole, zero: true, whole: true }]],
    ['Database', [
      { title: 'Size', lines: [['db_size', 'Size']], text: bytes, unit: 1024, zero: true },
      { title: 'Activities', lines: [['items', 'Activities']], text: whole, zero: true, whole: true }]]
  ];

  // What needs the owner's attention, worst first
  function warnings(d) {
    const v = d.values, p = d.phone, out = [];
    const add = (bad, text) => { if (bad) out.push(text); };
    add(d.database.ok === false, 'The database file is damaged');
    add(v.bat_temp >= 43, `The phone is hot: ${fixed(1, ' °C')(v.bat_temp || 0)}`);
    add(v.bat_plugged === 0, `The phone is not on power, ${whole(v.bat_level || 0)}% left`);
    add(d.programs.tunnel.running === false || v.tunnel_links === 0, 'The tunnel to Cloudflare does not work');
    add(p.disk_total && v.disk_used / p.disk_total > 0.9, 'The storage is almost full');
    add(v.mem_used / p.mem_total > 0.92, 'The memory is almost full');
    add(d.backups && d.backups.old, 'No copy of the database for 2 days'); // BL-024
    add(d.backups && d.backups.places.drive.state === 'failing', 'Copies cannot reach Google Drive');
    add(d.starts.recent.length > 3 && d.at - Date.parse(d.starts.recent[3].at) < 3600000, 'The server started 4 times or more in the last hour');
    return out;
  }

  // Round steps for an axis: 1, 2 or 5 times a power of ten
  function ticks(low, high, onlyWhole) {
    const raw = (high - low) / 3 || 1, power = 10 ** Math.floor(Math.log10(raw));
    let step = [1, 2, 5, 10].find((m) => m * power >= raw) * power;
    if (onlyWhole) step = Math.max(1, Math.round(step));
    const from = Math.floor(low / step + 1e-9), to = Math.max(from + 1, Math.ceil(high / step - 1e-9));
    return Array.from({ length: to - from + 1 }, (_, i) => (from + i) * step);
  }

  // Neighbouring points joined; a time without measurements stays a gap
  function pieces(at, values, step) {
    const out = [];
    let piece = null, before = 0;
    at.forEach((t, i) => {
      if (!known(values[i])) return;
      if (!piece || t - before > step * 1.5) out.push(piece = []);
      piece.push([t, values[i]]); before = t;
    });
    return out;
  }

  function create({ h, svg, $, ago, badge, stat, api, notify }) {
    const page = $('server');
    let data = null, problem = null, period = 'day', timer = 0, busy = false, historyAt = 0, shown = false;
    const tables = new Set(); // charts shown as a table
    try { data = JSON.parse(localStorage.getItem(DATA_KEY) || 'null'); } catch (e) { /* a broken copy is not used */ }
    const saved = localStorage.getItem(PERIOD_KEY);
    if (PERIODS.some(([id]) => id === saved)) period = saved;

    const clock = (t) => new Date(t).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit', hour12: false });
    const date = (t) => new Date(t).toLocaleDateString('en', { month: 'short', day: 'numeric' });
    const since = (t) => (known(t) ? `since ${date(t)}, ${clock(t)}` : '-');

    const read = (withHistory) => api.call('/api/metrics' + (withHistory ? '?period=' + period : ''));

    async function refresh(force) {
      if (busy && !force) return;
      busy = true;
      const wanted = period, withHistory = force || !data || !data.history || data.history.period !== period || Date.now() - historyAt > HISTORY_MS - 1000;
      try {
        const d = await read(withHistory);
        if (wanted !== period) return; // another period was chosen meanwhile
        if (withHistory) historyAt = Date.now(); else d.history = data.history;
        data = d; problem = null;
        if (withHistory) try { localStorage.setItem(DATA_KEY, JSON.stringify(d)); } catch (e) { /* full: keep it in memory */ }
        if (shown) { renderNow(); if (withHistory) renderCharts(); }
      } catch (e) {
        problem = e; historyAt = 0;
        if (shown) renderNow();
      } finally { if (wanted === period) { busy = false; $('server-charts').classList.remove('waiting'); } }
    }

    function choose(id) {
      period = id; localStorage.setItem(PERIOD_KEY, id);
      renderPeriods();
      $('server-charts').classList.add('waiting');
      refresh(true);
    }

    // ---------- drawing ----------
    function frame() {
      page.replaceChildren(h('div', { id: 'server-now', class: 'view' }), h('div', { id: 'server-periods', class: 'periods', role: 'group', 'aria-label': 'Period of the charts' }),
        h('div', { id: 'server-charts', class: 'view' }), h('div', { id: 'server-facts', class: 'view' }));
      renderPeriods();
    }
    function renderPeriods() {
      $('server-periods').replaceChildren(...PERIODS.map(([id, name]) => h('button', { type: 'button', 'aria-pressed': String(id === period), onclick: () => choose(id) }, name)));
    }

    function renderNow() {
      const box = $('server-now');
      if (!data) {
        box.replaceChildren(h('p', { class: 'empty', role: 'status' }, problem ? '⚠ ' + problem.message : 'Asking the server...'));
        return;
      }
      const v = data.values, p = data.phone, show = (x, text) => (known(x) ? text(x) : '-');
      const of = (used, total) => (known(used) && total ? `${Math.round(used / total * 100)}% of ${bytes(total)}` : null);
      const bad = problem ? [problem.message + ` Last answer ${ago(data.at)}, ${date(data.at)} ${clock(data.at)}.`] : warnings(data);
      if (notify) notify({ warnings: problem ? [] : warnings(data) }); // BL-076: the Server card names what to look at
      const state = bad.length
        ? h('ul', { class: 'alerts' }, bad.map((t) => h('li', null, badge(problem ? 'critical' : 'warning', '⚠ ' + (problem ? 'No answer' : 'Look')), ' ', t)))
        : h('p', null, badge('pending', '✓ All good'), ' ', h('span', { class: 'muted' }, 'The server works, the phone is on power.'));
      box.replaceChildren(state,
        h('div', { class: 'stats' + (problem ? ' waiting' : '') },
          stat('Processor load', show(v.load1, fixed(2, '')), `busy tasks, ${p.cores} cores`),
          stat('Memory', show(v.mem_used, bytes), of(v.mem_used, p.mem_total)),
          stat('Temperature', show(v.bat_temp, fixed(1, ' °C')), 'of the battery'),
          stat('Battery', show(v.bat_level, fixed(0, '%')), v.bat_plugged === null ? null : v.bat_plugged ? 'on power' : 'not on power'),
          stat('Storage', show(v.disk_used, bytes), of(v.disk_used, p.disk_total)),
          stat('Database', bytes(data.database.size), `${whole(data.database.items)} activities`)),
        h('p', { class: 'muted intro' }, `Measured ${clock(data.at)}:${String(new Date(data.at).getSeconds()).padStart(2, '0')}. Refreshes every 10 seconds while this tab is open; battery, Wi-Fi and the charts every minute.`));
      renderFacts();
    }

    function renderFacts() {
      const d = data, b = d.battery, s = d.programs.server, t = d.programs.tunnel, db = d.database;
      const facts = (title, rows) => h('section', { class: 'chart' }, h('h3', null, title),
        h('table', { class: 'table' }, h('tbody', null, rows.map(([k, v]) => h('tr', null, h('th', { scope: 'row' }, k), h('td', null, known(v) && v !== '' ? String(v) : '-'))))));
      $('server-facts').replaceChildren(h('h2', { class: 'group' }, 'Details'), h('div', { class: 'charts' },
        facts('Phone', [['Model', d.phone.model], ['Android', d.phone.android], ['On', since(d.phone.up_since)], ['Cores', d.phone.cores],
          ['Battery', [b.status, b.health].filter(Boolean).join(', ').toLowerCase().replace(/_/g, ' ')], ['Battery cycles', b.cycles],
          ['Wi-Fi', known(d.wifi.speed) ? `${d.wifi.speed} Mbit/s, ${(d.wifi.frequency / 1000).toFixed(1)} GHz` : null]]),
        facts('Server programs', [['Server', since(s.since)], ['Version', s.version], ['Commit', s.commit ? s.commit.slice(0, 7) : null],
          ['Updates from GitHub', updates(d.programs.updates)], ['Runs on', s.runtime], ['Starts', `${d.starts.day} in 24 hours, ${d.starts.total} in total`],
          ['Last starts', d.starts.recent.slice(0, 3).map((x) => `${date(Date.parse(x.at))} ${clock(Date.parse(x.at))}`).join(' · ')],
          ['Tunnel', t.running ? since(t.since) : 'does not run'], ['Tunnel version', t.version]]),
        facts('Database', [['File check', db.ok ? `no errors, ${date(db.checked_at)} ${clock(db.checked_at)}` : 'damaged'], ['Accounts', db.accounts], ['Signed-in devices', db.sessions],
          ['Environments', db.environments], ['Activities', db.items], ['Deleted activities', db.deleted_items], ['Size', bytes(db.size)],
          ['Measurements kept', `${whole(db.samples)}, ${bytes(db.metrics_size)}`]]),
        backupFacts(d.backups)));
    }

    // BL-024: the copies of the database, per place: how many, the newest and the oldest, the server version of the newest
    function backupFacts(b) {
      if (!b) return '';
      const when = (iso) => (iso ? `${date(Date.parse(iso))} ${clock(Date.parse(iso))}` : null);
      const NAMES = { phone: 'On the phone', drive: 'Google Drive', mac: 'The Mac' };
      const DRIVE = { 'not set up': 'not set up yet', 'no password': 'no password on the phone', failing: 'failing', working: 'working', 'set up': 'set up' };
      const rows = Object.entries(NAMES).map(([place, name]) => {
        const p = b.places[place] || {};
        const state = place === 'drive' && p.state !== 'working' ? ` (${DRIVE[p.state] || p.state}${p.error ? ': ' + p.error : ''})` : '';
        const text = p.count ? `${p.count} of ${p.keep}, newest ${when(p.newest)}, oldest ${when(p.oldest)}, server ${p.version}` : 'none yet';
        return h('tr', { 'data-place': place, class: p.count ? '' : 'missing' }, h('th', { scope: 'row' }, name), h('td', null, text + state));
      });
      return h('section', { class: 'chart' + (b.old ? ' waiting' : ''), id: 'server-backups' }, h('h3', null, 'Copies of the database'),
        b.old ? h('p', { class: 'problem' }, b.newest ? `The newest copy is from ${when(b.newest)}: older than 2 days.` : 'There is no copy anywhere yet.') : '',
        h('table', { class: 'table' }, h('tbody', null, rows)));
    }

    // What the phone's updater did last (BL-064)
    function updates(u) {
      if (!u) return 'off: no token on the phone';
      const words = { 'up to date': 'up to date with master', waiting: 'waiting', 'tests failed': 'the newest version failed its tests', failed: 'the newest version did not start', error: 'cannot reach GitHub' };
      return `${words[u.state] || u.state}${u.message ? ': ' + u.message : ''} (checked ${ago(u.checked_at)})`;
    }

    function renderCharts() {
      const hist = data && data.history, box = $('server-charts');
      if (!hist) { box.replaceChildren(); return; }
      if (!hist.at.length) { box.replaceChildren(h('p', { class: 'empty' }, 'No measurements in this period yet.')); return; }
      const todo = [];
      box.replaceChildren(
        hist.at[0] - hist.from > hist.step * 2 ? h('p', { class: 'muted intro' }, `Measured ${since(hist.at[0])}; the charts fill up from there.`) : '',
        ...GROUPS.flatMap(([name, charts]) => [h('h2', { class: 'group' }, name), h('div', { class: 'charts' }, charts.map((c) => {
          const el = h('figure', { class: 'chart', 'data-chart': c.lines[0][0] }); todo.push(() => draw(el, c, hist)); return el;
        }))]));
      todo.forEach((f) => f()); // after they have their width
    }

    function draw(el, c, hist) {
      const lines = c.lines.map(([key, name]) => ({ key, name, values: hist.series[key] || [] }));
      const all = lines.flatMap((l) => l.values).filter(known);
      const head = h('figcaption', null, h('span', null, c.title, c.note ? h('span', { class: 'muted note' }, ' ' + c.note) : null));
      if (!all.length) { el.replaceChildren(head, h('p', { class: 'empty small' }, 'The phone gives no value.')); return; }
      // A point is an average, so the true extremes come from the server; a sum has its extremes in the points
      const ends = (from) => (c.sum ? all : lines.map((l) => from[l.key]).filter(known));
      const high = Math.max(...ends(hist.highest)), low = Math.min(...ends(hist.lowest));
      const range = h('p', { class: 'muted range' }, `Lowest ${c.text(low)} · highest ${c.text(high)}`);

      const W = Math.max(260, el.clientWidth - 28), H = 150, L = 50, R = 10, T = 8, B = 22;
      const u = c.unit || 1, to = hist.from + { day: 1, week: 7, month: 30 }[hist.period] * 86400000;
      const marks = ticks((c.zero ? 0 : Math.min(...all)) / u, (c.max || Math.max(...all)) / u, c.whole);
      const bottom = marks[0] * u, top = marks[marks.length - 1] * u;
      const x = (t) => L + (Math.min(to, Math.max(hist.from, t)) - hist.from) / (to - hist.from) * (W - L - R), y = (v) => T + (top - v) / (top - bottom) * (H - T - B);
      const box = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', tabindex: 0, 'aria-label': `${c.title}, ${hist.period === 'month' ? '30 days' : 'a ' + hist.period}. Arrow keys move through the values.` });
      const label = (tx, ty, text, anchor) => { const t = svg('text', { x: tx, y: ty, class: 'tick', 'text-anchor': anchor }); t.textContent = text; box.append(t); };
      const digits = Math.max(0, -Math.floor(Math.log10(marks[1] - marks[0]) + 1e-9));
      marks.forEach((m, i) => {
        box.append(svg('line', { x1: L, x2: W - R, y1: y(m * u), y2: y(m * u), class: i ? 'grid' : 'axis' }));
        label(L - 6, y(m * u) + 4, u === 1 ? c.text(m).replace(/^(-?[\d.,]+)/, m.toLocaleString('en', { minimumFractionDigits: digits })) : `${m.toFixed(digits)} ${u === GB ? 'GB' : u === MB ? 'MB' : 'KB'}`, 'end');
      });
      for (const t of days(hist.period, hist.from, to)) if (x(t) > L + 14 && x(t) < W - R - 14) label(x(t), H - 6, hist.period === 'day' ? clock(t) : date(t), 'middle');
      lines.forEach((l, s) => {
        for (const piece of pieces(hist.at, l.values, hist.step)) {
          if (piece.length === 1) box.append(svg('circle', { class: 'dot s' + (s + 1), cx: x(piece[0][0]), cy: y(piece[0][1]), r: 2.5 }));
          else box.append(svg('path', { class: 'line s' + (s + 1), d: 'M' + piece.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join('L') }));
        }
      });

      // The nearest measurement to the pointer, or the next one with the arrow keys
      const cross = svg('line', { class: 'cross', y1: T, y2: H - B }); cross.setAttribute('visibility', 'hidden'); box.append(cross);
      let at = hist.at.length - 1;
      const point = (i) => {
        at = i; const px = x(hist.at[i]);
        cross.setAttribute('x1', px); cross.setAttribute('x2', px); cross.setAttribute('visibility', 'visible');
        const r = box.getBoundingClientRect(), tip = $('tooltip');
        tip.replaceChildren(h('span', { class: 'muted' }, `${date(hist.at[i])}, ${clock(hist.at[i])}`),
          ...lines.map((l, s) => h('div', null, h('i', { class: 'key s' + (s + 1) }), h('strong', null, known(l.values[i]) ? c.text(l.values[i]) : '-'), lines.length > 1 ? ' ' + l.name : '')));
        tip.hidden = false;
        tip.style.left = Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, r.left + px / W * r.width - tip.offsetWidth / 2)) + 'px';
        tip.style.top = Math.max(8, r.top - tip.offsetHeight - 4) + 'px';
      };
      const leave = () => { cross.setAttribute('visibility', 'hidden'); $('tooltip').hidden = true; };
      box.addEventListener('pointermove', (ev) => {
        const r = box.getBoundingClientRect(), t = hist.from + ((ev.clientX - r.left) / r.width * W - L) / (W - L - R) * (to - hist.from);
        point(hist.at.reduce((best, v, i) => (Math.abs(v - t) < Math.abs(hist.at[best] - t) ? i : best), 0));
      });
      box.addEventListener('pointerleave', leave); box.addEventListener('blur', leave);
      box.addEventListener('keydown', (ev) => {
        const move = { ArrowLeft: -1, ArrowRight: 1 }[ev.key];
        if (move) { ev.preventDefault(); point(Math.min(hist.at.length - 1, Math.max(0, at + move))); }
      });

      const id = c.lines[0][0], asTable = tables.has(id);
      head.append(h('button', { class: 'link', type: 'button', 'aria-label': `${asTable ? 'Chart' : 'Table'}: ${c.title}`, onclick: () => { if (asTable) tables.delete(id); else tables.add(id); draw(el, c, hist); } }, asTable ? 'Chart' : 'Table'));
      const table = () => h('div', { class: 'scroll' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, h('th', null, 'Time'), lines.map((l) => h('th', null, l.name)))),
        h('tbody', null, hist.at.map((t, i) => h('tr', null, h('td', null, `${date(t)}, ${clock(t)}`), lines.map((l) => h('td', null, known(l.values[i]) ? c.text(l.values[i]) : '-')))).reverse())));
      el.replaceChildren(head, lines.length > 1 ? h('div', { class: 'legend' }, lines.map((l, s) => h('span', null, h('i', { class: 'key s' + (s + 1) }), l.name))) : '', asTable ? table() : box, range);
    }

    // Where the time axis has labels: every 6 hours, every second day or every week, by the clock of this device
    function days(which, from, to) {
      const out = [], d = new Date(from);
      d.setHours(0, 0, 0, 0);
      while (d.getTime() <= to) { if (d.getTime() >= from) out.push(d.getTime()); if (which === 'day') d.setHours(d.getHours() + 6); else d.setDate(d.getDate() + (which === 'week' ? 2 : 7)); }
      return out;
    }

    function show() {
      if (shown) return;
      shown = true;
      frame(); renderNow(); renderCharts(); refresh();
      timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, LIVE_MS);
    }
    function hide() { if (shown) { shown = false; clearInterval(timer); $('tooltip').hidden = true; } }
    function forget() { hide(); data = problem = null; historyAt = 0; localStorage.removeItem(DATA_KEY); localStorage.removeItem(PERIOD_KEY); page.replaceChildren(); }
    return { show, hide, forget, refresh: () => { if (shown) refresh(true); }, redraw: () => { if (shown) renderCharts(); } };
  }

  // The phone server's address and key lie in the private source repository, read with the owner's GitHub token.
  // The GitHub token itself never goes to the server.
  function connect(GitHub, token) {
    let access = null;
    async function call(path, body, again) {
      access = access || await GitHub.readJson(token(), 'server/metrics-key.json');
      if (!access) throw new Error('The key for the server is not in the repository (server/metrics-key.json).');
      let res;
      try {
        res = await fetch(access.url + path, { cache: 'no-store', method: body ? 'POST' : 'GET', body: body ? JSON.stringify(body) : undefined,
          headers: { Authorization: 'Bearer ' + access.key, ...(body ? { 'Content-Type': 'application/json' } : {}) }, signal: AbortSignal.timeout(15000) });
      } catch (e) {
        const err = new Error(navigator.onLine === false ? 'No connection on this device.' : 'The server does not answer.'); err.silent = true; err.away = navigator.onLine !== false; throw err;
      }
      if (res.status === 401 && !again) { access = null; return call(path, body, true); } // the key was replaced
      if (res.status === 401) { const err = new Error('The server refuses the key. Run server/deploy.sh in the source repository.'); err.status = 401; throw err; }
      if (!res.ok) { const err = new Error(res.status === 502 ? 'The Cloudflare address answers, but the phone cannot be reached.' : `The server answered ${res.status}.`); err.silent = true; err.away = res.status >= 500; err.status = res.status; throw err; }
      return res.json();
    }
    return { call, forget: () => { access = null; } };
  }

  root.ServerPage = { connect, create, warnings, ticks, pieces };
})(typeof window === 'undefined' ? globalThis : window);
