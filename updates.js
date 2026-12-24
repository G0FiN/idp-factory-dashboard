/* factory-dashboard-v1.26.0 */
// BL-090: a new version of the dashboard, offered like in IDP Tracker (its updates.js, BL-010). Loaded last.
// The page is loaded again only by a press on Update.
(() => {
  'use strict';
  const running = new URL(document.currentScript.src).searchParams.get('v'); // the ?v= of this very file
  const CHECK_EVERY = 30 * 60 * 1000;
  const FOCUS_PAUSE = 5 * 60 * 1000;
  const CHECK_LIMIT = 8000;
  const INSTALL_LIMIT = 10000;
  const NO_CONNECTION = 'No connection. Try again later.';
  const NO_ANSWER = 'Could not check. Try again later.';
  const el = (id) => document.getElementById(id);

  // Versions are x.y.z. Only a higher one is an update: a lower one is a stale copy somewhere on the way.
  const isNewer = (version) => {
    const [a, b] = [version, running].map((v) => v.split('.').map(Number));
    const i = a.findIndex((n, k) => n !== b[k]);
    return i >= 0 && a[i] > b[i];
  };

  // The published version, never a stored copy: { version } or { problem }, a text for the owner
  async function publishedVersion() {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), CHECK_LIMIT);
    try {
      const res = await fetch(`index.html?check=${Date.now()}`, { cache: 'no-store', signal: abort.signal });
      const found = (await res.text()).match(/updates\.js\?v=(\d+\.\d+\.\d+)"/);
      return res.ok && found ? { version: found[1] } : { problem: NO_ANSWER };
    } catch (e) {
      return { problem: NO_CONNECTION };
    } finally {
      clearTimeout(timer);
    }
  }

  // Until the new service worker has stored its files and taken over. Without it the page still loads
  // the new version from the network, so a failure here simply moves on.
  async function newWorkerReady() {
    try {
      const reg = await navigator.serviceWorker.getRegistration();
      await reg.update();
      const worker = reg.installing || reg.waiting;
      if (!worker) return;
      await new Promise((resolve) => {
        const done = () => { if (['activated', 'redundant'].includes(worker.state)) resolve(); };
        worker.addEventListener('statechange', done);
        done();
      });
    } catch (e) { /* no service worker here */ }
  }

  async function update(btn, message) {
    btn.disabled = true;
    message.textContent = 'Updating\u2026';
    const { version, problem } = await publishedVersion();
    if (version && isNewer(version)) {
      await Promise.race([newWorkerReady(), new Promise((resolve) => setTimeout(resolve, INSTALL_LIMIT))]);
      window.dispatchEvent(new Event('dashboard-update')); // app.js keeps what is typed but not sent
      location.reload();
      return;
    }
    message.textContent = problem || NO_ANSWER;
    btn.disabled = false;
  }

  // The bar: only for a version that came out while the dashboard is open
  const bar = el('update-bar'), barText = el('update-bar-text');
  let dismissed = '';
  const showBar = (on) => {
    bar.classList.toggle('show', on);
    document.body.classList.toggle('has-update-bar', on);
    barText.textContent = on ? 'New version available' : '';
  };
  let lastCheck = navigator.onLine ? Date.now() : 0; // a start online has just loaded the newest files
  let checking = false;
  async function backgroundCheck(pause) {
    if (checking || document.hidden || bar.classList.contains('show') || Date.now() - lastCheck < pause) return;
    checking = true;
    const { version, problem } = await publishedVersion();
    checking = false;
    if (problem === NO_CONNECTION) return; // not counted: the network is often not ready right after waking up
    lastCheck = Date.now();
    if (version && isNewer(version) && version !== dismissed) { bar.dataset.version = version; showBar(true); }
  }
  const onReturn = () => backgroundCheck(FOCUS_PAUSE);
  document.addEventListener('visibilitychange', onReturn);
  window.addEventListener('focus', onReturn);
  window.addEventListener('online', onReturn);
  setInterval(() => backgroundCheck(0), CHECK_EVERY);
  el('refresh').addEventListener('click', () => backgroundCheck(0));
  el('update-bar-btn').addEventListener('click', (e) => update(e.currentTarget, barText));
  el('update-bar-dismiss').addEventListener('click', () => { dismissed = bar.dataset.version; showBar(false); });

  // Settings
  const result = el('update-result'), checkBtn = el('update-check'), installBtn = el('update-install');
  checkBtn.addEventListener('click', async () => {
    checkBtn.disabled = true;
    result.textContent = 'Checking\u2026';
    const { version, problem } = await publishedVersion();
    checkBtn.disabled = false;
    const offer = Boolean(version) && isNewer(version);
    checkBtn.hidden = offer; installBtn.hidden = !offer;
    result.textContent = offer ? `Version ${version} is available.` : problem || 'You have the latest version.';
    if ([document.body, checkBtn].includes(document.activeElement)) (offer ? installBtn : checkBtn).focus(); // the pressed button was disabled or is gone
  });
  installBtn.addEventListener('click', () => update(installBtn, result));
  el('settings-btn').addEventListener('click', () => {
    if (installBtn.disabled) return; // an update is on its way
    result.textContent = ''; checkBtn.hidden = false; installBtn.hidden = true;
  });
})();
