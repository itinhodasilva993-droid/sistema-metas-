/* Service worker do Metas GR: deixa o site instalável, abre uma tela simples sem internet
   e mostra as notificações de perfis novos para avaliar. */
const CACHE = 'metas-gr-v40';
const SHELL = ['/offline.html', '/css/style.css?v=20', '/img/logo-gr.png', '/img/icon-192.png'];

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
  e.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body: typeof d.body === 'string' ? d.body : 'Tem novidade no painel.', // body vazio = só o título
      icon: '/img/icon-192.png',
      badge: '/img/badge-96.png',
      tag: (d.tag || 'metas-gr') + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7), // cada aviso aparece e toca separado
      renotify: true,
      silent: false,
      requireInteraction: true, // no PC fica na tela até clicar
      vibrate: [300, 120, 300, 120, 600],
      data: { url: d.url || '/admin' },
    }),
    // se o app estiver aberto, avisa a página para tocar o som de alerta
    self.clients.matchAll({ type: 'window', includeUncontrolled: true })
      .then((list) => list.forEach((c) => c.postMessage({ type: 'metas-push', payload: d }))),
  ]));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || '/admin';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    // reaproveita a janela já aberta da mesma área (/admin para o ADM, /painel para a participante)
    const area = '/' + (new URL(url, self.location.origin).pathname.split('/')[1] || '');
    for (const c of list) {
      if (new URL(c.url).pathname.startsWith(area) && 'focus' in c) { c.navigate(url).catch(() => {}); return c.focus(); }
    }
    return self.clients.openWindow(url);
  }));
});
