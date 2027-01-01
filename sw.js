/* sw.js — offline cache so the app installs & runs without internet */
const CACHE = 'screensnipbd-v7';
const ASSETS = [
  './', './index.html', './manifest.json',
  './css/style.css',
  './js/core.js', './js/region.js', './js/snip.js', './js/rec.js', './js/main.js',
  './icons/icon-192.png', './icons/icon-512.png'
];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => clients.claim())
  );
});

self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request).then(hit =>
      hit ||
      fetch(e.request).then(res => {
        if (res.ok && e.request.url.startsWith('http') && !/\.(exe|zip|msi|dmg)$/i.test(e.request.url)) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      }).catch(() => hit)
    )
  );
});
