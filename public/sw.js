/* Service worker do Metas GR: deixa o site instalável, abre uma tela simples sem internet
   e mostra as notificações de perfis novos para avaliar. */
const CACHE = 'metas-gr-v10';
const SHELL = ['/offline.html', '/css/style.css?v=10', '/img/logo-gr.png', '/img/icon-192.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});
// Sempre busca da internet (dados sempre atualizados). Sem internet, mostra a tela offline.
self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  e.respondWith(fetch(e.request).catch(() => caches.match('/offline.html')));
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  const title = d.title || 'Metas GR';
  e.waitUntil(self.registration.showNotification(title, {
    body: d.body || 'Tem novidade no painel.',
    icon: '/img/icon-192.png',
    badge: '/img/badge-96.png',
    tag: d.tag || 'metas-gr',
    renotify: true,
    data: { url: d.url || '/admin' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/admin';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (new URL(c.url).pathname.startsWith('/admin') && 'focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); }
    }
    return self.clients.openWindow(url);
  }));
});
