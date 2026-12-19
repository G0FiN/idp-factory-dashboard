/* factory-dashboard-v1.0.0 */
// Reads idp-tracker through the GitHub API with the owner's token. Never sends the token anywhere else.
// Content for one commit never changes, so everything is kept by commit: a refresh costs one request
// (the list of branches) plus only what is new.
(function (root) {
  'use strict';

  const API = 'https://api.github.com';
  const REPO = 'G0FiN/idp-tracker'; // changes together with BL-028 (the source repository is renamed)
  const BASE = 'master';
  const AGENT_BRANCH = /^claude\//;
  const BACKLOG = 'docs/backlog/backlog.json';
  const MAX_PAGES = 10;

  class AuthError extends Error {}
  class AccessError extends Error {}

  function client(token) {
    async function get(path, raw) {
      let res;
      try {
        res = await fetch(API + path, {
          cache: 'no-store',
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
      if (res.status === 404) return null;
      if (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0') {
        throw new Error('GitHub request limit reached; trying again later.');
      }
      if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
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

  const toCommit = (c) => ({ sha: c.sha, date: (c.commit.committer || c.commit.author).date, message: c.commit.message });

  async function readBacklog(gh, sha) {
    const text = await gh.get(`/repos/${REPO}/contents/${BACKLOG}?ref=${sha}`, true);
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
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
      master = { sha: head.commit.sha, backlog: await readBacklog(gh, head.commit.sha), commits: commits.reverse() };
    }

    const branches = [];
    for (const b of list.filter((x) => AGENT_BRANCH.test(x.name))) {
      const prev = old.branches.find((x) => x.name === b.name);
      if (prev && prev.sha === b.commit.sha && prev.base === master.sha) { branches.push(prev); continue; }
      const cmp = await gh.get(`/repos/${REPO}/compare/${master.sha}...${b.commit.sha}`);
      const aheadBy = cmp ? cmp.ahead_by : 0;
      branches.push({
        name: b.name, sha: b.commit.sha, base: master.sha, aheadBy,
        commits: cmp ? cmp.commits.map(toCommit) : [],
        backlog: aheadBy > 0 ? await readBacklog(gh, b.commit.sha) : null
      });
    }
    return { master, branches };
  }

  root.GitHub = { REPO, BASE, AuthError, AccessError, checkToken, load };
})(window);
