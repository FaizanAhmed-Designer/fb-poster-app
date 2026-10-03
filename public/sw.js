// Deliberately a passthrough worker with no caching. This project busts the
// browser cache with ?v= query bumps, so any cache here would serve a stale
// shell — the exact bug the version bumps exist to prevent.
//
// The fetch handler exists because Chromium requires one before it offers
// "Install". It returns early for everything that must stay native — the
// /api/ responses and the /uploads/ video range requests below — because a
// worker in the middle of those can break seeking and streaming.
self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/uploads/')) return;
  if (event.request.method !== 'GET') return;
  event.respondWith(fetch(event.request));
});
