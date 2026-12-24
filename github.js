/* factory-dashboard-v1.26.0 */
// Reads idp-tracker through the GitHub API with the owner's token. Never sends the token anywhere else.
// Content for one commit never changes, so everything is kept by commit: a refresh costs one request
// (the list of branches) plus only what is new.
(function (root) {
  'use strict';

  const API = 'https://api.github.com';
  const REPO = 'G0FiN/idp-tracker-source'; // the private source (BL-028, ADR-005 in that repository)
  const BASE = 'master';
  const RELEASE = 'release'; // finished, not yet released work (BL-032 in the source)
  const AGENT_BRANCH = /^claude\//;
  const BACKLOG = 'docs/backlog/backlog.json';
  const INBOX = 'docs/backlog/inbox';
  const MAX_PAGES = 10;

  class AuthError extends Error {}
  class AccessError extends Error {}
  class WriteError extends Error {}

  function client(token) {
    async function get(path, raw, method, body) {
      let res;
      try {
        res = await fetch(API + path, {
          cache: 'no-store',
          method: method || 'GET',
          body: body ? JSON.stringify(body) : undefined,
          headers: {
            Authorization: 'Bearer ' + token,
            Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28'
          }
        });
      } catch (e) {
        const err = new Error('No connection to GitHub'); err.offline = true; throw err;
      }
      if (res.status === 401) throw new AuthError('The token is wrong, expired or revoked.');
      if (res.status === 404 && !method) return null;
      if ((res.status === 403 || res.status === 404) && method && res.headers.get('x-ratelimit-remaining') !== '0') {
        throw new WriteError('This token can only read. On GitHub give it Contents: Read and write, then send again.');
      }
      if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new Error('GitHub request limit reached; trying again later.');
      }
      if (!res.ok) { const err = new Error(`GitHub answered ${res.status}.`); err.status = res.status; throw err; }
      if (res.status === 204) return null; // a workflow started (BL-072)
      return raw ? res.text() : res.json();
    }
    return { get };
  }

  // Check a token before it is stored: can it read the repository?
  async function checkToken(token) {
    const repo = await client(token).get(`/repos/${REPO}`);
    if (!repo) throw new AccessError(`This token has no access to ${REPO}. Choose this repository under "Repository access".`);
    return { name: repo.full_name, private: !!repo.private };
  }

  // A small JSON file on master; null when it is not there
  async function readJson(token, path) {
    const text = await client(token).get(`/repos/${REPO}/contents/${path}?ref=${BASE}`, true);
    return text ? JSON.parse(text) : null;
  }

  const toCommit = (c) => ({ sha: c.sha, date: (c.commit.committer || c.commit.author).date, message: c.commit.message });

  async function readBacklog(gh, sha) {
    const text = await gh.get(`/repos/${REPO}/contents/${BACKLOG}?ref=${sha}`, true);
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  // Names of the owner's actions that wait in docs/backlog/inbox on master (BL-030)
  async function listInbox(gh, sha) {
    const list = await gh.get(`/repos/${REPO}/contents/${INBOX}?ref=${sha}`);
    return Array.isArray(list) ? list.filter((f) => f.type === 'file' && /\.json$/.test(f.name)).map((f) => f.name) : [];
  }

  // Base64 of UTF-8 text, as the contents API wants it
  function base64(text) {
    let bin = '';
    for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
    return btoa(bin);
  }

  // Pauses before trying again when GitHub answers "conflict" because an agent pushed at the same moment (BL-036)
  const RETRY_MS = [1000, 2000, 4000];
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // One action of the owner = one new file in the inbox on master (docs/backlog/inbox/README.md in the source).
  // The file name is unique, so sending it again can never make a duplicate: a file that is already there counts as sent.
  async function sendAction(token, action) {
    const gh = client(token);
    const path = `/repos/${REPO}/contents/${INBOX}/${action.file}`;
    const verb = action.type === 'answer' ? 'answered' : action.verdict === 'pass' ? 'passed' : action.verdict === 'agent' ? 'left to the agent' : 'did not pass';
    const body = {
      message: action.type === 'idea' ? 'BL-000 Dashboard: new idea' : `BL-000 Dashboard: ${action.question} ${verb}`,
      content: base64(JSON.stringify(action.body, null, 1) + '\n'),
      branch: BASE
    };
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await gh.get(path, false, 'PUT', body);
        return res && res.commit ? res.commit.sha : null;
      } catch (e) {
        if (e.status !== 409 && e.status !== 422) throw e;
        if (e.status === 422 && await gh.get(`${path}?ref=${BASE}`)) return null; // an earlier try got through
        if (attempt >= RETRY_MS.length) throw new Error('GitHub was busy; send again.');
        await wait(RETRY_MS[attempt]);
      }
    }
  }

  // cache: what the previous load returned ({ master, branches }), so unchanged branches cost nothing
  async function load(token, cache) {
    const gh = client(token);
    const list = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const part = await gh.get(`/repos/${REPO}/branches?per_page=100&page=${page}`);
      if (!part) throw new AccessError(`${REPO} cannot be read with this token.`);
      list.push(...part);
      if (part.length < 100) break;
    }
    const head = list.find((b) => b.name === BASE);
    if (!head) throw new Error(`${REPO} has no branch ${BASE}.`);
    const old = cache || { master: null, branches: [] };

    let master = old.master;
    if (!master || master.sha !== head.commit.sha) {
      const commits = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const part = await gh.get(`/repos/${REPO}/commits?sha=${head.commit.sha}&per_page=100&page=${page}`);
        if (!part) break;
        commits.push(...part.map(toCommit));
        if (part.length < 100) break;
      }
      master = { sha: head.commit.sha, backlog: await readBacklog(gh, head.commit.sha), commits: commits.reverse(),
        inbox: await listInbox(gh, head.commit.sha) };
    }

    // The branch release is compared with master; agent branches with release when it exists (they are made from it)
    const rel = list.find((b) => b.name === RELEASE);
    const branches = [];
    async function compare(b, baseSha, baseName, release) {
      const prev = old.branches.find((x) => x.name === b.name);
      if (prev && prev.sha === b.commit.sha && prev.base === baseSha) return prev;
      const cmp = await gh.get(`/repos/${REPO}/compare/${baseSha}...${b.commit.sha}`);
      const aheadBy = cmp ? cmp.ahead_by : 0;
      return {
        name: b.name, sha: b.commit.sha, base: baseSha, baseName, release, aheadBy,
        commits: cmp ? cmp.commits.map(toCommit) : [],
        backlog: aheadBy > 0 ? await readBacklog(gh, b.commit.sha) : null
      };
    }
    if (rel) branches.push(await compare(rel, master.sha, BASE, true));
    for (const b of list.filter((x) => AGENT_BRANCH.test(x.name))) {
      branches.push(await compare(b, rel ? rel.commit.sha : master.sha, rel ? RELEASE : BASE, false));
    }
    return { master, branches };
  }

  // BL-077: a sent idea can be read, changed or taken back while it waits in the inbox; once /refine took it, it is gone
  function unbase64(b64) {
    const bin = atob(String(b64 || '').replace(/\s/g, ''));
    return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  }
  async function readIdea(token, name) {
    const f = await client(token).get(`/repos/${REPO}/contents/${INBOX}/${name}?ref=${BASE}`);
    if (!f || !f.content) return null; // taken by /refine
    try { return { body: JSON.parse(unbase64(f.content)), sha: f.sha }; } catch (e) { return null; }
  }
  // 'saved' / 'deleted', or 'filed' when /refine took the file in the meantime: nothing is lost, it is filed as it was
  async function changeIdea(token, name, text) {
    const gh = client(token), path = `/repos/${REPO}/contents/${INBOX}/${name}`;
    for (let attempt = 0; ; attempt++) {
      const now = await readIdea(token, name);
      if (!now) return 'filed';
      const body = text === null
        ? { message: 'BL-000 Dashboard: idea taken back', sha: now.sha, branch: BASE }
        : { message: 'BL-000 Dashboard: idea changed', sha: now.sha, branch: BASE,
            content: base64(JSON.stringify({ ...now.body, text, edited: new Date().toISOString() }, null, 1) + '\n') };
      try {
        await gh.get(path, false, text === null ? 'DELETE' : 'PUT', body);
        return text === null ? 'deleted' : 'saved';
      } catch (e) {
        const busy = e.status === 409 || e.status === 422;
        if (!busy && !(e instanceof WriteError)) throw e;
        if (!(await readIdea(token, name))) return 'filed'; // /refine took it while we wrote
        if (!busy) throw e; // the token can only read
        if (attempt >= RETRY_MS.length) throw new Error('GitHub was busy; try again.');
        await wait(RETRY_MS[attempt]);
      }
    }
  }

  // BL-072, BL-085: /refine, /work and /release on GitHub Actions, each started only by the owner's press.
  // The token needs Actions: Read and write. Each workflow saves its report as a file on the
  // branch run-reports: a fine-grained token can read files, but no permission lets it read a run's annotations.
  const RUNS = { refine: 'refine.yml', work: 'work.yml', release: 'release.yml' };
  const REPORTS = 'run-reports';
  async function startRun(token, kind) {
    try {
      await client(token).get(`/repos/${REPO}/actions/workflows/${RUNS[kind]}/dispatches`, false, 'POST', { ref: BASE });
    } catch (e) {
      if (e instanceof WriteError) throw new WriteError('This token cannot start runs. On GitHub give it Actions: Read and write, then press again.');
      throw e;
    }
  }
  // The newest run, its job with the steps, and its report once it ended
  async function runState(token, kind) {
    const gh = client(token);
    const runs = await gh.get(`/repos/${REPO}/actions/workflows/${RUNS[kind]}/runs?per_page=1`);
    const run = runs && runs.workflow_runs && runs.workflow_runs[0];
    if (!run) return { run: null };
    const jobs = await gh.get(`/repos/${REPO}/actions/runs/${run.id}/jobs`);
    const job = jobs && jobs.jobs && jobs.jobs[0];
    let report = null;
    if (run.status === 'completed') { // a report that cannot be read never hides that the run ended
      try { report = await gh.get(`/repos/${REPO}/contents/${REPORTS}/${run.id}-${run.run_attempt || 1}.md?ref=${REPORTS}`, true); } catch (e) { report = null; }
    }
    return { run: { id: run.id, status: run.status, conclusion: run.conclusion, created: run.created_at, started: run.run_started_at, ended: run.status === 'completed' ? run.updated_at : null, url: run.html_url },
      steps: job ? (job.steps || []).map((x) => ({ name: x.name, status: x.status, conclusion: x.conclusion })) : [], report };
  }
  const startRefine = (token) => startRun(token, 'refine');
  const refineState = (token) => runState(token, 'refine');

  root.GitHub = { REPO, BASE, RELEASE, AuthError, AccessError, WriteError, checkToken, readJson, load, sendAction, startRun, runState, startRefine, refineState, readIdea, changeIdea };
})(window);
