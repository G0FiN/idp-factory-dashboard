/* factory-dashboard-v1.25.2 */
// The tab "Incidents" (BL-061): what went wrong on the phone server, written down by the server itself.
// The tab shows how many have not been seen yet, so this is asked every minute, also while another tab is open.
(function (root) {
  'use strict';

  const DATA_KEY = 'idp_factory_dashboard_incidents_v1';
  const KINDS = {
    silent: ['The server was away', 'No measurement for this long: the phone was off, asleep or without a connection.'],
    crash: ['The server stopped unexpectedly', 'It started again by itself. Agents find the reason with server/deploy.sh logs.'],
    reboot: ['The phone restarted', 'Android restarted the phone or it was switched off; the server came back by itself.'],
    power: ['Not on power', 'Plug the phone into its charger.'],
    battery: ['The battery is low', 'Plug the phone into its charger soon, or the server stops.'],
    hot: ['The phone is hot', 'Give it air, out of the sun, off soft surfaces.'],
    tunnel: ['No way in from the internet', 'The tunnel to Cloudflare was down; the app could not sync.'],
    memory: ['The memory is almost full', 'Look at the Server tab, which program takes it.'],
    storage: ['The storage is almost full', 'Old files on the phone can go.'],
    errors: ['Requests failed', 'The server answered with an error. Agents find the reason with server/deploy.sh logs.'],
    database: ['The database file is damaged', 'Ask an agent at once; do not restart the phone.'],
    deploy: ['A new version did not start', 'The phone went back to the version before by itself and does not try this one again. Agents see why with server/deploy.sh logs node.'],
    backup: ['A copy of the database failed', 'The server keeps working; an update waits for a copy. Agents see why with server/deploy.sh logs node.'],
    backups: ['No new copy of the database for 2 days', 'Look at Copies of the database on the Server tab: the phone, Google Drive and the Mac.'],
    unreachable: ['The server does not answer now', 'The phone is off, asleep or without a connection, or Cloudflare cannot reach it.']
  };

  // How bad it was, in words
  function worst(kind, v, count) {
    if (v === null || v === undefined) return '';
    if (kind === 'power' || kind === 'battery') return `lowest charge ${Math.round(v)}%`;
    if (kind === 'hot') return `up to ${v.toFixed(1)} °C`;
    if (kind === 'memory' || kind === 'storage') return `up to ${Math.round(v)}% used`;
    if (kind === 'errors') return count(v, 'failed request');
    if (kind === 'crash') return v > 1 ? `${v} times in a row` : '';
    return '';
  }
  function length(ms) {
    const min = Math.round(ms / 60000);
    if (min < 1) return 'under a minute';
    if (min < 60) return `${min} min`;
    const h = Math.floor(min / 60), m = min % 60;
    if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
    return `${Math.round(h / 24)} days`;
  }

  function create({ h, $, badge, plural, api, notify }) {
    const page = $('incidents');
    let data = null, problem = null, shown = false, busy = false, awaySince = null;
    try { data = JSON.parse(localStorage.getItem(DATA_KEY) || 'null'); } catch (e) { /* not used */ }
    const when = (t) => new Date(t).toLocaleString('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

    async function refresh(body) {
      if (busy && !body) return;
      busy = true;
      try {
        data = await api.call('/api/metrics/incidents', body);
        problem = null; awaySince = null;
        try { localStorage.setItem(DATA_KEY, JSON.stringify(data)); } catch (e) { /* full */ }
      } catch (e) {
        problem = e;
        if (e.away && !awaySince) awaySince = Date.now();
      } finally { busy = false; }
      render();
    }

    function count() {
      const n = (data ? data.unseen : 0) + (problem && problem.away ? 1 : 0);
      $('count-incidents').textContent = n ? String(n) : '';
      // BL-076: the cards Incidents and Server say when something needs the owner
      if (notify) notify({ unseen: data ? data.unseen : 0, open: data ? data.incidents.filter((x) => !x.ended).length : 0, away: !!(problem && problem.away) });
    }

    function see(ids) { if (ids.length) refresh({ seen: ids }); }

    function row(x, now) {
      const [title, help] = KINDS[x.kind] || [x.kind, ''];
      const open = !x.ended;
      const bits = [open ? `since ${when(x.began)}, ${length(now - x.began)} so far` : `${when(x.began)} to ${when(x.ended)}, ${length(x.ended - x.began)}`, worst(x.kind, x.worst, plural)].filter(Boolean);
      return h('li', { class: 'incident' + (open ? ' open' : ''), 'data-id': x.id ?? null },
        h('div', { class: 'q-head' }, badge(open ? 'critical' : 'plain', open ? '⚠ Now' : 'Over'), x.seen === null ? badge('warning', 'New') : null, h('strong', null, title)),
        h('p', { class: 'muted' }, bits.join(' · ')), help ? h('p', null, help) : null,
        x.seen === null && x.id ? h('div', { class: 'q-actions' }, h('button', { type: 'button', onclick: () => see([x.id]) }, 'Seen')) : null);
    }

    function render() {
      count();
      if (!shown) return;
      const now = Date.now(), list = data ? data.incidents : [];
      const away = problem && problem.away ? [{ kind: 'unreachable', began: awaySince, ended: null, seen: null }] : [];
      const open = [...away, ...list.filter((x) => !x.ended)], over = list.filter((x) => x.ended);
      const unseen = list.filter((x) => x.seen === null).map((x) => x.id);
      page.replaceChildren(...[
        h('p', { class: 'muted intro' }, 'The server checks itself every minute and writes down what went wrong. A short stop for an update is not an incident.'),
        problem && !problem.away ? h('p', { class: 'form-error', role: 'alert' }, problem.message) : null,
        unseen.length > 1 ? h('button', { type: 'button', class: 'link', onclick: () => see(unseen) }, `Mark all ${unseen.length} as seen`) : null,
        h('h2', { class: 'group' }, 'Now'),
        open.length ? h('ul', { class: 'questions' }, open.map((x) => row(x, now))) : h('p', { class: 'empty' }, data ? '✓ Nothing is wrong now.' : 'Asking the server...'),
        h('h2', { class: 'group' }, 'Earlier'),
        over.length ? h('ul', { class: 'questions' }, over.map((x) => row(x, now))) : h('p', { class: 'empty' }, data ? 'No incidents recorded.' : ''),
        data && list.length >= 200 ? h('p', { class: 'muted' }, 'The newest 200 are shown; the server keeps a year.') : null].filter(Boolean));
    }

    function show() { shown = true; render(); refresh(); }
    function hide() { shown = false; }
    function forget() { data = problem = null; awaySince = null; localStorage.removeItem(DATA_KEY); page.replaceChildren(); count(); }
    return { show, hide, forget, refresh: () => refresh(), count };
  }

  root.Incidents = { create, worst, length };
})(typeof window === 'undefined' ? globalThis : window);
