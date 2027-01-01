// Opens without a connection: the app's files are kept here, and photos are read from this device.
const CACHE = 'gib-362d1a36ee', ART = 'gib-art-7493feb40b', FILES = ["./", "food/foods.json", "food/zxing.js", "fonts/0e30e3ce623e.woff2", "fonts/2c3f0ee790a0.woff2", "fonts/38b864b7401a.woff2", "fonts/86895ed84694.woff2", "fonts/c16be2353c16.woff2", "fonts/ed03b77952e1.woff2", "fonts/f0b25b313825.woff2", "fonts/f40c616efb0f.woff2", "fonts/f63fdf1c21e2.woff2", "icons/app-180.png", "icons/app-192.png", "icons/app-512.png", "icons/t1.webp", "icons/t10.webp", "icons/t11.webp", "icons/t12.webp", "icons/t13.webp", "icons/t14.webp", "icons/t15.webp", "icons/t16.webp", "icons/t17.webp", "icons/t18.webp", "icons/t19.webp", "icons/t2.webp", "icons/t20.webp", "icons/t21.webp", "icons/t22.webp", "icons/t23.webp", "icons/t24.webp", "icons/t25.webp", "icons/t26.webp", "icons/t27.webp", "icons/t28.webp", "icons/t29.webp", "icons/t3.webp", "icons/t30.webp", "icons/t31.webp", "icons/t32.webp", "icons/t4.webp", "icons/t5.webp", "icons/t6.webp", "icons/t7.webp", "icons/t8.webp", "icons/t9.webp", "manifest.webmanifest", "p1.html", "p10.html", "p11.html", "p12.html", "p13.html", "p14.html", "p15.html", "p16.html", "p17.html", "p18.html", "p19.html", "p2.html", "p20.html", "p21.html", "p22.html", "p23.html", "p24.html", "p25.html", "p26.html", "p27.html", "p28.html", "p29.html", "p3.html", "p30.html", "p31.html", "p32.html", "p4.html", "p5.html", "p6.html", "p7.html", "p8.html", "p9.html", "qr.js", "shim.js", "sync.js"];
self.addEventListener('install', e => e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('gib-') && k !== CACHE && k !== ART).map(k => caches.delete(k)))).then(() => self.clients.claim())));
const photo = id => new Promise(ok => {
  const miss = () => ok(new Response('', { status: 404 })), r = indexedDB.open('giborizia', 1);
  r.onupgradeneeded = () => r.transaction.abort();
  r.onerror = miss;
  r.onsuccess = () => {
    const q = r.result.transaction('blobs').objectStore('blobs').get(id);
    q.onerror = () => { r.result.close(); miss(); };
    q.onsuccess = () => { r.result.close(); q.result ? ok(new Response(q.result.buf, { headers: { 'Content-Type': q.result.type } })) : miss(); };
  };
});
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  const p = u.pathname.split('/_blob/')[1];
  if (p) { e.respondWith(photo(p)); return; }
  if (u.pathname.includes('/art/home/')) return;
  if (u.pathname.includes('/art/')) {
    e.respondWith(caches.open(ART).then(c => c.match(e.request).then(r => r || fetch(e.request).then(n => { if (n.ok) c.put(e.request, n.clone()); return n; }))));
    return;
  }
  e.respondWith(caches.open(CACHE).then(c => c.match(e.request.mode === 'navigate' && !/\/p\d+\.html$/.test(u.pathname) ? './' : e.request, { ignoreSearch: true })).then(r => r || fetch(e.request)));
});
