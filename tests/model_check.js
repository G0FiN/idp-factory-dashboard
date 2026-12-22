// BL-056: direct tests of model.js (the dashboard's numbers), with fixed dates. No browser, no DOM.
// Run from the repository root:  node tests/model_check.js   (tests/e2e.py runs it and counts its checks)
'use strict';
require('../model.js');
const M = globalThis.Model;

let passed = 0;
let total = 0;
function check(name, ok, info) {
  total += 1;
  if (ok) passed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'} BL-056 ${name}${ok || info === undefined ? '' : `  [${JSON.stringify(info).slice(0, 300)}]`}`);
}
const ms = (iso) => Date.parse(iso);
const item = (id, status, stage, transitions, extra = {}) => ({
  id, title: `Item ${id}`, status, stage, created: transitions[0][0], stage_since: transitions[transitions.length - 1][0],
  priority: null, depends_on: [], open_questions: [], branch: null, blocked: null,
  transitions: transitions.map(([date, s]) => ({ date, status: s })), log: transitions.map(([date, s]) => ({ date, text: `Status: \`${s}\`.` })).reverse(),
  ...extra
});
const commit = (sha, date, message) => ({ sha, date, message });

// daysSince counts UTC calendar days, never negative
const NOW = ms('2026-12-19T12:00:00Z'); // a Saturday
check('daysSince: the same day is 0', M.daysSince('2026-12-19', NOW) === 0);
check('daysSince: a date is a whole UTC day, whatever the hour now', M.daysSince('2026-12-18', ms('2026-12-19T00:30:00Z')) === 1);
check('daysSince: a time late in the evening of yesterday is 1 day', M.daysSince('2026-12-18T23:59:00Z', NOW) === 1);
check('daysSince: a date in the future is 0, not negative', M.daysSince('2026-12-25', NOW) === 0);

// itemsOf reads only the first line, each item once
check('itemsOf: the first line names the items, each once', JSON.stringify(M.itemsOf('BL-001 BL-002 BL-001 work\n\nBL-003 in the body')) === '["BL-001","BL-002"]');
check('itemsOf: BL-0001 or XBL-001 is no item', M.itemsOf('BL-0001 XBL-001 Merge').length === 0);

// median
check('median of an odd and an even list, and of nothing', M.median([3, 1, 2]) === 2 && M.median([4, 1, 2, 3]) === 2.5 && M.median([]) === null);

// combine: branches, iterations, agents, release
const master = {
  backlog: { items: [item('BL-001', 'planned', 'queue', [['2026-12-10', 'refining'], ['2026-12-12', 'planned']])], questions: [{ id: 'Q-1', item: 'BL-001', status: 'open', asked: '2026-12-10' }] },
  commits: [commit('m1', '2026-12-10T10:00:00Z', 'BL-001 Captured'), commit('m2', '2026-12-12T10:00:00Z', 'BL-000 Inbox\n\nBL-001')]
};
const claimed = item('BL-001', 'in-progress', 'build', [['2026-12-10', 'refining'], ['2026-12-12', 'planned'], ['2026-12-18', 'in-progress']], { branch: 'claude/a' });
const older = item('BL-001', 'refining', 'refinement', [['2026-12-10', 'refining']]);
const branches = [
  { name: 'claude/a', aheadBy: 2, commits: [commit('a1', '2026-12-18T10:00:00Z', 'BL-001 Claim'), commit('m1', '2026-12-10T10:00:00Z', 'BL-001 Captured')],
    backlog: { items: [claimed], questions: [{ id: 'Q-1', item: 'BL-001', status: 'answered', asked: '2026-12-10' }] } },
  { name: 'claude/old', aheadBy: 1, commits: [commit('o1', '2026-12-05T10:00:00Z', 'BL-001 Old')], backlog: { items: [older], questions: [] } },
  { name: 'claude/merged', aheadBy: 0, commits: [], backlog: null },
  { name: 'release', release: true, aheadBy: 1, commits: [commit('r1', '2026-12-17T10:00:00Z', 'BL-009 Merge')], backlog: null }
];
const view = M.combine(master, branches, NOW);
const one = view.items.find((x) => x.id === 'BL-001');
check('combine: a branch with a longer log shows its stage and names itself', one.stage === 'build' && one.via === 'claude/a', one);
check('combine: a branch with a shorter log never turns an item back', one.status === 'in-progress');
check('combine: a commit counts once even when two branches carry it, and only by its first line', one.commits === 3 && one.lastCommit === '2026-12-18T10:00:00Z', one);
check('combine: a question answered on a branch is answered', view.questions.find((x) => x.id === 'Q-1').status === 'answered');
check('combine: agents are branches with work of their own, newest first, release apart',
  view.agents.map((a) => a.name).join() === 'claude/a,claude/old' && view.release && view.release.items.join() === 'BL-009', [view.agents.map((a) => a.name), view.release]);

// stuck: only blocked, or in progress without a commit for 2 days
check('stuck: a blocked item, whatever its stage', M.combine({ backlog: { items: [item('BL-002', 'testing', 'owner-check', [['2026-12-19', 'testing']], { blocked: 'Waits for a key' })], questions: [] }, commits: [] }, [], NOW).items[0].stuck === 'Blocked: Waits for a key');
const building = (since, last) => M.combine({ backlog: { items: [item('BL-003', 'in-progress', 'build', [[since, 'in-progress']])], questions: [] },
  commits: last ? [commit('c', last, 'BL-003 Step')] : [] }, [], NOW).items[0].stuck;
check('stuck: in progress, the last commit 2 days ago', building('2026-12-10', '2026-12-17T08:00:00Z') === 'No commit for 2 days');
check('stuck: in progress, a commit yesterday is not stuck', building('2026-12-10', '2026-12-18T20:00:00Z') === null);
check('stuck: in progress since today without a commit is not stuck', building('2026-12-19', null) === null);

// byStage: priority first, then the id; unknown stages are kept apart
const staged = M.byStage([item('BL-010', 'planned', 'queue', [['2026-12-10', 'planned']]), item('BL-004', 'planned', 'queue', [['2026-12-10', 'planned']], { priority: 2 }),
  item('BL-007', 'planned', 'queue', [['2026-12-10', 'planned']], { priority: 1 }), item('BL-011', 'odd', 'nowhere', [['2026-12-10', 'odd']])]);
check('byStage: priority 1 first, unset last, then by id', staged.queue.map((x) => x.id).join() === 'BL-007,BL-004,BL-010', staged.queue.map((x) => x.id));
check('byStage: an unknown stage goes to unknown', staged.unknown.map((x) => x.id).join() === 'BL-011');

// waiting: open points only, oldest first
const w = M.waiting([{ id: 'Q-3', status: 'open', asked: '2026-12-18' }, { id: 'Q-2', status: 'answered', asked: '2026-12-01' }, { id: 'Q-1', status: 'open', asked: '2026-12-10' }, { id: 'Q-4', status: 'open', asked: null }], NOW);
check('waiting: open points, oldest first, the age in days, one without a date last', w.map((x) => `${x.id}:${x.ageDays}`).join() === 'Q-1:9,Q-3:1,Q-4:null', w.map((x) => `${x.id}:${x.ageDays}`));

// throughput: weeks start on Monday 00:00 UTC; the first time an item reached a stage counts
const rows = M.throughput([
  item('BL-020', 'done', 'done', [['2026-12-01', 'refining'], ['2026-12-13', 'testing'], ['2026-12-14', 'done']]), // Sunday, then Monday
  item('BL-021', 'testing', 'owner-check', [['2026-12-01', 'refining'], ['2026-12-08', 'testing'], ['2026-12-09', 'planned'], ['2026-12-15', 'testing']]), // went back
  item('BL-022', 'testing', 'owner-check', [['2026-09-01', 'refining'], ['2026-09-10', 'testing']]) // older than 8 weeks
], NOW, 8);
const byWeek = Object.fromEntries(rows.map((r) => [r.week, [r.testing, r.done]]));
check('throughput: 8 weeks, the last one starts on Monday 2026-12-14', rows.length === 8 && rows[7].week === '2026-12-14' && rows[0].week === '2026-10-26', rows.map((r) => r.week));
check('throughput: Sunday belongs to the week before, Monday starts a new one', JSON.stringify(byWeek['2026-12-07']) === '[2,0]' && JSON.stringify(byWeek['2026-12-14']) === '[0,1]', byWeek);
check('throughput: an item that went back counts once, when it first reached the stage', rows.reduce((n, r) => n + r.testing, 0) === 2, rows);

// times: lead, build (to built, or to testing before BL-032), owner check
const t = M.times([
  item('BL-030', 'done', 'done', [['2026-12-01', 'refining'], ['2026-12-03', 'in-progress'], ['2026-12-05', 'built'], ['2026-12-07', 'testing'], ['2026-12-08', 'done']]),
  item('BL-031', 'done', 'done', [['2026-12-01', 'refining'], ['2026-12-02', 'in-progress'], ['2026-12-06', 'testing'], ['2026-12-10', 'done']]),
  item('BL-032', 'in-progress', 'build', [['2026-12-01', 'refining'], ['2026-12-15', 'in-progress']])
]);
check('times: lead time is the median from created to done', t.lead.median === 8 && t.lead.n === 2, t.lead);
check('times: build is In progress to Ready for release, or to Owner check for older items', t.build.median === 3 && t.build.n === 2, t.build);
check('times: owner check is the median from testing to done', t.check.median === 2.5 && t.check.n === 2, t.check);

// waitsFor and after (BL-050): the rule /work uses
const deps = ['refining', 'planned', 'built', 'testing', 'done'].map((s, i) => item(`BL-04${i}`, s, s, [['2026-12-10', s]]));
const needs = item('BL-049', 'planned', 'queue', [['2026-12-10', 'planned']], { depends_on: [...deps.map((d) => d.id), 'BL-099'] });
check('waitsFor: a dependency not built yet, or unknown, holds the item back', M.waitsFor(needs, deps).join() === 'BL-040,BL-041,BL-099', M.waitsFor(needs, deps));
check('after: a dependency built or in Owner check, not done', M.after(needs, deps).join() === 'BL-042,BL-043', M.after(needs, deps));

// BL-071: the owner's numbers
{
  const qs = [
    { status: 'answered', answered: '2026-12-21', kind: 'question' },
    { status: 'answered', answered: '2026-12-21', kind: 'verify', verdict: 'passed' },
    { status: 'answered', answered: '2026-12-16', kind: 'verify', verdict: 'failed' },
    { status: 'answered', answered: '2026-12-14', kind: 'decision' },
    { status: 'defaulted', answered: '2026-12-21', kind: 'question' },
    { status: 'open', answered: null, kind: 'question' }
  ];
  const n = M.handled(qs, ['2026-12-21', '2026-12-10'], [{ type: 'check', verdict: 'fail', day: '2026-12-21' }, { type: 'idea', day: '2026-12-21' }], '2026-12-21');
  check('BL-071 today: answers, passed, failed and ideas, sent ones included', JSON.stringify(n.today) === JSON.stringify({ answers: 1, passed: 1, failed: 1, ideas: 2, all: 5 }), n.today);
  check('BL-071 the last 7 days include today and six days before', n.week.failed === 2 && n.week.answers === 1 && n.week.ideas === 2 && n.week.all === 6, n.week);
  check('BL-071 in total everything answered, never what is still open or was decided by default', n.total.answers === 2 && n.total.ideas === 3 && n.total.all === 8, n.total);
}

{
  const a = M.checkTest('On the phone: Settings open (test: tests/e2e.py › BL-069 Escape (or Back) goes one step back)');
  check('BL-074 a check names its test, even with brackets in the name', a.text === 'On the phone: Settings open' && a.test === 'tests/e2e.py › BL-069 Escape (or Back) goes one step back' && a.byHand === null, a);
  const b = M.checkTest('The gesture feels right (by hand only: a real finger)');
  check('BL-074 a check by hand only says why', b.text === 'The gesture feels right' && b.byHand === 'a real finger' && b.test === null, b);
  const c = M.checkTest('An older check (on the phone)');
  check('BL-074 an older check stays as it is', c.text === 'An older check (on the phone)' && c.test === null && c.byHand === null, c);
}

{
  const a = M.attention({ waiting: 3, stuck: 2, blocked: 1, unseen: 0, open: 1, away: false, down: ['Tunnel', 'Worker'], warnings: [] });
  check('BL-076 each section that needs the owner has its number and why', a.waiting.n === 3 && a.waiting.why === '3 points for you' && a.stuck.n === 2 && a.conveyor.n === 1 && a.conveyor.why === '1 item blocked'
    && a.server.n === 1 && a.server.why === '1 problem now' && a.infrastructure.n === 2 && a.infrastructure.why === 'Down: Tunnel, Worker', a);
  check('BL-076 a calm section has no mark and no reason', a.incidents.n === 0 && a.incidents.why === '', a.incidents);
  const b = M.attention({ away: true });
  check('BL-076 a server that does not answer needs the owner', b.server.n === 1 && b.server.why === 'The server does not answer' && b.waiting.n === 0, b);
  const c = M.attention({ open: 0, warnings: ['The phone is hot'] });
  check('BL-076 a warning of the server is its reason', c.server.n === 1 && c.server.why === 'The phone is hot', c);
}

{
  const pts = [{ id: 'Q-5', kind: 'verify', ageDays: 1 }, { id: 'Q-1', kind: 'question', ageDays: 2 }, { id: 'Q-3', kind: 'decision', ageDays: 0 },
    { id: 'Q-2', kind: 'question', ageDays: 9 }, { id: 'Q-4', kind: 'verify', ageDays: 5 }, { id: 'Q-6', kind: 'odd', ageDays: 1 }];
  const g = M.groupWaiting(pts, 'oldest-question');
  check('BL-083 groups in order Questions, Decisions, Actions, Checks; an empty group is left out', g.map((x) => x.title).join() === 'Questions,Decisions,Checks', g.map((x) => x.title));
  check('BL-078 inside a group the oldest first', g[0].points.map((p) => p.id).join() === 'Q-2,Q-1,Q-6' && g[2].points.map((p) => p.id).join() === 'Q-4,Q-5', g.map((x) => x.points.map((p) => p.id)));
  check('BL-078 every point is in exactly one group', g.reduce((n, x) => n + x.points.length, 0) === pts.length);
}

{
  const items = [{ id: 'BL-010', created: '2026-12-10', title: 'Old' }, { id: 'BL-020', created: '2026-12-20', title: 'New' }, { id: 'BL-015', created: '2026-12-20', title: 'Same day' }];
  const pts = [{ id: 'Q-30', kind: 'verify', item: 'BL-010', ageDays: 9 }, { id: 'Q-12', kind: 'verify', item: 'BL-020', ageDays: 1 },
    { id: 'Q-9', kind: 'verify', item: 'BL-020', ageDays: 1 }, { id: 'Q-40', kind: 'verify', item: 'GENERAL', ageDays: 3 }, { id: 'Q-50', kind: 'verify', item: 'BL-015', ageDays: 0 }];
  const g = M.groupWaiting(pts, 'newest-item', items)[0];
  check('BL-081 by default the newest item first; its points together, by number; points of no item last',
    g.blocks.map((b) => b.item).join() === 'BL-020,BL-015,BL-010,GENERAL' && g.points.map((p) => p.id).join() === 'Q-9,Q-12,Q-50,Q-30,Q-40' && g.blocks[0].title === 'New', g.blocks.map((b) => b.item));
  const o = M.groupWaiting(pts, 'oldest-item', items)[0];
  check('BL-081 oldest item first, its points still together', o.blocks.map((b) => b.item).join() === 'BL-010,BL-015,BL-020,GENERAL', o.blocks.map((b) => b.item));
  const q = M.groupWaiting(pts, 'oldest-question', items)[0];
  check('BL-081 oldest question first: no item blocks, the old order', q.blocks === null && q.points.map((p) => p.id).join() === 'Q-30,Q-40,Q-12,Q-9,Q-50', q.points.map((p) => p.id));
}

{
  const texts = new Map([['20261221T100000Z-IDEA-bbbb.json', { text: 'From the phone', at: '2026-12-21T10:00:00Z' }], ['20261220T100000Z-IDEA-cccc.json', null]]);
  const got = M.intakeIdeas({
    mine: [{ file: '20261222T090000Z-IDEA-aaaa.json', body: { text: 'Mine', at: '2026-12-22T09:00:00Z' } }, { file: 'x', error: 'refused', body: { text: 'Not sent' } }],
    inbox: ['20261222T090000Z-IDEA-aaaa.json', '20261221T100000Z-IDEA-bbbb.json', '20261220T100000Z-IDEA-cccc.json', '20261219T100000Z-Q-1-dddd.json', '20261218T100000Z-IDEA-eeee.json'],
    texts, open: [{ text: 'Row to process', date: '2026-12-19' }, { text: 'Filed', date: '2026-12-18', item: 'BL-090' }] });
  check('BL-086 Intake: this device\'s ideas, the others still in the inbox, open INTAKE.md rows; each once, newest first; taken, failed and filed ones left out',
    got.map((x) => x.text || x.key).join('|') === 'Mine|From the phone|Row to process|20261218T100000Z-IDEA-eeee.json' && got[3].at === '2026-12-18T10:00:00Z', got);
}

console.log(`${passed}/${total} checks passed`);
process.exit(passed === total ? 0 : 1);
