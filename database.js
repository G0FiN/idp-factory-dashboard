/* factory-dashboard-v1.20.0 */
// The tab "Database" (BL-062): the tables of the phone server, their columns, links and number of records, refreshed
// every 5 seconds while the tab is open. The server reads all of it from the database itself, so a new table shows by itself.
(function (root) {
  'use strict';

  const LIVE_MS = 5000;
  const SHORT = 8; // columns shown before "more"

  // Layers: a table comes below the tables it links to
  function layers(tables) {
    const byName = new Map(tables.map((t) => [t.name, t])), depth = new Map();
    const of = (t, seen = new Set()) => {
      if (depth.has(t.name)) return depth.get(t.name);
      if (seen.has(t.name)) return 0; // a loop
      seen.add(t.name);
      const parents = t.columns.filter((c) => c.link && byName.has(c.link.table) && c.link.table !== t.name).map((c) => byName.get(c.link.table));
      const d = parents.length ? 1 + Math.max(...parents.map((p) => of(p, seen))) : 0;
      depth.set(t.name, d);
      return d;
    };
    const out = [];
    for (const t of tables) (out[of(t)] = out[of(t)] || []).push(t);
    return out.filter(Boolean);
  }

  function create({ h, svg, $, api }) {
    const page = $('database');
    let data = null, problem = null, timer = 0, shown = false, busy = false;
    const opened = new Set(); // tables with all their columns shown

    async function refresh() {
      if (busy) return;
      busy = true;
      try { const d = await api.call('/api/metrics/schema'); data = d; problem = null; } catch (e) { problem = e; } finally { busy = false; }
      if (shown) render();
    }

    function render() {
      if (!data) { page.replaceChildren(h('p', { class: 'empty', role: 'status' }, problem ? '⚠ ' + problem.message : 'Asking the server...')); return; }
      const same = page.querySelector('.schema') && JSON.stringify(shape(data)) === page.dataset.shape;
      if (same) { // only the numbers changed: no redraw, so nothing jumps
        for (const db of data.databases) for (const t of db.tables) {
          const el = page.querySelector(`[data-table="${CSS.escape(db.name + '.' + t.name)}"] .rows`);
          if (el) el.textContent = rows(t.rows);
        }
      } else {
        page.dataset.shape = JSON.stringify(shape(data));
        page.replaceChildren(h('p', { class: 'status-line', id: 'database-state' }), ...data.databases.map(drawDatabase));
        lines();
      }
      $('database-state').textContent = problem ? '⚠ ' + problem.message + ' The numbers are from ' + new Date(data.at).toLocaleTimeString('en', { hour12: false }) + '.'
        : 'Live: the numbers refresh every 5 seconds. Read from the database itself, so new tables and links appear by themselves.';
      $('database-state').classList.toggle('form-error', !!problem);
    }
    const shape = (d) => d.databases.map((db) => [db.name, db.tables.map((t) => [t.name, t.about, t.columns, opened.has(db.name + '.' + t.name)])]);
    const rows = (n) => `${n.toLocaleString('en')} ${n === 1 ? 'record' : 'records'}`;
    const bytes = (v) => (v >= 1048576 ? (v / 1048576).toFixed(1) + ' MB' : Math.round(v / 1024) + ' KB');

    function drawDatabase(db) {
      const title = db.name === 'app' ? 'Data of the app' : db.name === 'metrics' ? 'Measurements and incidents' : db.name;
      return h('section', { class: 'schema', 'data-db': db.name },
        h('h2', { class: 'group' }, title, h('span', { class: 'muted note' }, ` ${db.file}, ${bytes(db.size)}`)),
        h('div', { class: 'schema-body' }, svg('svg', { class: 'links', 'aria-hidden': 'true' }),
          ...layers(db.tables).map((layer) => h('div', { class: 'layer' }, layer.map((t) => drawTable(db, t))))));
    }

    function drawTable(db, t) {
      const id = db.name + '.' + t.name, all = opened.has(id) || t.columns.length <= SHORT + 1;
      const cols = all ? t.columns : t.columns.slice(0, SHORT);
      return h('article', { class: 'table-card', 'data-table': id, 'aria-label': `Table ${t.name}` },
        h('header', null, h('strong', null, t.name), h('span', { class: 'rows' }, rows(t.rows))),
        t.about ? h('p', { class: 'muted about' }, t.about) : null,
        h('ul', { class: 'columns' }, cols.map((c) => h('li', { 'data-column': c.name },
          h('span', { class: 'col-name' + (c.key ? ' key' : '') }, (c.key ? '🔑 ' : '') + c.name),
          c.link ? h('span', { class: 'col-link' }, `→ ${c.link.table}`) : h('span', { class: 'muted col-type' }, (c.type || '').toLowerCase())))),
        all ? null : h('button', { type: 'button', class: 'link', onclick: () => { opened.add(id); render(); } }, `${t.columns.length - SHORT} more columns`));
    }

    // A line from every linking column to the table it links to, drawn under the blocks
    function lines() {
      for (const section of page.querySelectorAll('.schema')) {
        const body = section.querySelector('.schema-body'), box = body.getBoundingClientRect(), pic = body.querySelector('svg.links');
        pic.setAttribute('width', body.scrollWidth); pic.setAttribute('height', body.scrollHeight); pic.replaceChildren();
        const at = (el) => { const r = el.getBoundingClientRect(); return { x: r.left - box.left + body.scrollLeft, y: r.top - box.top, w: r.width, h: r.height }; };
        const done = new Set();
        for (const card of section.querySelectorAll('.table-card')) {
          const db = section.dataset.db;
          for (const li of card.querySelectorAll('li[data-column]')) {
            const link = li.querySelector('.col-link');
            if (!link) continue;
            const target = section.querySelector(`[data-table="${CSS.escape(db + '.' + link.textContent.slice(2))}"]`);
            const pair = card.dataset.table + '>' + (target && target.dataset.table);
            if (!target || target === card || done.has(pair)) continue;
            done.add(pair);
            const a = at(card), b = at(target);
            const x1 = a.x + a.w / 2, y1 = a.y, x2 = b.x + b.w / 2, y2 = b.y + b.h, mid = (y1 + y2) / 2;
            pic.append(svg('path', { class: 'link-line', d: `M${x1},${y1} C${x1},${mid} ${x2},${mid} ${x2},${y2}` }));
            pic.append(svg('circle', { class: 'link-end', cx: x2, cy: y2, r: 3.5 }));
          }
        }
      }
    }

    function show() {
      if (shown) return;
      shown = true; render(); refresh();
      timer = setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, LIVE_MS);
    }
    function hide() { shown = false; clearInterval(timer); }
    function forget() { hide(); data = problem = null; opened.clear(); page.replaceChildren(); delete page.dataset.shape; }
    return { show, hide, forget, refresh, redraw: () => { if (shown && data) lines(); } };
  }

  root.Database = { create, layers };
})(typeof window === 'undefined' ? globalThis : window);
