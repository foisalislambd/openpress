/* OpenPress public-site service worker.
 *
 * Strategy:
 * - /admin, /api and logout URLs: network only, NEVER cached.
 * - Static assets (/_next/static, images, fonts, css/js): cache-first.
 * - Page navigations: network-first, falling back to the cached page and
 *   finally to the precached /offline page.
 * Bump VERSION when this file's caching behaviour changes.
 */
const VERSION = 'v1';
const STATIC_CACHE = `openpress-static-${VERSION}`;
const PAGE_CACHE = `openpress-pages-${VERSION}`;
const PRECACHE = ['/offline', '/openpress-icon-192.png', '/openpress-icon-512.png', '/favicon.ico'];
const STATIC_EXT = /\.(?:css|js|mjs|woff2?|ttf|otf|png|jpe?g|gif|webp|avif|svg|ico)$/i;

function isNeverCache(url) {
  return (
    url.pathname === '/admin' ||
    url.pathname.startsWith('/admin/') ||
    url.pathname === '/api' ||
    url.pathname.startsWith('/api/') ||
    url.pathname.includes('logout')
  );
}

function isStaticAsset(url) {
  return url.pathname.startsWith('/_next/static/') || STATIC_EXT.test(url.pathname);
}

function isCacheable(response) {
  if (!response || !response.ok || response.type === 'opaque') return false;
  const control = response.headers.get('cache-control') || '';
  return !/no-store|private/i.test(control);
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(STATIC_CACHE)
      .then((cache) =>
        // Precache individually: one missing asset must not fail install.
        Promise.allSettled(PRECACHE.map((path) => cache.add(path))),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name !== STATIC_CACHE && name !== PAGE_CACHE)
          .map((name) => caches.delete(name)),
      );
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable().catch(() => {});
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isNeverCache(url)) return; // network only

  if (request.mode === 'navigate') {
    event.respondWith(
      (async () => {
        try {
          const preload = await event.preloadResponse;
          const response = preload || (await fetch(request));
          if (isCacheable(response)) {
            const cache = await caches.open(PAGE_CACHE);
            cache.put(request, response.clone());
          }
          return response;
        } catch {
          const cached = await caches.match(request, { ignoreSearch: false });
          if (cached) return cached;
          const offline = await caches.match('/offline');
          if (offline) return offline;
          return new Response('Offline', {
            status: 503,
            headers: { 'Content-Type': 'text/plain' },
          });
        }
      })(),
    );
    return;
  }

  if (isStaticAsset(url)) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        const response = await fetch(request);
        if (isCacheable(response)) {
          const cache = await caches.open(STATIC_CACHE);
          cache.put(request, response.clone());
        }
        return response;
      })(),
    );
  }
  // Everything else (RSC payloads, feeds, uploads metadata): network only,
  // so client navigation and content always see fresh data when online.
});
