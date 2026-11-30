const CACHE_NAME = 'drpos-shell-v6';
const FONT_CACHE_NAME = 'drpos-fonts-v1';

const PRECACHE_ASSETS = [
  '/',
  '/manifest.webmanifest',
  '/pwa-192x192.png',
  '/pwa-512x512.png',
  '/apple-touch-icon.png',
  '/assets/aistudio/Modern_DR-POS_Retail_Logo_d82ce2c2.png',
  '/assets/aistudio/khmervoice_Kore__1__359e4228.mp3',
];

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_ASSETS).catch(() => undefined))
      .catch(() => undefined)
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== CACHE_NAME && k !== FONT_CACHE_NAME)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function shouldBypass(url) {
  const path = url.pathname;
  // Never intercept API calls, Vite dev modules, or realtime Firebase/Firestore endpoints
  if (
    path.startsWith('/api/') ||
    path.startsWith('/@') ||
    path.startsWith('/src/') ||
    path.startsWith('/node_modules/') ||
    path.includes('hot-update')
  ) {
    return true;
  }
  const host = url.hostname;
  if (
    host.includes('firestore.googleapis.com') ||
    host.includes('firebaseio.com') ||
    host.includes('identitytoolkit.googleapis.com') ||
    host.includes('securetoken.googleapis.com') ||
    (host.includes('googleapis.com') && !host.includes('fonts.googleapis.com'))
  ) {
    return true;
  }
  return false;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  if (req.headers.has('range')) return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }

  if (shouldBypass(url)) return;

  // Stale-While-Revalidate for Google Fonts
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.open(FONT_CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        const networkPromise = fetch(req)
          .then((res) => {
            if (res && (res.ok || res.type === 'opaque')) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          })
          .catch(() => cached);
        return cached || networkPromise;
      })
    );
    return;
  }

  // Only cache same-origin app shell & static assets
  if (url.origin !== self.location.origin) return;

  // Cache-First for immutable Vite hashed bundles & static brand assets
  if (
    url.pathname.startsWith('/assets/') ||
    url.pathname === '/pwa-192x192.png' ||
    url.pathname === '/pwa-512x512.png' ||
    url.pathname === '/pwa-maskable-512x512.png' ||
    url.pathname === '/apple-touch-icon.png'
  ) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) return cached;
        const res = await fetch(req);
        if (res && res.ok) {
          cache.put(req, res.clone()).catch(() => {});
        }
        return res;
      })
    );
    return;
  }

  // Network-First with instant cache fallback for HTML navigation
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const networkRes = await fetch(req);
          if (networkRes && networkRes.ok) {
            cache.put(req, networkRes.clone()).catch(() => {});
          }
          return networkRes;
        } catch {
          const cached = (await cache.match(req)) || (await cache.match('/'));
          if (cached) return cached;
          throw new Error('Offline');
        }
      })
    );
  }
});

// Background Web Push handler (works even when mobile/tablet browser or app is completely closed)
self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const title =
    typeof payload.title === 'string' && payload.title.trim()
      ? payload.title.trim()
      : 'មានការបញ្ជាទិញថ្មី (DR-POS)';
  const body =
    typeof payload.body === 'string' && payload.body.trim()
      ? payload.body.trim()
      : 'សូមពិនិត្យការបញ្ជាទិញថ្មីនៅក្នុងប្រព័ន្ធ DR-POS។';
  const orderId = typeof payload.orderId === 'string' ? payload.orderId : '';
  const orderNumber = typeof payload.orderNumber === 'string' ? payload.orderNumber : '';
  const targetUrl =
    typeof payload.url === 'string' && payload.url.startsWith('/')
      ? payload.url
      : '/?openOrders=1&playOrderVoice=1';
  const tag =
    typeof payload.tag === 'string' && payload.tag.trim()
      ? payload.tag.trim()
      : `drpos-order-${orderId || Date.now()}`;

  const notificationData = {
    url: targetUrl,
    orderId,
    orderNumber,
    lang: payload.lang || 'kh',
    type: payload.type || 'NEW_ORDER',
  };

  const richOptions = {
    body,
    icon: '/pwa-192x192.png',
    badge: '/pwa-192x192.png',
    tag,
    renotify: true,
    requireInteraction: true,
    silent: false,
    vibrate: [300, 120, 300, 120, 400],
    timestamp: Date.now(),
    data: notificationData,
  };

  const crossPlatformOptions = {
    body,
    icon: '/pwa-192x192.png',
    tag,
    data: notificationData,
  };

  const workPromise = (async () => {
    let shown = false;
    try {
      await self.registration.showNotification(title, richOptions);
      shown = true;
    } catch {
      // Fallback without desktop/Android-only flags (e.g. iOS Safari WebKit)
    }

    if (!shown) {
      try {
        await self.registration.showNotification(title, crossPlatformOptions);
        shown = true;
      } catch {
        // Fallback to bare notification so Safari/WebKit never drops push permission
      }
    }

    if (!shown) {
      await self.registration.showNotification(title, { body }).catch(() => undefined);
    }

    try {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      for (const client of windowClients) {
        client.postMessage({
          type: 'DRPOS_NEW_ORDER_PUSH',
          payload: {
            orderId,
            orderNumber,
            lang: payload.lang || 'kh',
            pushType: payload.type || 'NEW_ORDER',
          },
        });
      }
    } catch {
      // No active clients when browser is completely closed (handled by OS push banner)
    }
  })();

  event.waitUntil(workPromise);
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const targetUrl =
    typeof data.url === 'string' && data.url.startsWith('/')
      ? data.url
      : '/?openOrders=1&playOrderVoice=1';

  const clickPromise = (async () => {
    const windowClients = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true,
    });

    for (const client of windowClients) {
      if ('focus' in client) {
        await client.focus().catch(() => {});
      }
      client.postMessage({
        type: 'DRPOS_PLAY_ORDER_VOICE',
        payload: {
          orderId: data.orderId || '',
          orderNumber: data.orderNumber || '',
          openOrders: true,
        },
      });
      return;
    }

    if (self.clients.openWindow) {
      await self.clients.openWindow(targetUrl).catch(() => undefined);
    }
  })();

  event.waitUntil(clickPromise);
});
