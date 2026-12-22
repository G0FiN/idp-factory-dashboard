/* factory-dashboard-v1.23.0 */
// Pure computations on the backlog data: no network, no DOM, no clock of its own (now is passed in).
// The data format is docs/backlog/backlog.json of idp-tracker (schema 1); the rules are its docs/backlog/RULES.md.
(function (root) {
  'use strict';

  const STAGES = ['intake', 'refinement', 'ready-to-plan', 'queue', 'build', 'ready-for-release', 'owner-check', 'done'];
  const OUT = ['parked', 'rejected'];
  const STAGE_NAMES = {
    intake: 'Intake', refinement: 'Refinement', 'ready-to-plan': 'Ready to plan', queue: 'Queue',
    build: 'Build', 'ready-for-release': 'Ready for release', 'owner-check': 'Owner check', done: 'Done', parked: 'Parked', rejected: 'Rejected', unknown: 'Unknown'
  };
  const STUCK_DAYS = 2; // RULES.md section 6, owner's decision Q-110
  const DAY = 86400000;
  const ITEM = /\bBL-\d{3}\b/g;

  const toMs = (iso) => Date.parse(iso.length === 10 ? iso + 'T00:00:00Z' : iso);
  const dayOf = (ms) => Math.floor(ms / DAY);
  // Whole days from a date (or a time) until now, by UTC calendar days
  const daysSince = (iso, now) => Math.max(0, dayOf(now) - dayOf(toMs(iso)));

  // Only the first line of a commit message names the items (RULES.md section 5)
  function itemsOf(message) {
    return [...new Set((String(message).split('\n')[0].match(ITEM) || []))];
  }

  function median(values) {
    if (!values.length) return null;
    const v = [...values].sort((a, b) => a - b), m = Math.floor(v.length / 2);
    return v.length % 2 ? v[m] : (v[m - 1] + v[m]) / 2;
  }

  function firstDate(item, status) {
    const t = (item.transitions || []).find((x) => x.status === status);
    return t ? t.date : null;
  }

  /*
   * master: { backlog, commits }                       backlog may be null (no backlog.json on master yet)
   * branches: [{ name, backlog, commits, aheadBy, base, release }]  commits: only those not in its base (master for
   *          the branch release, release for agent branches when it exists), oldest first; release: true for `release`
   * commit: { sha, date, message }
   * Returns what every screen shows.
   */
  function combine(master, branches, now) {
    const items = new Map();
    const questions = new Map();
    for (const it of (master.backlog && master.backlog.items) || []) items.set(it.id, { ...it, via: null });
    for (const q of (master.backlog && master.backlog.questions) || []) questions.set(q.id, { ...q });

    // A branch only counts while it has work that is not in master. The log only grows (RULES.md section 3),
    // so a branch shows its version of an item only when its log is longer: an old branch never turns an item back.
    const active = branches.filter((b) => b.aheadBy > 0)
      .map((b) => ({ ...b, last: b.commits.length ? b.commits[b.commits.length - 1] : null }))
      .sort((a, b) => (a.last ? toMs(a.last.date) : 0) - (b.last ? toMs(b.last.date) : 0));
    const moved = new Map(active.map((b) => [b.name, []]));
    for (const b of active) {
      for (const it of (b.backlog && b.backlog.items) || []) {
        const base = items.get(it.id);
        if (!base || (it.log || []).length > (base.log || []).length) {
          items.set(it.id, { ...it, via: b.name });
          moved.get(b.name).push(it.id);
        }
      }
      for (const q of (b.backlog && b.backlog.questions) || []) {
        const base = questions.get(q.id);
        if (!base || (base.status === 'open' && q.status !== 'open')) questions.set(q.id, { ...q });
      }
    }

    // Iterations: commits that name the item, in master and in the branches, each commit once
    const seen = new Set(), counts = new Map();
    const count = (c) => {
      if (seen.has(c.sha)) return;
      seen.add(c.sha);
      for (const id of itemsOf(c.message)) {
        const e = counts.get(id) || { n: 0, last: null };
        e.n += 1;
        if (!e.last || toMs(c.date) > toMs(e.last)) e.last = c.date;
        counts.set(id, e);
      }
    };
    (master.commits || []).forEach(count);
    active.forEach((b) => b.commits.forEach(count));

    const list = [...items.values()].map((it) => {
      const c = counts.get(it.id) || { n: 0, last: null };
      const out = { ...it, commits: c.n, lastCommit: c.last, daysOnStage: it.stage_since ? daysSince(it.stage_since, now) : null };
      out.stuck = stuckReason(out, now);
      return out;
    }).sort((a, b) => a.id.localeCompare(b.id));

    const agents = active.filter((b) => !b.release).reverse().map((b) => ({
      name: b.name,
      aheadBy: b.aheadBy,
      baseName: b.baseName || 'master',
      last: b.last,
      items: [...new Set([...moved.get(b.name), ...b.commits.flatMap((c) => itemsOf(c.message))])].sort()
    }));

    const rel = active.find((b) => b.release);
    const release = rel ? { aheadBy: rel.aheadBy, last: rel.last, items: [...new Set(rel.commits.flatMap((c) => itemsOf(c.message)))].sort() } : null;
    return { items: list, questions: [...questions.values()], agents, release };
  }

  // Why an item is stuck, or null. Only `blocked` and an in-progress item without a commit for 2 days count.
  function stuckReason(item, now) {
    if (item.blocked) return 'Blocked: ' + item.blocked;
    if (item.status !== 'in-progress') return null;
    const since = [item.lastCommit, item.stage_since].filter(Boolean).sort((a, b) => toMs(b) - toMs(a))[0];
    if (!since) return null;
    const days = daysSince(since, now);
    return days >= STUCK_DAYS ? `No commit for ${days} days` : null;
  }

  function byStage(items) {
    const out = {};
    for (const s of [...STAGES, ...OUT, 'unknown']) out[s] = [];
    for (const it of items) (out[it.stage] || out.unknown).push(it);
    for (const s of Object.keys(out)) {
      out[s].sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9) || a.id.localeCompare(b.id));
    }
    return out;
  }

  function waiting(questions, now) {
    return questions.filter((q) => q.status === 'open')
      .map((q) => ({ ...q, ageDays: q.asked ? daysSince(q.asked, now) : null }))
      .sort((a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.id.localeCompare(b.id));
  }

  // Monday 00:00 UTC of the week of a time
  function weekStart(ms) {
    const d = dayOf(ms), weekday = (new Date(d * DAY).getUTCDay() + 6) % 7;
    return (d - weekday) * DAY;
  }

  // Items per week that first reached Owner check (testing) and Done, for the last `weeks` weeks, oldest first
  function throughput(items, now, weeks = 8) {
    const current = weekStart(now);
    const rows = [];
    for (let i = weeks - 1; i >= 0; i--) {
      const start = current - i * 7 * DAY;
      rows.push({ week: new Date(start).toISOString().slice(0, 10), testing: 0, done: 0 });
    }
    const index = new Map(rows.map((r, i) => [r.week, i]));
    for (const it of items) {
      for (const status of ['testing', 'done']) {
        const date = firstDate(it, status);
        if (!date) continue;
        const i = index.get(new Date(weekStart(toMs(date))).toISOString().slice(0, 10));
        if (i !== undefined) rows[i][status] += 1;
      }
    }
    return rows;
  }

  // Lead time: created to Done. Build: first In progress to Ready for release (or to Owner check, before BL-032). Owner check: first testing to Done.
  function times(items) {
    const span = (a, b) => (a && b ? Math.max(0, dayOf(toMs(b)) - dayOf(toMs(a))) : null);
    const pick = (f) => items.map(f).filter((x) => x !== null);
    const lead = pick((it) => (it.status === 'done' ? span(it.created, firstDate(it, 'done')) : null));
    const build = pick((it) => span(firstDate(it, 'in-progress'), firstDate(it, 'built') || firstDate(it, 'testing')));
    const check = pick((it) => (it.status === 'done' ? span(firstDate(it, 'testing'), firstDate(it, 'done')) : null));
    return {
      lead: { median: median(lead), n: lead.length },
      build: { median: median(build), n: build.length },
      check: { median: median(check), n: check.length }
    };
  }

  // Dependencies of an item that are not built yet: it waits for them. The same rule as /work
  // (RULES.md section 4, scripts/backlog.py): a dependency that is built, in Owner check or done holds nothing back (BL-050).
  const BUILT = ['built', 'testing', 'done'];
  function waitsFor(it, items) {
    return (it.depends_on || []).filter((d) => { const x = items.find((y) => y.id === d); return !x || !BUILT.includes(x.status); });
  }

  // Dependencies that are built but not done yet: the item can be built, after them (BL-050)
  function after(it, items) {
    return (it.depends_on || []).filter((d) => { const x = items.find((y) => y.id === d); return x && x.status !== 'done' && BUILT.includes(x.status); });
  }

  // BL-071: what the owner handled today, in the last 7 days (today included) and in total: answers, checks passed
  // and failed, ideas. From the answer dates of QUESTIONS.md, the dates of the dashboard's ideas in INTAKE.md and the
  // actions this device sent that are not applied yet (`sent`: { type, verdict, day }). Days are YYYY-MM-DD.
  function handled(questions, ideaDates, sent, today) {
    const weekFrom = new Date(Date.parse(today + 'T00:00:00Z') - 6 * DAY).toISOString().slice(0, 10);
    const empty = () => ({ answers: 0, passed: 0, failed: 0, ideas: 0 });
    const out = { today: empty(), week: empty(), total: empty() };
    const add = (day, kind) => {
      out.total[kind] += 1;
      if (day && day >= weekFrom && day <= today) out.week[kind] += 1;
      if (day === today) out.today[kind] += 1;
    };
    for (const q of questions) {
      if (q.status !== 'answered' || !q.answered) continue;
      add(q.answered, q.verdict === 'passed' ? 'passed' : q.verdict === 'failed' ? 'failed' : 'answers');
    }
    for (const d of ideaDates || []) add(d, 'ideas');
    for (const a of sent || []) add(a.day, a.type === 'idea' ? 'ideas' : a.type === 'check' ? (a.verdict === 'pass' ? 'passed' : 'failed') : 'answers');
    for (const k of Object.keys(out)) out[k].all = out[k].answers + out[k].passed + out[k].failed + out[k].ideas;
    return out;
  }

  // BL-074: a check for the owner ends with the test that covers it, "(test: ...)", or "(by hand only: why)"
  function checkTest(text) {
    const m = /^(.*?)\s*\((test|by hand only): (.*\S)\)\s*$/s.exec(String(text || ''));
    if (!m) return { text: String(text || ''), test: null, byHand: null };
    return { text: m[1], test: m[2] === 'test' ? m[3] : null, byHand: m[2] === 'test' ? null : m[3] };
  }

  // BL-076: which section needs the owner, how much and why; the same numbers the sections show
  function attention(sig) {
    const n = (k) => Math.max(0, Number(sig[k]) || 0);
    const pl = (x, w) => `${x} ${w}${x === 1 ? '' : 's'}`;
    const down = Array.isArray(sig.down) ? sig.down : [], warn = Array.isArray(sig.warnings) ? sig.warnings : [];
    const out = {
      waiting: { n: n('waiting'), why: `${pl(n('waiting'), 'point')} for you` },
      conveyor: { n: n('blocked'), why: `${pl(n('blocked'), 'item')} blocked` },
      stuck: { n: n('stuck'), why: `${pl(n('stuck'), 'item')} stuck or blocked` },
      incidents: { n: n('unseen'), why: `${pl(n('unseen'), 'new incident')}` },
      server: { n: Math.max(n('open') + (sig.away ? 1 : 0), warn.length), why: sig.away ? 'The server does not answer' : warn[0] || `${pl(n('open'), 'problem')} now` },
      infrastructure: { n: down.length, why: `Down: ${down.join(', ')}` }
    };
    for (const k of Object.keys(out)) if (!out[k].n) out[k].why = '';
    return out;
  }

  // BL-078: open points in groups, in this order; inside a group the oldest first (the order of `waiting`); empty groups left out
  const GROUPS = [['question', 'Questions'], ['decision', 'Decisions'], ['action', 'Actions'], ['verify', 'Checks']];
  // BL-081: inside a group the points of one item stay together in their own order (by number); the items newest first by the
  // day they were created ('newest-item', the default), oldest first ('oldest-item'), or no items, the oldest point first ('oldest-question')
  const SORTS = ['newest-item', 'oldest-item', 'oldest-question'];
  const qnum = (id) => Number(String(id).replace(/\D/g, '')) || 0;
  function groupWaiting(points, order = 'newest-item', items = []) {
    const known = new Set(GROUPS.map(([k]) => k));
    const created = new Map(items.map((it) => [it.id, it.created || '']));
    const titles = new Map(items.map((it) => [it.id, it.title || '']));
    const oldest = (a, b) => (b.ageDays ?? -1) - (a.ageDays ?? -1) || a.id.localeCompare(b.id);
    return GROUPS.map(([kind, title]) => {
      const mine = points.filter((p) => (known.has(p.kind) ? p.kind : 'question') === kind);
      if (order === 'oldest-question' || !SORTS.includes(order)) return { kind, title, points: mine.sort(oldest), blocks: null };
      const by = new Map();
      for (const p of mine) { if (!by.has(p.item)) by.set(p.item, []); by.get(p.item).push(p); }
      const sign = order === 'oldest-item' ? 1 : -1;
      const day = (id) => created.get(id) || '';
      const blocks = [...by.entries()].map(([item, ps]) => ({ item, title: titles.get(item) || '', points: ps.sort((a, b) => qnum(a.id) - qnum(b.id)) }))
        .sort((a, b) => {
          if (!day(a.item) !== !day(b.item)) return day(a.item) ? -1 : 1; // points of no known item come last
          return sign * day(a.item).localeCompare(day(b.item)) || sign * qnum(a.item) - sign * qnum(b.item) || a.item.localeCompare(b.item);
        });
      return { kind, title, points: blocks.flatMap((x) => x.points), blocks };
    }).filter((g) => g.points.length);
  }

  // BL-086: the ideas in the Intake column: sent from the dashboard (this device's, then the others' still in the inbox), and
  // the rows of INTAKE.md that /refine has not made into an item yet. Each once, the newest first.
  function intakeIdeas({ mine = [], inbox = [], texts = new Map(), open = [] } = {}) {
    const out = [], seen = new Set();
    for (const a of mine) if (!a.error && a.body) { seen.add(a.file); out.push({ key: a.file, file: a.file, text: a.body.text || '', at: a.body.at || null }); }
    for (const name of inbox.filter((n) => n.includes('-IDEA-') && !seen.has(n))) {
      const got = texts.get(name);
      if (got === null) continue; // /refine took it
      const at = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(name);
      out.push({ key: name, file: name, text: got ? got.text : '', at: got && got.at ? got.at : at ? `${at[1]}-${at[2]}-${at[3]}T${at[4]}:${at[5]}:${at[6]}Z` : null });
    }
    for (const r of open) if (!/BL-\d+/.test(r.item || '')) out.push({ key: 'intake:' + r.text, file: null, text: r.text || '', at: r.date || null });
    return out.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
  }

  root.Model = { STAGES, OUT, STAGE_NAMES, STUCK_DAYS, itemsOf, combine, byStage, waiting, throughput, times, daysSince, median, waitsFor, after, handled, checkTest, attention, groupWaiting, SORTS, intakeIdeas };
})(typeof window !== 'undefined' ? window : globalThis);
