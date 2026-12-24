/* factory-dashboard-v1.26.0 */
(function () {
  'use strict';

  const VERSION = '1.26.0';
  window.DASHBOARD_VERSION = VERSION;
  const TOKEN_KEY = 'idp_factory_dashboard_token_v1';
  const DATA_KEY = 'idp_factory_dashboard_data_v1';
  const TAB_KEY = 'idp_factory_dashboard_tab_v1';
  const OUTBOX_KEY = 'idp_factory_dashboard_outbox_v1';
  const SORT_KEY = 'idp_factory_dashboard_sort_v1'; // BL-081: how Waiting for you is sorted, on this device
  const SEEN_KEY = 'idp_factory_dashboard_seen_v1'; // BL-088: the open points already shown on this device's screen
  const FOLD_KEY = 'idp_factory_dashboard_folded_v1'; // BL-080: which groups of Waiting for you are folded, on this device
  const SENT_KEEP_MS = 24 * 3600 * 1000;
  const REFRESH_MS = 60000;
  const TABS = ['conveyor', 'agents', 'stuck', 'waiting', 'throughput', 'server', 'incidents', 'database', 'infrastructure'];
  const KIND = { question: 'Question', decision: 'Decision', action: 'Action', verify: 'Check' };
  const { Model, GitHub, ServerPage, Incidents, Database, Infrastructure } = window;

  const $ = (id) => document.getElementById(id);
  const state = { token: null, raw: null, savedAt: null, loading: false, error: null, offline: false, lastTry: 0, outbox: [], sending: false };
  const drafts = new Map(); // question id -> { mode, text }: half-typed answers survive a refresh
  const questions = new Map(); // question id -> the question as last rendered

  // Every text from the repository goes in as text, never as HTML
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c.nodeType ? c : String(c));
    return el;
  }
  const svg = (tag, attrs) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    return el;
  };

  function ago(ms, now = Date.now()) {
    const min = Math.round((now - ms) / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min ago`;
    const hours = Math.round(min / 60);
    if (hours < 48) return `${hours} h ago`;
    return `${Math.round(hours / 24)} days ago`;
  }
  const days = (n) => (n === null || n === undefined ? '-' : n === 1 ? '1 day' : `${n} days`);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const repoUrl = (path, ref) => `https://github.com/${GitHub.REPO}/blob/${encodeURIComponent(ref || GitHub.BASE).replace(/%2F/g, '/')}/${path}`;

  // ---------- storage ----------
  function save() {
    try { localStorage.setItem(DATA_KEY, JSON.stringify({ raw: state.raw, savedAt: state.savedAt })); } catch (e) { /* full: keep it in memory */ }
  }
  function restore() {
    try {
      const d = JSON.parse(localStorage.getItem(DATA_KEY) || 'null');
      if (d && d.raw) { state.raw = d.raw; state.savedAt = d.savedAt; }
    } catch (e) { /* ignore a broken copy */ }
  }

  // ---------- the owner's actions (BL-030): one new file per action in the inbox, applied by the owner's next /refine ----------
  function loadOutbox() {
    try { state.outbox = JSON.parse(localStorage.getItem(OUTBOX_KEY) || '[]').filter((a) => a && a.file && a.body); } catch (e) { state.outbox = []; }
  }
  function saveOutbox() { localStorage.setItem(OUTBOX_KEY, JSON.stringify(state.outbox)); }

  function act(q, type, verdict, text) {
    const at = new Date();
    const rand = Array.from(crypto.getRandomValues(new Uint8Array(3)), (b) => b.toString(16).padStart(2, '0')).join('');
    const idea = type === 'idea';
    const file = `${at.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '')}-${idea ? 'IDEA' : q.id}-${rand}.json`;
    const body = idea ? { schema: 1, type } : { schema: 1, type, question: q.id };
    if (verdict) body.verdict = verdict;
    Object.assign(body, { text: text || '', at: at.toISOString(), device: 'dashboard ' + VERSION });
    state.outbox.push({ file, question: idea ? null : q.id, type, verdict, body, state: 'queued', error: null });
    drafts.delete(q.id);
    saveOutbox();
    updateControls();
    flush();
  }

  async function flush() {
    if (state.sending || !state.token) return;
    state.sending = true;
    try {
      for (const a of state.outbox.filter((x) => x.state === 'queued')) {
        try {
          const sha = await GitHub.sendAction(state.token, a);
          Object.assign(a, { state: 'sent', sentAt: Date.now(), commitSha: sha, error: null });
        } catch (e) {
          if (e instanceof GitHub.AuthError) { a.error = e.message; break; }
          if (e.offline) { a.error = null; break; }
          a.error = e.message;
          break;
        } finally { saveOutbox(); }
      }
    } finally {
      state.sending = false;
      updateControls();
    }
  }

  // A sent action is done once master shows the question answered, or the source could not apply it
  function pruneOutbox() {
    const b = state.raw && state.raw.master && state.raw.master.backlog;
    if (!b) return;
    const open = new Set((b.questions || []).filter((x) => x.status === 'open').map((x) => x.id));
    const failed = new Set((b.inbox_failed || []).map((f) => f.file.split('/').pop()));
    const before = state.outbox.length;
    // An idea is filed once master has its commit and the file has left the inbox (an agent run took it)
    const m = state.raw.master;
    const filed = (a) => (m.commits || []).some((c) => c.sha === a.commitSha) && !(m.inbox || []).includes(a.file);
    state.outbox = state.outbox.filter((a) => a.state === 'queued' ||
      (a.type === 'idea' ? !filed(a) && !failed.has(a.file) : open.has(a.question) && !failed.has(a.file)) && Date.now() - a.sentAt < SENT_KEEP_MS);
    if (state.outbox.length !== before) saveOutbox();
  }

  function pendingFor(qid) {
    const mine = state.outbox.find((a) => a.question === qid);
    if (mine) return mine.state === 'queued'
      ? { label: mine.error ? 'Not sent' : 'Waiting for a connection', error: mine.error, action: mine }
      : { label: 'Sent; the next /refine applies it' };
    const names = (state.raw && state.raw.master && state.raw.master.inbox) || [];
    if (names.some((n) => n.includes(`-${qid}-`))) return { label: 'Sent; the next /refine applies it' };
    return null;
  }

  // Open points of an item split into those that still need the owner and those he has answered (BL-042).
  // Answered: sent from this device (or waiting for a connection), or already in the inbox on master
  function splitOpen(ids) {
    const sent = ids.filter((id) => { const p = pendingFor(id); return p && !p.error; });
    return { open: ids.filter((id) => !sent.includes(id)), sent };
  }
  function openBadges(ids) {
    const { open, sent } = splitOpen(ids);
    if (!ids.length) return [];
    if (!open.length) return [badge('pending', '✓ All answered, waiting for /refine')];
    return [badge('warning', '? ' + plural(open.length, 'open point')), sent.length ? badge('pending', `✓ ${sent.length} sent`) : null];
  }

  // A button that needs a second tap, so a stray tap never passes a check
  function confirmButton(label, confirmLabel, onConfirm) {
    let armed = 0;
    const b = h('button', { type: 'button', class: 'act-ok' }, label);
    b.addEventListener('click', () => {
      if (armed) { clearTimeout(armed); onConfirm(); return; }
      b.textContent = confirmLabel; b.classList.add('armed');
      armed = setTimeout(() => { armed = 0; b.textContent = label; b.classList.remove('armed'); }, 4000);
    });
    return b;
  }

  function textForm(q, mode, label, placeholder, onSend) {
    const draft = drafts.get(q.id) || { mode, text: '' };
    const area = h('textarea', { rows: 3, placeholder, 'aria-label': `${label} for ${q.id}` });
    area.value = draft.text;
    const send = h('button', { type: 'button', class: 'primary' }, 'Send');
    const sync = () => { drafts.set(q.id, { mode, text: area.value }); send.disabled = !area.value.trim(); };
    area.addEventListener('input', sync); sync();
    send.addEventListener('click', () => { if (area.value.trim()) onSend(area.value.trim()); });
    const cancel = h('button', { type: 'button' }, 'Cancel');
    cancel.addEventListener('click', () => { drafts.delete(q.id); updateControls(); });
    return h('div', { class: 'q-form' }, area, h('div', { class: 'q-buttons' }, send, cancel));
  }

  function controls(q) {
    const box = h('div', { class: 'q-actions', 'data-q': q.id });
    const p = pendingFor(q.id);
    if (p) {
      box.append(badge(p.error ? 'critical' : 'pending', p.label));
      if (p.error) {
        const retry = h('button', { type: 'button' }, 'Send again');
        retry.addEventListener('click', () => { p.action.error = null; saveOutbox(); flush(); });
        box.append(h('span', { class: 'form-error' }, p.error), retry);
      }
      return box;
    }
    const draft = drafts.get(q.id);
    const open = (mode) => { drafts.set(q.id, { mode, text: '' }); updateControls(); };
    if (q.kind === 'verify') {
      if (draft) box.append(textForm(q, 'fail', 'Feedback', 'What did not work? Your words go into the item as they are.', (t) => act(q, 'check', 'fail', t)));
      else box.append(confirmButton('OK', 'Tap again: it works', () => act(q, 'check', 'pass', '')),
        h('button', { type: 'button', onclick: () => open('fail') }, 'Feedback'),
        // BL-079: the owner hands the check to the agent; /refine checks it itself and writes what it saw
        confirmButton('Leave it to the agent', 'Tap again: the agent checks it', () => act(q, 'check', 'agent', '')));
    } else {
      if (draft) box.append(textForm(q, 'answer', 'Answer', 'Your answer, in your own words.', (t) => act(q, 'answer', null, t)));
      else {
        if (q.kind === 'action') box.append(confirmButton('Done', 'Tap again: done', () => act(q, 'answer', null, 'Done.')));
        // BL-073: short answers written by the agent; one tap sends one as a typed answer
        const quick = (Array.isArray(q.quick) ? q.quick : []).filter((x) => typeof x === 'string' && x.trim());
        const other = (x) => /^(change something|other|something else)\b/i.test(x.trim());
        for (const text of quick) {
          if (other(text)) box.append(h('button', { type: 'button', class: 'quick', onclick: () => open('answer') }, text));
          else box.append(h('button', { type: 'button', class: 'quick', onclick: () => act(q, 'answer', null, text) }, text));
        }
        if (!quick.some(other)) box.append(h('button', { type: 'button', onclick: () => open('answer') }, quick.length ? 'Other answer' : 'Answer'));
      }
    }
    return box;
  }

  // Redraws every set of buttons in place (the Waiting tab and an open item)
  function updateControls() {
    for (const el of document.querySelectorAll('.q-actions[data-q]')) {
      const q = questions.get(el.dataset.q);
      if (q) el.replaceWith(controls(q));
    }
    const box = document.getElementById('ideas');
    if (box) box.replaceWith(ideasBox());
    // The cards and the tab count follow what was sent (BL-042)
    if (!state.raw) return;
    const view = data();
    for (const el of document.querySelectorAll('#conveyor .card[data-id]')) {
      const it = view.items.find((x) => x.id === el.dataset.id);
      if (it) el.replaceWith(card(it, view));
    }
    countWaiting(view);
  }

  // BL-076: a card shows a red mark with the number and one line of why while its section needs the owner
  const signals = {};
  const lines = {}; // each card's own line, shown again when its section is calm
  function signal(part) {
    Object.assign(signals, part);
    const marks = Model.attention(signals);
    for (const [tab, a] of Object.entries(marks)) {
      const mark = document.getElementById('mark-' + tab), line = document.getElementById('line-' + tab);
      if (!mark || !line) continue;
      if (!(tab in lines)) lines[tab] = line.textContent;
      mark.hidden = !a.n; mark.textContent = a.n ? String(a.n) : '';
      mark.setAttribute('aria-label', a.why);
      mark.closest('.home-card').classList.toggle('needs-you', a.n > 0);
      if (a.n) line.textContent = a.why; else if (tab !== 'waiting') line.textContent = lines[tab];
    }
  }

  // The tab counts what still needs the owner: answered points no longer count (BL-042)
  function countWaiting(view) {
    const failed = ((state.raw.master.backlog || {}).inbox_failed) || [];
    const needed = splitOpen(Model.waiting(view.questions, Date.now()).map((q) => q.id)).open.length + failed.length;
    $('count-waiting').textContent = needed ? String(needed) : '';
    $('count-waiting').closest('.home-card').classList.toggle('attention', needed > 0);
    signal({ waiting: needed });
    if (!needed) $('line-waiting').textContent = 'Nothing waits for you';
    const nb = document.getElementById('owner-numbers'); // BL-071: the numbers follow what was sent
    if (nb) nb.replaceWith(numbers(needed));
    return needed;
  }

  // ---------- ideas (BL-027): a new inbox file; the next /refine turns it into an item ----------
  const IDEA = { id: 'IDEA' };
  function ideasBox() {
    const box = h('section', { id: 'ideas', class: 'ideas' });
    const draft = drafts.get(IDEA.id);
    if (draft) {
      box.append(textForm(IDEA, 'idea', 'Idea', 'Your idea, in your own words. It is saved as you write it.', (t) => act(IDEA, 'idea', null, t)));
    } else {
      box.append(h('button', { type: 'button', class: 'primary add-idea', onclick: () => { drafts.set(IDEA.id, { mode: 'idea', text: '' }); updateControls(); const t = document.querySelector('#ideas textarea'); if (t) t.focus(); } }, '+ Add idea'));
    }
    const list = ideaCards();
    if (list.length) box.append(h('h3', { class: 'idea-list-title' }, 'Sent ideas'), h('ul', { class: 'idea-list' }, list));
    return box;
  }

  // BL-077: every sent idea is a card of its own: its whole text (BL-084), when, its state; Edit and Delete until /refine takes it
  const ideaTexts = new Map();   // inbox file -> its idea, read from GitHub (ideas sent from another device)
  const ideaNotes = new Map();   // inbox file -> what happened to it ("Filed by /refine as it was")
  const ideaErrors = new Map();  // inbox file -> why Delete did not work
  let ideaEdit = null;           // { file, text } while one is being changed
  const shortTime = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toLocaleString('en', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : ''; };
  function ideaCards() {
    const m = (state.raw && state.raw.master) || {};
    const inbox = (m.inbox || []).filter((n) => n.includes('-IDEA-'));
    const cards = [];
    const mine = state.outbox.filter((x) => x.type === 'idea');
    for (const a of mine) {
      const label = a.state === 'sent' ? 'Waiting for /refine' : a.error ? 'Not sent' : 'Waiting for a connection';
      cards.push(ideaCard({ file: a.file, text: a.body.text, at: a.body.at, label, tone: a.error ? 'critical' : 'pending', error: a.error, action: a, editable: true }));
    }
    const own = new Set(mine.map((a) => a.file));
    for (const name of inbox.filter((n) => !own.has(n))) {
      const got = ideaTexts.get(name);
      if (got === undefined) readOther(name);
      if (got === null) continue; // gone: /refine took it
      cards.push(ideaCard({ file: name, text: got ? got.text : 'Loading\u2026', at: got ? got.at : null, label: 'Waiting for /refine', tone: 'pending', other: true, editable: !!got }));
    }
    for (const [file, note] of ideaNotes) if (!own.has(file) && (ideaTexts.get(file) === null || !inbox.includes(file))) cards.push(h('li', { class: 'idea-card', 'data-file': file }, h('p', { class: 'muted' }, note)));
    for (const r of (m.backlog || {}).ideas || []) {
      const item = /BL-\d+/.exec(r.item || '');
      cards.push(ideaCard({ file: null, text: r.text, at: r.date, label: item ? `Filed as ${item[0]}` : 'Filed; the next /refine makes it an item', tone: 'plain', editable: false }));
    }
    return cards;
  }
  async function readOther(name) {
    ideaTexts.set(name, false);
    try {
      const f = await GitHub.readIdea(state.token, name);
      ideaTexts.set(name, f ? { text: String(f.body.text || ''), at: f.body.at || null } : null);
    } catch (e) { ideaTexts.delete(name); return; }
    refreshIdeas();
    if (state.raw) renderConveyor(data()); // BL-086: its card in Intake
  }
  function refreshIdeas() {
    const panel = $('idea-panel');
    if (panel.hidden || (document.activeElement && document.activeElement.closest && document.activeElement.closest('#idea-panel textarea'))) return;
    const old = panel.querySelector('.idea-list');
    const list = ideaCards();
    if (old) old.replaceChildren(...list);
    else if (list.length) { const box = panel.querySelector('#ideas'); if (box) box.append(h('h3', { class: 'idea-list-title' }, 'Sent ideas'), h('ul', { class: 'idea-list' }, list)); }
  }
  function ideaCard(x) {
    const li = h('li', { class: 'idea-card', 'data-file': x.file });
    if (ideaEdit && ideaEdit.file === x.file) {
      const area = h('textarea', { rows: 4, 'aria-label': 'Change the idea' }); area.value = ideaEdit.text;
      area.addEventListener('input', () => { ideaEdit.text = area.value; save.disabled = !area.value.trim(); });
      const save = h('button', { type: 'button', class: 'primary' }, 'Save');
      save.addEventListener('click', () => changeIdea(x, area.value.trim()));
      const cancel = h('button', { type: 'button', onclick: () => { ideaEdit = null; refreshIdeasNow(); } }, 'Cancel');
      li.append(area, h('div', { class: 'q-buttons' }, save, cancel));
      if (ideaEdit.error) li.append(h('p', { class: 'form-error' }, ideaEdit.error));
      return li;
    }
    const text = h('p', { class: 'idea-text' }, x.text); // BL-084: the whole text, its lines kept
    li.append(text, h('div', { class: 'idea-meta' }, badge(x.tone, x.label), x.at ? h('span', { class: 'muted' }, shortTime(x.at)) : null, x.other ? h('span', { class: 'muted' }, 'from another device') : null));
    if (x.error) {
      const retry = h('button', { type: 'button' }, 'Send again');
      retry.addEventListener('click', () => { x.action.error = null; saveOutbox(); flush(); });
      li.append(h('div', { class: 'q-actions' }, h('span', { class: 'form-error' }, x.error), retry));
    }
    if (ideaErrors.has(x.file)) li.append(h('p', { class: 'form-error' }, ideaErrors.get(x.file)));
    if (x.editable && x.file) {
      li.append(h('div', { class: 'q-actions idea-actions' },
        h('button', { type: 'button', onclick: () => { ideaEdit = { file: x.file, text: x.text }; refreshIdeasNow(); const t = document.querySelector('#idea-panel .idea-card textarea'); if (t) t.focus(); } }, 'Edit'),
        confirmButton('Delete', 'Tap again: delete', () => changeIdea(x, null))));
    }
    return li;
  }
  function refreshIdeasNow() { const old = $('idea-panel').querySelector('.idea-list'); if (old) old.replaceChildren(...ideaCards()); }
  // Save (text) or Delete (null): a queued idea changes on this device; a sent one changes its file in the inbox
  async function changeIdea(x, text) {
    const a = x.action;
    if (a && a.state === 'queued') {
      if (text === null) state.outbox = state.outbox.filter((y) => y !== a); else a.body.text = text;
      saveOutbox(); ideaEdit = null; refreshIdeasNow(); return;
    }
    ideaErrors.delete(x.file);
    try {
      const r = await GitHub.changeIdea(state.token, x.file, text);
      if (r === 'filed') ideaNotes.set(x.file, '/refine had already taken this idea; it is filed as it was.');
      else if (r === 'deleted') ideaNotes.set(x.file, 'Idea deleted.');
      if (r === 'saved') { if (a) a.body.text = text; ideaTexts.set(x.file, { text, at: (ideaTexts.get(x.file) || {}).at || x.at }); }
      if (r !== 'saved' && a) state.outbox = state.outbox.filter((y) => y !== a);
      if (r !== 'saved') ideaTexts.set(x.file, null);
      saveOutbox(); ideaEdit = null;
    } catch (e) {
      if (ideaEdit) ideaEdit.error = e.offline ? 'No connection to GitHub; try again when online.' : e.message;
      else ideaErrors.set(x.file, e.offline ? 'No connection to GitHub; try again when online.' : e.message);
    }
    refreshIdeasNow();
  }

  const api = ServerPage.connect(GitHub, () => state.token);
  const serverPage = ServerPage.create({ h, svg, $, ago, badge, stat, api, notify: signal });
  const incidents = Incidents.create({ h, $, badge, plural, api, notify: signal });
  const database = Database.create({ h, svg, $, api });
  const infrastructure = Infrastructure.create({ h, svg, $, badge, api, notify: signal, github: () => ({ savedAt: state.savedAt, error: state.error }) });
  const pages = { server: serverPage, incidents, database, infrastructure };

  // ---------- screens ----------
  const wide = window.matchMedia('(min-width: 900px)');
  function showOnly(id) {
    for (const s of ['token-view', 'settings', ...TABS]) $(s).hidden = s !== id;
    $('home').hidden = !(id === 'home' || (wide.matches && TABS.includes(id)));
    $('back').hidden = wide.matches || !TABS.includes(id);
    $('refresh').hidden = $('settings-btn').hidden = $('idea-fab').hidden = id === 'token-view';
    if (id === 'token-view') $('idea-panel').hidden = true;
    for (const [name, p] of Object.entries(pages)) if (name !== id) p.hide();
  }

  // BL-067: the dashboard starts on the cards (Waiting for you first); an address with a section opens it (BL-039).
  // A wide screen has the cards as a menu at the left, so it opens Waiting for you next to them.
  let lastTab = null;
  let homeScroll = 0;
  function currentTab() {
    const fromHash = location.hash.slice(1);
    if (TABS.includes(fromHash)) return fromHash;
    if (fromHash === 'home' || !lastTab) return wide.matches ? 'waiting' : 'home';
    return lastTab;
  }

  function showTab(tab) {
    const wasHome = !$('home').hidden && !wide.matches;
    if (wasHome && tab !== 'home') homeScroll = window.scrollY;
    showOnly(tab);
    if (tab === 'home') { lastTab = null; requestAnimationFrame(() => window.scrollTo(0, homeScroll)); return; }
    if (wasHome) window.scrollTo(0, 0);
    lastTab = tab;
    if (pages[tab]) pages[tab].show();
    if (tab === 'throughput' && state.raw) renderThroughput(data()); // the chart takes the width it now has
    for (const a of $('home').querySelectorAll('a')) a.setAttribute('aria-current', a.dataset.tab === tab ? 'page' : 'false');
  }

  function showTokenView(message) {
    showOnly('token-view');
    $('token-error').textContent = message || '';
    renderStatus();
  }

  function renderStatus() {
    const el = $('status');
    if (!state.token) { el.textContent = 'Not connected'; return; }
    // BL-087: a thin moving line at the top while the dashboard refreshes
    const line = $('progress-line');
    if (state.loading) { clearTimeout(line._off); line.hidden = false; requestAnimationFrame(() => line.classList.add('on')); }
    else if (!line.hidden) { line.classList.remove('on'); clearTimeout(line._off); line._off = setTimeout(() => { if (!state.loading) line.hidden = true; }, 300); }
    if (state.loading && !state.raw) { el.textContent = 'Loading...'; return; }
    const parts = [];
    if (state.savedAt) parts.push('Updated ' + ago(state.savedAt));
    if (state.offline) parts.push('offline, showing saved data');
    else if (state.error) parts.push(state.error);
    if (state.loading) parts.push('refreshing...');
    el.textContent = parts.join(' · ') || 'Loading...';
    el.classList.toggle('warn', !!(state.offline || state.error));
  }

  function data() {
    const raw = state.raw;
    const view = Model.combine(raw.master, raw.branches, Date.now());
    view.noBacklog = !raw.master.backlog && !raw.branches.some((b) => b.aheadBy > 0 && b.backlog);
    return view;
  }

  function render() {
    renderStatus();
    if (!state.raw) return;
    const view = data();
    renderConveyor(view);
    renderAgents(view);
    renderStuck(view);
    const typing = document.activeElement && document.activeElement.closest && document.activeElement.closest('#waiting textarea');
    if (!typing) renderWaiting(view);
    const ideas = document.getElementById('ideas'); // BL-071: the idea box floats over every page
    if (ideas && !(document.activeElement && document.activeElement.closest && document.activeElement.closest('#idea-panel textarea'))) ideas.replaceWith(ideasBox());
    renderThroughput(view);
    refreshDetails(view);
  }

  // BL-052: an open item window follows the new data, unless the owner is typing in it (a draft is kept anyway)
  let detailsId = null;
  function refreshDetails(view) {
    const dlg = $('details');
    if (!dlg.open || !detailsId) return;
    const el = document.activeElement;
    if (el && el.closest && el.closest('#details textarea')) return;
    const it = view.items.find((x) => x.id === detailsId);
    if (it) openDetails(it, view, true);
  }

  function emptyNote(text) { return h('p', { class: 'empty' }, text); }

  function badge(cls, label, title) { return h('span', { class: 'badge ' + cls, title }, label); }

  function intakeIdeas() {
    const m = (state.raw && state.raw.master) || {};
    const list = Model.intakeIdeas({ mine: state.outbox.filter((x) => x.type === 'idea'), inbox: m.inbox || [], texts: ideaTexts, open: (m.backlog || {}).ideas || [] });
    for (const x of list) if (x.file && !x.text && ideaTexts.get(x.file) === undefined && state.token) readOther(x.file);
    return list;
  }
  // An idea in Intake: the start of its text, when, and that it waits for /refine; a tap opens it in the + window (Edit, Delete)
  function ideaIntakeCard(x) {
    const text = x.text || (x.file ? 'Loading\u2026' : '');
    return h('button', { class: 'card idea-intake', type: 'button', 'data-idea': x.key, onclick: () => showIdea(x) },
      h('span', { class: 'card-id' }, 'Idea'),
      h('span', { class: 'card-title' }, text.length > 90 ? text.slice(0, 88).trimEnd() + '\u2026' : text),
      h('span', { class: 'card-meta' }, shortTime(x.at)),
      h('span', { class: 'badges' }, badge('pending', 'waits for /refine')));
  }
  function showIdea(x) {
    openIdea();
    requestAnimationFrame(() => {
      const el = [...$('idea-panel').querySelectorAll('.idea-card')].find((c) => (x.file ? c.dataset.file === x.file : c.textContent.includes(x.text)));
      if (el) { el.scrollIntoView({ block: 'nearest' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1500); }
    });
  }

  function card(it, view) {
    const meta = [];
    if (it.daysOnStage !== null) meta.push(days(it.daysOnStage) + ' on stage');
    meta.push(plural(it.commits, 'commit'));
    return h('button', { class: 'card' + (it.stuck ? ' is-stuck' : ''), type: 'button', 'data-id': it.id, onclick: () => openDetails(it, view) },
      h('span', { class: 'card-id' }, it.id),
      h('span', { class: 'card-title' }, it.title),
      h('span', { class: 'card-meta' }, meta.join(' · ')),
      h('span', { class: 'badges' },
        it.stuck ? badge('critical', '⚠ ' + (it.blocked ? 'Blocked' : 'Stuck'), it.stuck) : null,
        ...openBadges(it.open_questions || []),
        ...waitsBadge(it, view),
        it.via ? badge('branch', '⎇ ' + it.via.replace(/^claude\//, ''), 'Status from the branch ' + it.via) : null,
        it.priority ? badge('plain', 'P' + it.priority, 'Priority ' + it.priority) : null));
  }

  // "⛓ waits for BL-014" while a dependency is not built (BL-043, BL-050: the rule /work uses); several: a count, the names
  // in the tooltip. A dependency that is built but not done yet: a grey "after BL-014", the item itself can be built.
  function waitsBadge(it, view) {
    const w = Model.waitsFor(it, view.items), a = Model.after(it, view.items);
    const text = (list) => (list.length === 1 ? list[0] : `${list.length} items`);
    return [
      w.length ? badge('plain', `⛓ waits for ${text(w)}`, 'Waits for ' + w.join(', ')) : null,
      a.length ? badge('pending', `after ${text(a)}`, `Can be built; ${a.join(', ')} ${a.length === 1 ? 'is' : 'are'} built and waits for your check`) : null
    ];
  }

  function renderConveyor(view) {
    const stages = Model.byStage(view.items);
    const root = $('conveyor');
    root.replaceChildren();
    if (view.noBacklog) {
      root.append(emptyNote(`No backlog data yet: ${GitHub.REPO} has no docs/backlog/backlog.json on ${GitHub.BASE} or on an agent branch.`));
      return;
    }
    const board = h('div', { class: 'board' });
    const ideas = intakeIdeas(); // BL-086: the ideas waiting for /refine are in Intake too
    for (const s of Model.STAGES) {
      const extra = s === 'intake' ? ideas.map(ideaIntakeCard) : [];
      board.append(h('div', { class: 'column', 'data-stage': s },
        h('h2', { class: 'column-head' }, Model.STAGE_NAMES[s], h('span', { class: 'count' }, String(stages[s].length + extra.length))),
        ...extra,
        s === 'queue' ? runBox('work', view) : s === 'ready-for-release' ? runBox('release', view) : null, // BL-085
        stages[s].length ? stages[s].map((it) => card(it, view)) : extra.length ? null : h('p', { class: 'empty small' }, 'Empty')));
    }
    root.append(board);
    const out = [...Model.OUT, 'unknown'].filter((s) => stages[s].length);
    if (out.length) {
      root.append(h('details', { class: 'out' },
        h('summary', null, 'Out of the conveyor: ' + out.map((s) => `${Model.STAGE_NAMES[s]} ${stages[s].length}`).join(', ')),
        h('div', { class: 'list' }, out.flatMap((s) => stages[s].map((it) => card(it, view))))));
    }
  }

  function renderAgents(view) {
    const root = $('agents');
    root.replaceChildren();
    if (view.release) {
      const last = view.release.last ? Date.parse(view.release.last.date) : null;
      root.append(h('article', { class: 'row release' },
        h('h2', { class: 'row-title' }, GitHub.RELEASE + ': waiting for /release'),
        h('p', { class: 'muted' }, `${plural(view.release.aheadBy, 'commit')} not in ${GitHub.BASE}` + (last ? ` · last ${ago(last)}` : '')),
        h('div', { class: 'chips' }, view.release.items.map((id) => h('span', { class: 'chip' }, id)))));
    }
    if (!view.agents.length) { root.append(emptyNote('No agent is working right now: no claude/* branch has commits of its own.')); return; }
    for (const a of view.agents) {
      const last = a.last ? Date.parse(a.last.date) : null;
      root.append(h('article', { class: 'row' },
        h('h2', { class: 'row-title' }, a.name),
        h('p', { class: 'muted' }, `${plural(a.aheadBy, 'commit')} not in ${a.baseName}` + (last ? ` · last ${ago(last)}` : '')),
        a.last ? h('p', { class: 'commit' }, a.last.message.split('\n')[0]) : null,
        h('div', { class: 'chips' }, a.items.length ? a.items.map((id) => {
          const it = view.items.find((x) => x.id === id);
          return h('button', { class: 'chip', type: 'button', onclick: it ? () => openDetails(it, view) : null },
            id + (it ? ' · ' + Model.STAGE_NAMES[it.stage] : ''));
        }) : h('span', { class: 'muted' }, 'No item named in its commits'))));
    }
  }

  function renderStuck(view) {
    const root = $('stuck');
    const stuck = view.items.filter((it) => it.stuck);
    $('count-stuck').textContent = stuck.length ? String(stuck.length) : '';
    signal({ stuck: stuck.length, blocked: stuck.filter((it) => it.blocked).length });
    root.replaceChildren(h('p', { class: 'muted intro' }, `Blocked items, and items in Build without a commit for ${Model.STUCK_DAYS} days.`));
    if (!stuck.length) { root.append(emptyNote('Nothing is stuck.')); return; }
    for (const it of stuck) {
      root.append(h('article', { class: 'row is-stuck' },
        h('h2', { class: 'row-title' }, `${it.id} ${it.title}`),
        h('p', null, badge('critical', '⚠ ' + (it.blocked ? 'Blocked' : 'Stuck')), ' ', it.stuck),
        h('p', { class: 'muted' }, `${Model.STAGE_NAMES[it.stage]} · ${plural(it.commits, 'commit')}` + (it.branch ? ` · ${it.branch}` : '')),
        h('button', { class: 'link', type: 'button', onclick: () => openDetails(it, view) }, 'Details')));
    }
  }

  function renderWaiting(view) {
    const root = $('waiting');
    const all = Model.waiting(view.questions, Date.now());
    const failed = ((state.raw.master.backlog || {}).inbox_failed) || [];
    countWaiting(view);
    // BL-071: what still needs the owner comes first; what he sent is apart, folded, at the bottom
    const { sent } = splitOpen(all.map((q) => q.id));
    const open = all.filter((q) => !sent.includes(q.id));
    root.replaceChildren(numbers(open.length + failed.length), refineBox(),
      h('p', { class: 'muted intro' }, 'Open points in docs/backlog/QUESTIONS.md, by type and by item. Answer here: each answer is saved in the repository at once, and the next /refine applies it to the backlog.'));
    if (failed.length) {
      root.append(h('div', { class: 'failed' }, h('h3', null, 'Could not be applied'),
        h('p', { class: 'muted' }, 'The next agent tells you more and removes these.'),
        h('ul', null, failed.map((f) => h('li', null, h('strong', null, f.question || '?'), ' ', f.text ? `"${f.text}": ` : '', f.error || '')))));
    }
    // BL-088: points not shown on this device's screen yet are marked "New"; the marks stay for this visit
    const seen = seenSet(all.map((q) => q.id));
    for (const q of open) if (!seen.has(q.id)) freshPoints.add(q.id);
    const isNew = (q) => freshPoints.has(q.id) && !sent.includes(q.id);
    const newPill = (list) => { const n = list.filter(isNew).length; return n ? h('span', { class: 'new-pill' }, `${n} new`) : null; };
    const row = (q) => {
      questions.set(q.id, q);
      return h('li', { 'data-q-row': q.id, class: isNew(q) ? 'is-new' : null },
        h('div', { class: 'q-head' },
          h('a', { href: repoUrl('docs/backlog/QUESTIONS.md') + '#' + q.id.toLowerCase(), target: '_blank', rel: 'noopener' }, q.id),
          isNew(q) ? h('span', { class: 'new-pill' }, 'New') : null,
          badge('plain', KIND[q.kind] || q.kind), itemLink(q.item, view),
          h('span', { class: 'muted age' }, q.ageDays === null ? '' : q.ageDays === 0 ? 'asked today' : `asked ${days(q.ageDays)} ago`)),
        h('p', null, checkText(q.title)),
        controls(q));
    };
    // BL-078: the open points in groups by type, each with its count; BL-080: each folds and unfolds, a row of chips jumps to one
    if (open.length) {
      const order = sortOrder();
      const groups = Model.groupWaiting(open, order, view.items);
      // BL-083: sorting is a small icon button at the end of the chips; a tap opens a menu of the three orders
      const ORDERS = [['newest-item', 'Newest item first'], ['oldest-item', 'Oldest item first'], ['oldest-question', 'Oldest question first']];
      const menu = h('div', { id: 'sort-menu', class: 'sort-menu', role: 'menu', hidden: '' }, ORDERS.map(([v, t]) =>
        h('button', { type: 'button', role: 'menuitemradio', 'aria-checked': String(v === order), 'data-order': v, onclick: () => {
          localStorage.setItem(SORT_KEY, v); closeSort(); renderWaiting(view); const b2 = $('sort-btn'); if (b2) b2.focus();
        } }, h('span', { class: 'tick', 'aria-hidden': 'true' }, v === order ? '\u2713' : ''), t)));
      const icon = svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': 'true' });
      for (const d of ['M4 7h16', 'M7 12h10', 'M10 17h4']) icon.append(svg('path', { d }));
      const btn = h('button', { type: 'button', id: 'sort-btn', class: 'sort-btn', 'aria-label': 'Sort: ' + ORDERS.find(([v]) => v === order)[1], title: 'Sort',
        'aria-haspopup': 'menu', 'aria-expanded': 'false', onclick: (e) => { e.stopPropagation(); if (menu.hidden) openSort(); else closeSort(); } }, icon);
      root.append(h('nav', { id: 'group-chips', class: 'group-chips', 'aria-label': 'Groups' }, groups.map((g) =>
        h('button', { type: 'button', class: 'chip', 'data-group': g.kind, onclick: () => { setFolded(g.kind, false); const el = root.querySelector(`.point-group[data-group="${g.kind}"]`); if (el) el.scrollIntoView({ block: 'start' }); } },
          `${g.title} ${g.points.length}`)), h('span', { class: 'sort-wrap' }, btn, menu)));
      // BL-082: groups and the items inside them fold like "Sent, waiting for /refine": the same <details> block, kept on this device
      const fold = (key, el) => { el.addEventListener('toggle', () => { if (el.open === isFolded(key)) storeFolded(key, !el.open); }); return el; };
      root.append(h('div', { id: 'open-points' }, groups.map((g) => fold(g.kind, h('details', { class: 'point-group sent-box', 'data-group': g.kind, open: isFolded(g.kind, g.points.length) ? null : '' },
        h('summary', { class: 'group' }, g.title, ' ', h('span', { class: 'group-count' }, String(g.points.length)), newPill(g.points)),
        g.blocks
          ? g.blocks.map((b) => fold('item:' + b.item, h('details', { class: 'item-block sent-box nested', 'data-item': b.item, open: isFolded('item:' + b.item, 0) ? null : '' },
            h('summary', { class: 'item-head' }, itemHead(b.item, view), ' ', h('span', { class: 'group-count' }, String(b.points.length)), newPill(b.points), openIcon(b.item, view)),
            h('ol', { class: 'questions' }, b.points.map(row)))))
          : h('ol', { class: 'questions' }, g.points.map(row))), g.points.length))));
    }
    else root.append(emptyNote(sent.length ? 'Nothing else is waiting for you.' : 'Nothing is waiting for you.'));
    watchSeen(root);
    if (sent.length) {
      root.append(h('details', { class: 'sent-box', id: 'sent-points' },
        h('summary', null, `Sent, waiting for /refine (${sent.length})`),
        h('ol', { class: 'questions' }, all.filter((q) => sent.includes(q.id)).map(row))));
    }
  }

  // BL-088: the ids already shown here; the very first time every point counts as seen, so nothing is marked
  const freshPoints = new Set();
  function seenSet(ids) {
    let list = null;
    try { list = JSON.parse(localStorage.getItem(SEEN_KEY)); } catch (e) { list = null; }
    if (!Array.isArray(list)) { list = ids; localStorage.setItem(SEEN_KEY, JSON.stringify(list)); }
    return new Set(list);
  }
  function markSeen(id) {
    const set = seenSet([]);
    if (set.has(id)) return;
    set.add(id); localStorage.setItem(SEEN_KEY, JSON.stringify([...set].slice(-2000)));
  }
  // A point counts as seen once its row was on the screen, inside an open group and item block
  let seenWatch = null;
  function watchSeen(root) {
    if (seenWatch) seenWatch.disconnect();
    if (!('IntersectionObserver' in window)) return;
    seenWatch = new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting && currentTab() === 'waiting') { markSeen(e.target.dataset.qRow); seenWatch.unobserve(e.target); }
    });
    for (const li of root.querySelectorAll('#open-points li.is-new')) seenWatch.observe(li);
  }

  // BL-080: folded groups, kept on this device; the first time Decisions are open and a group over 10 points is folded
  function openSort() {
    const m = $('sort-menu'), b = $('sort-btn'); if (!m) return;
    m.hidden = false; b.setAttribute('aria-expanded', 'true');
    (m.querySelector('[aria-checked="true"]') || m.querySelector('button')).focus();
  }
  function closeSort() {
    const m = $('sort-menu'), b = $('sort-btn'); if (!m || m.hidden) return;
    m.hidden = true; b.setAttribute('aria-expanded', 'false');
  }
  document.addEventListener('click', (e) => { if (!e.target.closest || !e.target.closest('#sort-menu')) closeSort(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && $('sort-menu') && !$('sort-menu').hidden) { e.stopPropagation(); closeSort(); $('sort-btn').focus(); } });
  function sortOrder() { const v = localStorage.getItem(SORT_KEY); return Model.SORTS.includes(v) ? v : 'newest-item'; }
  function foldState() { try { return JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch (e) { return {}; } }
  function isFolded(kind) { // BL-084: with no choice made on this device, every group and item block starts folded
    const st = foldState();
    return kind in st ? !!st[kind] : true;
  }
  function storeFolded(key, shut) { const st = foldState(); st[key] = shut; localStorage.setItem(FOLD_KEY, JSON.stringify(st)); }
  function setFolded(kind, shut) {
    storeFolded(kind, shut);
    const sec = document.querySelector(`#open-points .point-group[data-group="${kind}"]`);
    if (sec) sec.open = !shut;
  }

  // BL-071: the owner's numbers: handled today, in 7 days and in total, and how many wait
  function numbers(waitingNow) {
    const local = (ms) => { const d = new Date(ms); return new Date(ms - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10); };
    const b = state.raw.master.backlog || {};
    const sentNow = state.outbox.map((a) => ({ type: a.type, verdict: a.verdict, day: local(a.sentAt || Date.parse(a.body.at) || Date.now()) }));
    const n = Model.handled(b.questions || [], b.idea_dates || [], sentNow, local(Date.now()));
    const note = (x) => [plural(x.answers, 'answer'), `${x.passed} passed`, `${x.failed} failed`, plural(x.ideas, 'idea')].join(' · ');
    return h('div', { id: 'owner-numbers' },
      h('div', { class: 'stats owner-numbers' },
        stat('Today', String(n.today.all), note(n.today)),
        stat('7 days', String(n.week.all), note(n.week)),
        stat('In total', String(n.total.all), note(n.total)),
        stat('Waiting', String(waitingNow), waitingNow ? 'for you now' : 'nothing for you')),
      h('p', { class: 'muted owner-breakdown' }, `Today: ${note(n.today)}`));
  }

  // BL-072, BL-085: /refine, /work and /release on GitHub Actions: one press starts one run, one run at a time of the three;
  // the bar follows the run's steps; the report at the end. Refine sits on Waiting for you, Work and Release on the Conveyor.
  const RUN_KINDS = ['refine', 'work', 'release'];
  const runs = Object.fromEntries(RUN_KINDS.map((k) => [k, { info: null, starting: 0, error: null, timer: null, before: null, open: false }]));
  let runsAsked = false;
  const RUNNING = ['queued', 'in_progress', 'waiting', 'requested', 'pending'];
  function running(kind) {
    const x = runs[kind], r = x.info && x.info.run;
    return !!x.starting || !!(r && RUNNING.includes(r.status));
  }
  const anyRunning = () => RUN_KINDS.some(running);
  const refineRunning = () => running('refine');
  const NAMES = { refine: '/refine', work: '/work', release: '/release' };
  function runButton(kind, view) {
    const stages = view ? Model.byStage(view.items) : null;
    if (kind === 'refine') {
      const inbox = ((state.raw && state.raw.master && state.raw.master.inbox) || []).length;
      return { label: `Refine (${inbox} waiting)`, empty: null };
    }
    if (kind === 'work') { const n = stages.queue.length; return { label: 'Work', empty: n ? null : 'Nothing in Queue to build' }; }
    const n = stages['ready-for-release'].length;
    return { label: 'Release', empty: n ? null : 'Nothing is Ready for release' };
  }
  // The report is Markdown from the repository: shown as elements with text only, never as HTML
  function inline(text) {
    return String(text).split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https:\/\/[^\s)]+\))/).filter(Boolean).map((t) => {
      const link = /^\[([^\]]+)\]\((https:\/\/[^\s)]+)\)$/.exec(t);
      if (link) return h('a', { href: link[2], target: '_blank', rel: 'noopener' }, link[1]);
      if (/^\*\*[^*]+\*\*$/.test(t)) return h('strong', null, ...inline(t.slice(2, -2)));
      if (/^`[^`]+`$/.test(t)) return h('code', null, t.slice(1, -1));
      return t;
    });
  }
  function reportBlocks(text) {
    const out = []; let list = null, para = null;
    for (const line of String(text).split(/\r?\n/)) {
      const item = /^\s*(?:[-*]|\d+\.)\s+(.*)$/.exec(line), head = /^#{1,6}\s+(.*)$/.exec(line) || /^\*\*([^*]+)\*\*:?\s*$/.exec(line);
      if (!line.trim()) { list = para = null; continue; }
      if (item) { if (!list) { list = h('ul'); out.push(list); } list.append(h('li', null, ...inline(item[1]))); para = null; continue; }
      list = null;
      if (head) { out.push(h('p', { class: 'report-head' }, ...inline(head[1]))); para = null; continue; }
      if (para) para.append('\n', ...inline(line)); else { para = h('p', null, ...inline(line)); out.push(para); }
    }
    return out;
  }
  // A run that ended: one line with how it went, the report's first paragraph, the rest folded
  function runResult(box, kind, x, link, end, took) {
    const r = x.info.run, ok = r.conclusion === 'success';
    box.append(h('p', { class: 'muted run-end', id: `${kind}-status` },
      h('span', { class: ok ? 'run-ok' : 'run-bad' }, ok ? '\u2713 Finished' : `Ended: ${r.conclusion || 'unknown'}`),
      Number.isFinite(end) ? ` ${ago(end)}` : null, took === null ? null : ` \u00b7 took ${took < 1 ? 'under a minute' : plural(took, 'minute')}`, ' \u00b7 ', link));
    if (!x.info.report) { box.append(h('p', { class: 'muted small', id: `${kind}-no-report` }, 'The report is not here; "Open the run" has it.')); return; }
    const blocks = reportBlocks(x.info.report), report = h('div', { class: 'run-report', id: `${kind}-report` });
    if (kind === 'refine' && blocks.length && blocks[0].tagName === 'P') report.append(blocks.shift());
    if (blocks.length) {
      report.append(h('details', { open: x.open ? '' : null, ontoggle: (e) => { x.open = e.target.open; } },
        h('summary', null, kind === 'refine' ? 'Details' : 'Report'), h('div', { class: 'report-body' }, ...blocks)));
    }
    box.append(report);
  }
  function runBox(kind, view) {
    const x = runs[kind];
    const box = h('section', { id: `${kind}-box`, class: 'refine-box run-box' + (kind === 'refine' ? '' : ' compact'), 'data-run': kind });
    box._view = view;
    if (!runsAsked && state.token) { runsAsked = true; setTimeout(() => RUN_KINDS.forEach(loadRun), 0); } // the first look
    const mine = running(kind), other = !mine && anyRunning(), b = runButton(kind, view);
    const off = mine || other || !!b.empty;
    box.append(h('button', { type: 'button', class: kind === 'refine' ? 'primary' : 'primary small', id: `${kind}-btn`, disabled: off ? '' : null,
      title: b.empty || (other ? 'Another run is going; one at a time' : null), onclick: () => startRun(kind) },
      mine ? (kind === 'refine' ? 'Refine is running\u2026' : 'Running\u2026') : b.label));
    if (!mine && (b.empty || other)) box.append(h('p', { class: 'muted small run-hint', id: `${kind}-hint` }, b.empty || 'Another run is going; one at a time.'));
    const r = x.info && x.info.run;
    if (x.starting) {
      box.append(h('p', { class: 'muted', id: `${kind}-status` }, 'Starting\u2026'));
    } else if (r) {
      const link = h('a', { href: r.url, target: '_blank', rel: 'noopener', id: `${kind}-link` }, 'Open the run');
      const since = Date.parse(r.started || r.created), end = Date.parse(r.ended);
      const minutes = (ms) => Number.isFinite(ms) ? Math.max(0, Math.round(ms / 60000)) : 0;
      if (r.status === 'completed') runResult(box, kind, x, link, end, Number.isFinite(end) ? minutes(end - since) : null);
      else {
        const steps = x.info.steps || [];
        const done = steps.filter((s) => s.status === 'completed').length;
        const pct = steps.length ? Math.round(done / steps.length * 100) : 0;
        const current = steps.find((s) => s.status === 'in_progress');
        const what = r.status === 'queued' ? 'Queued on GitHub' : current ? `Running: ${current.name}` : 'Running';
        const fill = h('span'); fill.style.width = pct + '%'; // a property, not a style attribute: the CSP allows it
        box.append(h('div', { class: 'refine-bar', id: `${kind}-bar`, role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct) }, fill));
        box.append(h('p', { class: 'muted', id: `${kind}-status` }, `${what} \u00b7 ${plural(minutes(Date.now() - since), 'minute')}`, ' \u00b7 ', link));
      }
    }
    if (x.error) box.append(h('p', { class: 'form-error', id: `${kind}-error` }, x.error));
    return box;
  }
  const refineBox = () => runBox('refine', null);
  function showRuns() { // every box on the page: one run going changes the others too
    for (const k of RUN_KINDS) { const b = document.getElementById(`${k}-box`); if (b) b.replaceWith(runBox(k, b._view)); }
  }
  async function loadRun(kind) {
    if (!state.token) return;
    const x = runs[kind], was = running(kind) && !x.starting;
    try {
      const info = await GitHub.runState(state.token, kind);
      // Starting: wait for a run newer than the one before the press (at most a minute)
      if (x.starting && (!info.run || (x.before && info.run.id === x.before))) {
        if (Date.now() - x.starting > 60000) { x.starting = 0; x.error = 'GitHub did not start the run. Press again in a minute.'; }
      } else { x.starting = 0; x.info = info; x.error = null; }
    } catch (e) {
      if (!e.offline) x.error = e.message;
    }
    showRuns();
    clearTimeout(x.timer);
    if (running(kind)) x.timer = setTimeout(() => loadRun(kind), 5000);
    else if (was && kind !== 'refine') refresh(); // /work or /release ended: the conveyor changed
  }
  const loadRefine = () => loadRun('refine');
  async function startRun(kind) {
    const x = runs[kind];
    if (anyRunning() || !state.token) return; // a second press while one runs does nothing
    x.before = x.info && x.info.run ? x.info.run.id : null;
    x.starting = Date.now(); x.error = null; showRuns();
    try {
      await GitHub.startRun(state.token, kind);
    } catch (e) {
      x.starting = 0; x.error = e.offline ? 'No connection to GitHub. Press again when online.' : e.message; showRuns();
      return;
    }
    loadRun(kind);
  }

  // BL-071: "+ Add idea" floats on every page; a tap grows it into a text box
  function renderIdeaPanel() {
    const panel = $('idea-panel');
    panel.replaceChildren(h('div', { class: 'idea-head' }, h('h3', null, 'New idea'),
      h('button', { type: 'button', class: 'icon-btn', id: 'idea-close', 'aria-label': 'Close', onclick: closeIdea }, '\u00d7')), ideasBox());
  }
  function openIdea() {
    if (!drafts.get(IDEA.id)) drafts.set(IDEA.id, { mode: 'idea', text: '' });
    renderIdeaPanel();
    $('idea-panel').hidden = false; $('idea-fab').setAttribute('aria-expanded', 'true');
    requestAnimationFrame(() => { $('idea-panel').classList.add('shown'); const t = $('idea-panel').querySelector('textarea'); if (t) t.focus(); });
  }
  function closeIdea() {
    const panel = $('idea-panel');
    panel.classList.remove('shown'); $('idea-fab').setAttribute('aria-expanded', 'false');
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    setTimeout(() => { if (!panel.classList.contains('shown')) panel.hidden = true; }, reduce ? 0 : 180);
    $('idea-fab').focus();
  }

  // BL-074: the text of a check, and the automated test that covers it (or why only a person can check it) apart
  function checkText(raw) {
    const c = Model.checkTest(raw);
    if (!c.test && !c.byHand) return c.text;
    return h('span', null, c.text, ' ', h('span', { class: 'check-test' }, c.test ? `Test: ${c.test}` : `By hand only: ${c.byHand}`));
  }

  // The item of a question: its number and title open its details (BL-039); text only, never HTML
  // BL-084: an item block's header folds and unfolds; its card opens only from the small icon at its right
  function itemHead(id, view) {
    const it = view.items.find((x) => x.id === id);
    return h('span', { class: 'item-name' }, it ? `${it.id} ${it.title}` : id === 'GENERAL' ? 'General' : id);
  }
  function openIcon(id, view) {
    const it = view.items.find((x) => x.id === id);
    if (!it) return null;
    const icon = svg('svg', { viewBox: '0 0 24 24', class: 'icon', 'aria-hidden': 'true' });
    for (const d of ['M14 4h6v6', 'M20 4l-9 9', 'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5']) icon.append(svg('path', { d }));
    return h('button', { type: 'button', class: 'open-item', 'aria-label': `Open ${it.id}`, title: `Open ${it.id}`,
      onclick: (e) => { e.preventDefault(); e.stopPropagation(); openDetails(it, view); } }, icon);
  }
  function itemLink(id, view) {
    const it = view.items.find((x) => x.id === id);
    if (!it) return h('span', { class: 'muted' }, id === 'GENERAL' ? 'General' : id);
    return h('button', { class: 'link item-link', type: 'button', 'data-item': it.id, onclick: () => openDetails(it, view) }, `${it.id} ${it.title}`);
  }

  function stat(label, value, note) {
    return h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, label), h('span', { class: 'stat-value' }, value), note ? h('span', { class: 'stat-note' }, note) : null);
  }

  function renderThroughput(view) {
    const root = $('throughput');
    const rows = Model.throughput(view.items, Date.now(), 8);
    const t = Model.times(view.items);
    const medianText = (x) => (x.median === null ? '-' : days(Math.round(x.median * 10) / 10));
    root.replaceChildren(
      h('div', { class: 'stats' },
        stat('Done', String(view.items.filter((it) => it.status === 'done').length), 'items in total'),
        stat('Lead time', medianText(t.lead), `median, created to Done, n=${t.lead.n}`),
        stat('Build', medianText(t.build), `median, In progress to Ready for release, n=${t.build.n}`),
        stat('Owner check', medianText(t.check), `median, Owner check to Done, n=${t.check.n}`)),
      chart(rows));
  }

  // Grouped bars: items per week that reached Owner check and Done. Table view for exact numbers.
  function chart(rows) {
    const series = [['testing', 'Reached Owner check'], ['done', 'Reached Done']];
    const wrap = h('figure', { class: 'chart' });
    const max = Math.max(1, ...rows.flatMap((r) => [r.testing, r.done]));
    const W = Math.round(Math.min(640, Math.max(300, ($('throughput').clientWidth || 640) - 28))), H = 220, L = 32, B = 28, T = 12, plotH = H - B - T, plotW = W - L - 8;
    const group = plotW / rows.length, bar = Math.min(18, Math.max(4, group / 3 - 2)), y = (v) => T + plotH - (v / max) * plotH;
    const step = max <= 5 ? 1 : Math.ceil(max / 4);
    const box = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': 'Items per week that reached Owner check and Done, last 8 weeks' });
    for (let v = 0; v <= max; v += step) {
      box.append(svg('line', { x1: L, x2: W - 8, y1: y(v), y2: y(v), class: v ? 'grid' : 'axis' }));
      const label = svg('text', { x: L - 6, y: y(v) + 4, class: 'tick', 'text-anchor': 'end' }); label.textContent = v; box.append(label);
    }
    const week = (iso) => new Date(iso + 'T00:00:00Z').toLocaleDateString('en', { month: 'short', day: 'numeric', timeZone: 'UTC' });
    rows.forEach((r, i) => {
      const x0 = L + i * group + group / 2 - bar - 1;
      series.forEach(([key], s) => {
        if (!r[key]) return;
        const x = x0 + s * (bar + 2), top = y(r[key]), bottom = y(0), rad = Math.min(4, bottom - top);
        box.append(svg('path', { class: 'bar s' + (s + 1), d: `M${x},${bottom}V${top + rad}Q${x},${top} ${x + rad},${top}H${x + bar - rad}Q${x + bar},${top} ${x + bar},${top + rad}V${bottom}Z` }));
      });
      if (group >= 56 || (rows.length - 1 - i) % 2 === 0) {
        const label = svg('text', { x: L + i * group + group / 2, y: H - 8, class: 'tick', 'text-anchor': 'middle' }); label.textContent = week(r.week); box.append(label);
      }
      const hit = svg('rect', { x: L + i * group, y: T, width: group, height: plotH, class: 'hit', tabindex: 0, 'aria-label': `Week of ${week(r.week)}: ${r.testing} reached Owner check, ${r.done} reached Done` });
      const show = (ev) => tooltip(ev, hit, `Week of ${week(r.week)}`, series.map(([k, name], s) => [name, r[k], s + 1]));
      hit.addEventListener('pointermove', show); hit.addEventListener('focus', show);
      hit.addEventListener('pointerleave', hideTooltip); hit.addEventListener('blur', hideTooltip);
      box.append(hit);
    });
    const legend = h('div', { class: 'legend' }, series.map(([, name], s) => h('span', null, h('i', { class: 'swatch s' + (s + 1) }), name)));
    const table = h('table', { class: 'table', hidden: true },
      h('thead', null, h('tr', null, h('th', null, 'Week of'), series.map(([, n]) => h('th', null, n)))),
      h('tbody', null, rows.map((r) => h('tr', null, h('td', null, week(r.week)), h('td', null, String(r.testing)), h('td', null, String(r.done))))));
    const toggle = h('button', { class: 'link', type: 'button', onclick: () => {
      table.hidden = !table.hidden; box.style.display = table.hidden ? '' : 'none';
      toggle.textContent = table.hidden ? 'Show as table' : 'Show as chart';
    } }, 'Show as table');
    wrap.append(h('figcaption', null, 'Items per week, last 8 weeks', toggle), legend, box, table);
    return wrap;
  }

  function tooltip(ev, target, title, lines) {
    const tip = $('tooltip');
    tip.replaceChildren(h('strong', null, title), ...lines.map(([name, v, s]) => h('div', null, h('i', { class: 'swatch s' + s }), `${name}: ${v}`)));
    tip.hidden = false;
    const r = target.getBoundingClientRect();
    const x = ev && ev.clientX ? ev.clientX : r.left + r.width / 2;
    tip.style.left = Math.min(window.innerWidth - tip.offsetWidth - 8, Math.max(8, x - tip.offsetWidth / 2)) + 'px';
    tip.style.top = Math.max(8, r.top - tip.offsetHeight - 8) + 'px';
  }
  function hideTooltip() { $('tooltip').hidden = true; }

  function openDetails(it, view, keepScroll) {
    detailsId = it.id;
    const q = new Map(view.questions.map((x) => [x.id, x]));
    $('details-title').textContent = `${it.id} ${it.title}`;
    $('details-content').replaceChildren(...[
      h('p', null, badge('plain', Model.STAGE_NAMES[it.stage]), ' ', `status ${it.status}`, it.via ? ` on ${it.via}` : '', it.daysOnStage !== null ? ` · ${days(it.daysOnStage)} on stage` : ''),
      it.stuck ? h('p', null, badge('critical', '⚠ ' + (it.blocked ? 'Blocked' : 'Stuck')), ' ', it.stuck) : null,
      h('p', { class: 'muted' }, `${plural(it.commits, 'commit')}` + (it.lastCommit ? `, last ${ago(Date.parse(it.lastCommit))}` : '') + (it.branch ? ` · branch ${it.branch}` : '')),
      (it.depends_on || []).length ? h('div', null, h('h3', null, 'Depends on'),
        h('ul', { class: 'detail-deps' }, it.depends_on.map((d) => {
          const x = view.items.find((y) => y.id === d);
          return h('li', null, x
            ? h('button', { class: 'link item-link', type: 'button', 'data-item': d, onclick: () => openDetails(x, view) }, `${d} ${x.title} · ${Model.STAGE_NAMES[x.stage]}`)
            : `${d} (not in the backlog)`);
        }))) : null,
      (it.open_questions || []).length ? h('div', null, h('h3', null, 'Waiting for you'), h('p', { class: 'badges' }, ...openBadges(it.open_questions)),
        h('ul', { class: 'detail-questions' }, it.open_questions.map((id) => {
          const x = q.get(id);
          if (x) questions.set(id, x);
          return h('li', null, `${id}: `, checkText((x || {}).title || ''), x && x.status === 'open' ? controls(x) : null);
        }))) : null,
      (it.checks || []).length ? h('div', null, h('h3', null, 'Your checks after /release'), h('ul', { class: 'owner-checks' }, it.checks.map((c) => h('li', null, checkText(c))))) : null,
      h('h3', null, 'Log'),
      h('ul', { class: 'log' }, (it.log || []).map((l) => h('li', null, h('span', { class: 'muted' }, l.date), ' ', l.text))),
      h('p', null, h('a', { href: repoUrl(it.file, it.via), target: '_blank', rel: 'noopener' }, 'Open the item on GitHub'))].filter(Boolean));
    const dlg = $('details');
    if (!keepScroll) $('details-content').scrollTop = 0;
    if (dlg.open) return; // a dependency opened from the details replaces them
    if (dlg.showModal) dlg.showModal(); else dlg.setAttribute('open', '');
  }

  // ---------- loading ----------
  async function refresh() {
    if (!state.token || state.loading) return;
    state.loading = true; state.lastTry = Date.now(); renderStatus();
    try {
      state.raw = await GitHub.load(state.token, state.raw);
      state.savedAt = Date.now(); state.error = null; state.offline = false;
      save();
      pruneOutbox();
      if (!$('token-view').hidden) showTab(currentTab());
      render();
    } catch (e) {
      if (e instanceof GitHub.AuthError || e instanceof GitHub.AccessError) {
        state.loading = false;
        showTokenView(e.message + ' Paste a new token.');
        return;
      }
      state.offline = !!e.offline;
      state.error = e.offline ? null : e.message;
      render();
    } finally {
      state.loading = false; renderStatus();
    }
    if (state.outbox.some((a) => a.state === 'queued' && !a.error)) flush();
    if (state.token) incidents.refresh();
    // BL-072: the run is asked for only while Waiting for you is open, so a quiet refresh stays one request
    // BL-072, BL-085: on Waiting for you the runs are asked again; the Conveyor asks once when it is first shown, and follows a run it sees going
    if (state.token && currentTab() === 'waiting' && !anyRunning()) RUN_KINDS.forEach(loadRun);
  }

  async function submitToken(ev) {
    ev.preventDefault();
    const value = $('token-input').value.trim();
    const button = ev.target.querySelector('button');
    $('token-error').textContent = '';
    button.disabled = true; button.textContent = 'Checking...';
    try {
      await GitHub.checkToken(value);
      if (value !== state.token) { state.raw = null; state.savedAt = null; localStorage.removeItem(DATA_KEY); }
      state.token = value;
      localStorage.setItem(TOKEN_KEY, value);
      $('token-input').value = '';
      showTab(currentTab());
      await refresh();
    } catch (e) {
      $('token-error').textContent = e.offline ? 'No connection to GitHub. Try again when you are online.' : e.message;
    } finally {
      button.disabled = false; button.textContent = 'Check and save';
    }
  }

  function forget() {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(DATA_KEY);
    localStorage.removeItem(OUTBOX_KEY);
    localStorage.removeItem(FOLD_KEY); localStorage.removeItem(SORT_KEY); localStorage.removeItem(SEEN_KEY); freshPoints.clear(); // BL-084: nothing of this device's use is left
    state.outbox = []; drafts.clear();
    Object.assign(state, { token: null, raw: null, savedAt: null, error: null, offline: false });
    for (const t of TABS) $(t).replaceChildren();
    for (const p of Object.values(pages)) p.forget();
    api.forget();
    showTokenView('The token was removed from this device.');
  }

  // BL-090: what is typed but not sent survives the press on Update (kept only until the page is back)
  const DRAFTS_KEY = 'idp_factory_dashboard_drafts_v1';
  function keepDrafts() {
    try { sessionStorage.setItem(DRAFTS_KEY, JSON.stringify({ drafts: [...drafts], idea: !$('idea-panel').hidden })); } catch (e) { /* no storage: nothing to keep it in */ }
  }
  function takeDrafts() {
    let kept = null;
    try { kept = JSON.parse(sessionStorage.getItem(DRAFTS_KEY)); sessionStorage.removeItem(DRAFTS_KEY); } catch (e) { /* unreadable: start empty */ }
    if (!kept || !Array.isArray(kept.drafts)) return false;
    for (const [id, d] of kept.drafts) drafts.set(id, d);
    return !!kept.idea;
  }

  function start() {
    for (const id of ['repo-name', 'repo-name-2', 'repo-name-3']) $(id).textContent = GitHub.REPO;
    $('version').textContent = VERSION;
    $('token-form').addEventListener('submit', submitToken);
    $('refresh').addEventListener('click', () => { refresh(); serverPage.refresh(); if (!$('database').hidden) database.refresh(); infrastructure.refresh(); });
    $('settings-btn').addEventListener('click', () => showOnly('settings'));
    $('settings-close').addEventListener('click', () => showTab(currentTab()));
    $('forget').addEventListener('click', forget);
    $('details-close').addEventListener('click', () => $('details').close());
    $('details').addEventListener('close', () => { detailsId = null; });
    $('idea-fab').addEventListener('click', () => ($('idea-panel').hidden ? openIdea() : closeIdea()));
    document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('idea-panel').hidden) closeIdea(); });
    $('details').addEventListener('click', (e) => { if (e.target === $('details')) $('details').close(); });
    localStorage.removeItem(TAB_KEY); // the last tab is no longer remembered (BL-039)
    // Back: the phone's own Back after a card goes back in history; the button does the same, or opens the cards
    let fromCards = false;
    $('home').addEventListener('click', (e) => { if (e.target.closest('a') && !wide.matches) fromCards = true; });
    $('back').addEventListener('click', () => { if (fromCards) { fromCards = false; history.back(); } else location.hash = 'home'; });
    wide.addEventListener('change', () => { if (state.token && $('token-view').hidden && $('settings').hidden) showTab(currentTab()); });
    window.addEventListener('hashchange', () => { if (state.token) { if (!TABS.includes(location.hash.slice(1))) lastTab = null; showTab(currentTab()); } });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && Date.now() - state.lastTry > 15000) refresh();
    });
    setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, REFRESH_MS);
    setInterval(renderStatus, 30000);
    let resized = 0;
    window.addEventListener('resize', () => { clearTimeout(resized); resized = setTimeout(() => { if (state.raw && !$('throughput').hidden) renderThroughput(data()); serverPage.redraw(); database.redraw(); infrastructure.redraw(); }, 200); });

    window.addEventListener('online', () => flush());
    window.addEventListener('dashboard-update', keepDrafts);
    state.token = localStorage.getItem(TOKEN_KEY);
    if (!state.token) { showTokenView(); return; }
    loadOutbox();
    const ideaOpen = takeDrafts();
    restore();
    showTab(currentTab());
    render();
    if (ideaOpen) openIdea();
    refresh();
  }

  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  start();
})();
