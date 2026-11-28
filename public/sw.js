// Bump on every release so phones drop the old copy
const CACHE_NAME = 'jasin-svm-v8';
const ASSETS = [
  '/',
  '/index.html',
  '/manifest.json',
  '/src/main.js',
  '/src/index.css'
];
// On a weak line, fall back to the saved copy instead of waiting for the network
const NETWORK_WAIT_MS = 4000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      // A new version takes over at once, so a fix reaches the phone on the next open
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((cacheNames) => Promise.all(
        cacheNames
          .filter((cacheName) => cacheName !== CACHE_NAME)
          .map((cacheName) => caches.delete(cacheName))
      ))
      .then(() => self.clients.claim())
  );
});

// Network first: the app gets the newest files when there is a line,
// and the saved copy when there is none or it is too slow
const networkFirst = async (request) => {
  const cache = await caches.open(CACHE_NAME);
  const network = fetch(request).then((response) => {
    if (response.ok) cache.put(request, response.clone());
    return response;
  });
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS, null));

  const first = await Promise.race([network.catch(() => null), timeout]);
  if (first) return first;

  const cached = await cache.match(request)
    || (request.mode === 'navigate' ? await cache.match('/index.html') : undefined);
  return cached || network;
};

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // API calls and photos always go to the server, so the app never shows stale records
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/v1/') || url.pathname.startsWith('/storage/')) return;

  event.respondWith(networkFirst(request));
});
