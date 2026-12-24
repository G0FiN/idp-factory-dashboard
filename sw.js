/* factory-dashboard-v1.26.0 */
// Caches only the dashboard's own files, so it opens offline. GitHub answers are never cached here:
// requests to other origins are not touched, and the last data is kept by the page itself.
const CACHE = 'factory-dashboard-v1.26.0';
const FILES = ['./', './index.html', './styles.css?v=1.26.0', './model.js?v=1.26.0', './github.js?v=1.26.0', './metrics.js?v=1.26.0', './incidents.js?v=1.26.0', './database.js?v=1.26.0', './infrastructure.js?v=1.26.0', './app.js?v=1.26.0', './updates.js?v=1.26.0',
  './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png', './icon-maskable-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

// The network first, so a new version shows at once; the cache when offline
self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  const fromCache = () => caches.open(CACHE).then((c) => c.match(event.request, { ignoreSearch: event.request.mode === 'navigate' }));
  event.respondWith(fetch(event.request, { cache: 'no-cache' }).then(
    async (res) => (res.ok ? res : (await fromCache()) || res),
    async () => (await fromCache()) || Response.error()));
});
