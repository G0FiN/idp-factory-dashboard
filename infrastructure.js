/* factory-dashboard-v1.26.0 */
// The tab "Infrastructure" (BL-066): every part of the product, how they are connected, and whether each works, live.
// What the dashboard sees itself (the pages, GitHub, the Cloudflare Worker) is checked from here; what is on the phone
// comes from the server's own measurements. Behind a part that does not answer, the state is unknown, never "down".
(function (root) {
  'use strict';

  const LIVE_MS = 10000;
  const APP = '/idp-tracker/'; // the app on the same GitHub Pages site as this dashboard
  // [id, name, what it is, layer, on the phone]
  const PARTS = [
    ['app', 'IDP Tracker', 'the app, GitHub Pages', 0], ['dashboard', 'Factory dashboard', 'this page, GitHub Pages', 0],
    ['github', 'GitHub', 'source code, backlog, tests', 1], ['worker', 'Cloudflare Worker', 'the fixed address', 1], ['google', 'Google', 'sign-in', 1],
    ['tunnel', 'Tunnel', 'cloudflared', 2, true],
    ['server', 'Server', 'Node.js: sign-in, sync, metrics', 3, true], ['updater', 'Updater', 'takes new versions from GitHub', 3, true],
    ['appdb', 'App database', 'idp.db', 4, true], ['metricsdb', 'Measurements', 'metrics.db', 4, true]];
  // [from, to, what goes along]
  const LINKS = [['app', 'worker', 'sync'], ['dashboard', 'worker', 'metrics'], ['dashboard', 'github', 'backlog'], ['worker', 'tunnel', 'requests'],
    ['tunnel', 'server', 'requests'], ['server', 'appdb', 'data'], ['server', 'metricsdb', 'measurements'], ['server', 'google', 'sign-in keys'],
    ['updater', 'github', 'new versions'], ['updater', 'server', 'switches']];
  const WORDS = { ok: '✓ Works', warn: '⚠ Look', down: '✕ Down', unknown: '? Unknown' };

  const ago = (t, now) => { const m = Math.round((now - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
  const size = (b) => (b >= 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.round(b / 1024) + ' KB');

  // The state of every part: { id: [state, why] }. m: the server's answer or null; fail: why it is missing.
  function states({ m, fail, gh, app, self, online, now }) {
    const s = {};
    s.dashboard = self.newer ? ['warn', `version ${self.newer} is published; reload the page`] : ['ok', `version ${self.version}`];
    s.app = app === null ? ['unknown', 'checking...'] : app.ok ? ['ok', `version ${app.version || '?'} is published`] : ['down', `the page answered ${app.status || 'nothing'}`];
    s.github = !online ? ['unknown', 'this device is offline'] : gh.error ? ['warn', gh.error] : gh.savedAt ? ['ok', `read ${ago(gh.savedAt, now)}`] : ['unknown', 'not read yet'];
    const behind = (why) => { for (const id of ['tunnel', 'server', 'updater', 'appdb', 'metricsdb', 'google']) s[id] = ['unknown', why]; };
    if (!online) { s.app = s.worker = ['unknown', 'this device is offline']; behind('this device is offline'); return s; }
    if (!m) {
      if (fail && fail.status === 502) { s.worker = ['ok', 'answers, but cannot reach the phone']; behind('the phone cannot be reached'); s.tunnel = ['down', 'no way to the phone: the tunnel or the phone is off']; }
      else if (fail && fail.status === 401) { s.worker = ['ok', 'answers']; behind('the server refuses the key'); s.server = ['warn', 'refuses the key; run server/deploy.sh']; }
      else if (fail) { s.worker = ['down', 'does not answer']; behind('nothing answers in front of it'); }
      else { s.worker = ['unknown', 'checking...']; behind('checking...'); }
      return s;
    }
    const v = m.values, p = m.programs, db = m.database, u = p.updates;
    s.worker = ['ok', 'answers'];
    s.tunnel = !p.tunnel.running || v.tunnel_links === 0 ? ['down', 'not connected to Cloudflare']
      : ['ok', [v.tunnel_links !== null && `${v.tunnel_links} connections`, v.tunnel_delay !== null && `${Math.round(v.tunnel_delay)} ms`].filter(Boolean).join(', ') || 'runs'];
    s.server = ['ok', `version ${p.server.commit ? p.server.commit.slice(0, 7) : p.server.version}, up ${ago(p.server.since, now).replace(' ago', '')}`];
    s.updater = !u ? ['unknown', 'off: no GitHub token on the phone']
      : u.state === 'up to date' ? ['ok', `up to date with master, checked ${ago(u.checked_at, now)}`]
      : u.state === 'waiting' ? ['ok', u.message || 'waiting for the tests'] : ['warn', u.message || u.state];
    s.appdb = db.ok === false ? ['down', 'the file is damaged'] : ['ok', `${size(db.size)}, ${db.items} activities, ${db.accounts} ${db.accounts === 1 ? 'account' : 'accounts'}`];
    s.metricsdb = ['ok', `${size(db.metrics_size)}, ${db.samples.toLocaleString('en')} measurements`];
    const g = p.google || {};
    s.google = g.ok === true ? ['ok', `reached from the phone ${ago(g.checked_at, now)}`] : g.ok === false ? ['down', 'the phone cannot reach it: nobody can sign in'] : ['unknown', 'not checked yet'];
    return s;
  }

  // The phone itself: the frame around its parts
  function phoneState(m, s) {
    if (!m) return ['unknown', s.tunnel[1]];
    const v = m.values, bits = [`battery ${v.bat_level ?? '?'}%`, v.bat_plugged === 1 ? 'on power' : v.bat_plugged === 0 ? 'not on power' : null, v.bat_temp !== null ? `${v.bat_temp.toFixed(1)} °C` : null].filter(Boolean);
    return [v.bat_plugged === 0 || v.bat_temp >= 43 ? 'warn' : 'ok', bits.join(', ')];
  }

  function create({ h, svg, $, badge, api, github, notify }) {
    const page = $('infrastructure');
    let m = null, fail = null, app = null, self = { version: root.DASHBOARD_VERSION }, timer = 0, shown = false, busy = false, at = 0;

    async function check(path) {
      try { const res = await fetch(path, { cache: 'no-store' }); return { ok: res.ok, status: res.status, text: res.ok ? await res.text() : '' }; } catch (e) { return { ok: false, status: 0, text: '' }; }
    }
    async function refresh() {
      if (busy) return;
      busy = true;
      const [server, page1, own] = await Promise.all([
        api.call('/api/metrics').then((d) => ({ d }), (e) => ({ e })), check(APP), check('./index.html')]);
      m = server.d || null; fail = server.e || null;
      app = { ok: page1.ok, status: page1.status, version: (/app\.js\?v=([\d.]+)/.exec(page1.text) || [])[1] };
      const published = (/app\.js\?v=([\d.]+)/.exec(own.text) || [])[1];
      self = { version: root.DASHBOARD_VERSION, newer: published && published !== root.DASHBOARD_VERSION ? published : null };
      at = Date.now(); busy = false;
      if (shown) render();
    }

    function card(id, name, what, st) {
      return h('article', { class: 'infra-card ' + st[0], 'data-part': id, 'aria-label': `${name}: ${WORDS[st[0]]}, ${st[1]}` },
        h('header', null, h('strong', null, name), badge({ ok: 'pending', warn: 'warning', down: 'critical', unknown: 'plain' }[st[0]], WORDS[st[0]])),
        h('p', { class: 'muted about' }, what), h('p', { class: 'why' }, st[1]));
    }

    function render() {
      const now = Date.now(), s = states({ m, fail, gh: github(), app, self, online: navigator.onLine !== false, now }), ph = phoneState(m, s);
      const layer = (n) => h('div', { class: 'layer' }, PARTS.filter((x) => x[3] === n).map(([id, name, what]) => card(id, name, what, s[id])));
      if (notify) notify({ down: PARTS.filter(([id]) => s[id][0] === 'down').map(([, n]) => n) }); // BL-076: the card names what is down
      const counts = Object.values(s).reduce((c, [st]) => ({ ...c, [st]: (c[st] || 0) + 1 }), {});
      page.replaceChildren(
        h('p', { class: 'status-line' }, `${counts.ok || 0} of ${PARTS.length} parts work` + (counts.down ? `, ${counts.down} down` : '') + (counts.warn ? `, ${counts.warn} to look at` : '') + (counts.unknown ? `, ${counts.unknown} unknown` : '') +
          (at ? `. Checked ${new Date(at).toLocaleTimeString('en', { hour12: false })}, every 10 seconds while this tab is open.` : '. Checking...')),
        h('div', { class: 'infra-body' }, svg('svg', { class: 'links', 'aria-hidden': 'true' }), layer(0), layer(1),
          h('section', { class: 'phone-box ' + ph[0], 'aria-label': 'Pixel 8' },
            h('header', null, h('strong', null, 'Pixel 8'), h('span', { class: 'muted' }, ' Termux, at home · '), h('span', null, ph[1])),
            layer(2), layer(3), layer(4))),
        h('ul', { class: 'infra-legend muted' }, LINKS.map(([a, b, what]) => h('li', null, `${name(a)} → ${name(b)}: ${what}`))));
      lines(s);
    }
    const name = (id) => PARTS.find((x) => x[0] === id)[1];

    function lines(s) {
      const body = page.querySelector('.infra-body'), pic = body.querySelector('svg.links'), box = body.getBoundingClientRect();
      pic.setAttribute('width', body.scrollWidth); pic.setAttribute('height', body.scrollHeight); pic.replaceChildren();
      const rect = (id) => { const r = body.querySelector(`[data-part="${id}"]`).getBoundingClientRect(); return { x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height }; };
      for (const [from, to] of LINKS) {
        const a = rect(from), b = rect(to), broken = [s[from][0], s[to][0]].includes('down');
        let d;
        if (Math.abs(a.y - b.y) < 10) { // side by side
          const left = a.x < b.x, x1 = left ? a.x + a.w : a.x, x2 = left ? b.x : b.x + b.w, y = a.y + a.h / 2;
          d = `M${x1},${y} L${x2},${y}`;
        } else {
          const down = a.y < b.y, x1 = a.x + a.w / 2, y1 = down ? a.y + a.h : a.y, x2 = b.x + b.w / 2, y2 = down ? b.y : b.y + b.h, mid = (y1 + y2) / 2;
          d = `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}`;
        }
        pic.append(svg('path', { class: 'link-line' + (broken ? ' broken' : ''), d, 'data-link': `${from}-${to}` }));
      }
    }

    function show() {
      if (shown) return;
      shown = true; render(); refresh();
      timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, LIVE_MS);
    }
    function hide() { shown = false; clearInterval(timer); }
    function forget() { hide(); m = fail = app = null; at = 0; page.replaceChildren(); }
    return { show, hide, forget, refresh: () => { if (shown) refresh(); }, redraw: () => { if (shown) render(); } };
  }

  root.Infrastructure = { create, states, PARTS, LINKS };
})(typeof window === 'undefined' ? globalThis : window);
