/*
 * ProSmart Smart Home Analyzer - service worker.
 *
 * What it does:
 *  - keeps the app shell so the analyzer opens on a weak site connection,
 *  - never lets a deploy leave him on a stale bundle,
 *  - never touches the analysis API.
 *
 * Rules:
 *  - Only GET requests are considered. POST /api/analyze-drawing goes straight to the Worker,
 *    uncached, every time.
 *  - Navigations are network-first, so a new deploy is picked up on the next open; the cached
 *    shell is only used when the network fails.
 *  - Hashed build assets (/assets/...) never change under the same name, so they are cache-first.
 *    After each successful navigation the cache is pruned to the assets the current index.html
 *    actually references, which is what stops old bundles piling up and being served.
 */

const CACHE = 'prosmart-shell-v1';
const SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon-180.png',
];

self.addEventListener('install', event => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // One 404 must not fail the whole install, so each file is added on its own.
      await Promise.all(
        SHELL.map(url =>
          cache.add(new Request(url, { cache: 'reload' })).catch(() => undefined)
        )
      );
    })()
  );
  // No skipWaiting here on purpose: a waiting worker is only promoted when the page asks, so a
  // deploy never swaps the running bundle out from under an open session.
});

self.addEventListener('activate', event => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter(key => key.startsWith('prosmart-shell') && key !== CACHE).map(key => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', event => {
  const data = event.data;
  if (data === 'SKIP_WAITING' || (data && data.type === 'SKIP_WAITING')) {
    self.skipWaiting();
  }
});

/** Keeps only the assets the freshly loaded page actually uses. */
async function pruneToCurrentBuild(html) {
  const wanted = new Set();
  const pattern = /(?:src|href)="(\/assets\/[^"]+)"/g;
  let match;
  while ((match = pattern.exec(html)) !== null) wanted.add(match[1]);
  if (wanted.size === 0) return;
  const cache = await caches.open(CACHE);
  const requests = await cache.keys();
  await Promise.all(
    requests
      .map(request => new URL(request.url).pathname)
      .filter(path => path.startsWith('/assets/') && !wanted.has(path))
      .map(path => cache.delete(path))
  );
}

self.addEventListener('fetch', event => {
  const request = event.request;

  // Never intercept anything that is not a plain page/asset read: the analysis API is a POST.
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  const isNavigation =
    request.mode === 'navigate' || (request.headers.get('accept') || '').includes('text/html');

  if (isNavigation) {
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh && fresh.ok) {
            const cache = await caches.open(CACHE);
            const copy = fresh.clone();
            const html = await copy.text();
            await cache.put('/index.html', new Response(html, { headers: { 'content-type': 'text/html' } }));
            await pruneToCurrentBuild(html);
          }
          return fresh;
        } catch {
          const cache = await caches.open(CACHE);
          const cached = (await cache.match('/index.html')) || (await cache.match('/'));
          return cached || Response.error();
        }
      })()
    );
    return;
  }

  const cacheable =
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest';

  if (!cacheable) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match(request);
      if (hit) return hit;
      const fresh = await fetch(request);
      if (fresh && fresh.ok) await cache.put(request, fresh.clone());
      return fresh;
    })()
  );
});
