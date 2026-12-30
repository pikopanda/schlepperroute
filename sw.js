// App-Dateien und schon angesehene Kartenausschnitte bleiben bei Funklöchern verfügbar.
// Routen und Beschränkungen werden bewusst nie zwischengespeichert.
const APP = 'app-v12', TILES = 'tiles-v1', MAX_TILES = 1500;
const FILES = ['./', 'index.html', 'css/app.css', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/symbol.svg', 'sammler/quellen.js',
  ...['app', 'routing', 'profile', 'restrictions', 'rules', 'sevas', 'closures', 'corrections', 'coverage', 'geo', 'exports', 'nav'].map((f) => `js/${f}.js`)];

self.addEventListener('install', (e) => e.waitUntil(caches.open(APP).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => ![APP, TILES].includes(k)).map((k) => caches.delete(k)))).then(() => self.clients.claim())));

async function networkFirst(req) {
  const cache = await caches.open(APP);
  try {
    const res = await fetch(req, { cache: 'no-cache' }); // neue Fassungen sofort übernehmen
    if (res.ok) cache.put(req, res.clone());
    return res;
  } catch (err) {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    throw err;
  }
}
async function cacheFirst(req) {
  const cache = await caches.open(TILES);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok) {
    cache.put(req, res.clone());
    if (Math.random() < 0.02) cache.keys().then((keys) => keys.slice(0, Math.max(0, keys.length - MAX_TILES)).forEach((k) => cache.delete(k)));
  }
  return res;
}
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  const url = new URL(e.request.url);
  if (url.origin === location.origin) e.respondWith(networkFirst(e.request));
  else if (url.hostname === 'tiles.openfreemap.org' || url.hostname === 'unpkg.com') e.respondWith(cacheFirst(e.request));
});
