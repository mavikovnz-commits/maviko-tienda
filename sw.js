const CACHE_NAME = 'maviko-cache-v40';
const ASSETS_TO_CACHE = [
  '/',
  '/tailwind.min.css',
  '/styles.css',
  '/app.js',
  '/manifest.json',
  '/maviko-monogram.svg',
  '/icon-192.png',
  '/icon-512.png',
  '/icon-maskable-512.png',
  '/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return Promise.allSettled(
        ASSETS_TO_CACHE.map((url) => cache.add(url))
      );
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

function shouldCacheResponse(response) {
  if (!response || !response.ok || response.redirected || response.type !== 'basic') return false;
  const cc = (response.headers.get('Cache-Control') || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private')) return false;
  return true;
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  // Regla 9.6: NUNCA cachear endpoints /api/*, vistas compartibles /p/*, panel privado /admin ni respuestas privadas/autenticadas
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/p/') || url.pathname === '/admin' || url.pathname.startsWith('/admin.')) return;
  if (event.request.headers && event.request.headers.get('Authorization')) return;

  // Para imágenes estáticas locales: Stale-While-Revalidate
  if (/\.(png|jpg|jpeg|webp|avif|svg|ico)$/i.test(url.pathname)) {
    event.respondWith(
      caches.match(event.request).then((cached) => {
        const networkFetch = fetch(event.request)
          .then((response) => {
            if (shouldCacheResponse(response)) {
              const clone = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, clone));
            }
            return response;
          })
          .catch(() => cached);
        return cached || networkFetch;
      })
    );
    return;
  }

  // Para HTML, JS, CSS y manifest: Network-First con respaldo en caché
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (shouldCacheResponse(networkResponse)) {
          const responseClone = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            cache.put(event.request, responseClone);
          });
        }
        return networkResponse;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') return caches.match('/');
          return cached;
        })
      )
  );
});
