/* App instalável (celular e PC) + notificações do ADM.
   - Registra o service worker (necessário para instalar e para notificações).
   - Nas páginas com <body data-app-bar>, mostra uma faixa com "Instalar app"
     e, para o ADM (data-push), "Ativar notificações". */
(function () {
  'use strict';
  const ua = navigator.userAgent;
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/.test(ua);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  let deferred = null;
  let reg = null;

  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).then((r) => { reg = r; }).catch(() => {});
  }

  // ---------- Som de alerta (quando o app/site está aberto) ----------
  const alertAudio = new Audio('/audio/alerta.mp3');
  alertAudio.preload = 'auto';
  alertAudio.volume = 1;
  let unlocked = false;
  // celular só deixa tocar som depois de um toque na página: "destrava" no primeiro toque
  const unlock = () => {
    if (unlocked) return;
    unlocked = true;
    alertAudio.muted = true;
    const p = alertAudio.play();
    if (p && p.then) p.then(() => { alertAudio.pause(); alertAudio.currentTime = 0; alertAudio.muted = false; }).catch(() => { alertAudio.muted = false; unlocked = false; });
  };
  ['touchend', 'click', 'keydown'].forEach((ev) => document.addEventListener(ev, unlock, { capture: true, passive: true }));
  let lastAlert = 0;
  function alertSound() {
    if (Date.now() - lastAlert < 1500) return; // não repete em cima
    lastAlert = Date.now();
    try { alertAudio.currentTime = 0; const p = alertAudio.play(); if (p && p.catch) p.catch(() => {}); } catch (e) {}
    if (navigator.vibrate) navigator.vibrate([300, 120, 300, 120, 600]);
  }
  window.MetasAlert = alertSound;
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      if (!e.data || e.data.type !== 'metas-push') return;
      alertSound();
      const d = e.data.payload || {};
      if (window.App) App.toast(`🔔 ${d.title || 'Novidade'}${d.body ? ' · ' + d.body : ''}`, 'ok');
      document.dispatchEvent(new CustomEvent('metas:push', { detail: d }));
    });
  }
  addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; paint(); });
  addEventListener('appinstalled', () => { deferred = null; paint(); if (window.App) App.toast('App instalado! Procure o ícone GR na tela.', 'ok'); });

  const b64ToBytes = (s) => {
    const pad = '='.repeat((4 - (s.length % 4)) % 4);
    const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  };

  function iosSteps(extra) {
    App.modal(`<h2>Instalar no iPhone</h2>
      ${extra ? `<p class="muted">${extra}</p>` : ''}
      <ol class="steps">
        <li>Abra o site no <b>Safari</b>.</li>
        <li>Toque no botão <b>Compartilhar</b> <span class="ico-share" aria-hidden="true">⬆︎</span> embaixo da tela.</li>
        <li>Role e toque em <b>Adicionar à Tela de Início</b>.</li>
        <li>Toque em <b>Adicionar</b>. O ícone GR aparece na sua tela.</li>
        <li>Abra o app pelo ícone GR${extra ? ' e toque em <b>Ativar notificações</b> de novo' : ''}.</li>
      </ol>
      <div class="foot"><button class="btn btn-gold" data-close>Entendi</button></div>`);
  }
  function genericSteps() {
    App.modal(`<h2>Instalar o app</h2>
      <ol class="steps">
        ${isAndroid
          ? '<li>No <b>Chrome</b>, toque nos <b>3 pontinhos ⋮</b> no canto de cima.</li><li>Toque em <b>Instalar app</b> ou <b>Adicionar à tela inicial</b>.</li>'
          : '<li>No <b>Chrome</b> ou <b>Edge</b> do computador, clique no ícone de instalar <b>⊕</b> no fim da barra de endereço.</li><li>Ou abra o menu <b>⋮</b> e clique em <b>Instalar Metas GR</b>.</li>'}
        <li>Confirme em <b>Instalar</b>. O ícone GR aparece no aparelho.</li>
      </ol>
      <div class="foot"><button class="btn btn-gold" data-close>Entendi</button></div>`);
  }

  async function install() {
    if (deferred) {
      deferred.prompt();
      try { await deferred.userChoice; } catch (e) {}
      deferred = null; paint();
      return;
    }
    if (isIOS) iosSteps(); else genericSteps();
  }

  window.MetasInstall = install;

  async function currentSub() {
    if (!pushSupported()) return null;
    const r = reg || (await navigator.serviceWorker.getRegistration('/'));
    return r ? r.pushManager.getSubscription() : null;
  }

  async function enablePush() {
    if (isIOS && !standalone()) return iosSteps('No iPhone, as notificações só funcionam com o app instalado na tela de início (iOS 16.4 ou mais novo).');
    if (!pushSupported()) return App.modal('<h2>Notificações</h2><p class="muted">Este navegador não aceita notificações. Use o Chrome (Android ou PC), o Edge, ou o app instalado no iPhone.</p><div class="foot"><button class="btn btn-gold" data-close>Ok</button></div>');
    if (Notification.permission === 'denied') {
      return App.modal(`<h2>Notificações bloqueadas</h2><p class="muted">As notificações deste site foram bloqueadas no aparelho. Para liberar:</p>
        <ol class="steps">${isIOS ? '<li>Abra <b>Ajustes</b> do iPhone, depois <b>Notificações</b>.</li><li>Toque em <b>Metas GR</b> e ligue <b>Permitir Notificações</b>.</li>'
          : '<li>Toque no <b>cadeado</b> ao lado do endereço do site (ou nas configurações do app).</li><li>Em <b>Notificações</b>, escolha <b>Permitir</b>.</li>'}
        <li>Volte aqui e toque em <b>Ativar notificações</b>.</li></ol><div class="foot"><button class="btn btn-gold" data-close>Ok</button></div>`);
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') { App.toast('Você não permitiu as notificações.', 'err'); return; }
    try {
      const r = reg || (await navigator.serviceWorker.ready);
      const { publicKey } = await App.api('/api/push/key');
      let sub = await r.pushManager.getSubscription();
      if (!sub) sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(publicKey) });
      await App.api('/api/push/subscribe', { method: 'POST', body: { subscription: sub.toJSON() } });
      await App.api('/api/push/test', { method: 'POST' });
      App.toast('Notificações ativadas! Mandei uma de teste.', 'ok');
    } catch (e) {
      App.toast('Não deu para ativar: ' + (e.message || e), 'err');
    }
    paint();
  }

  async function pushMenu() {
    App.modal(`<h2>Notificações ativadas</h2>
      <p class="muted">${location.pathname.startsWith('/admin') ? 'Este aparelho recebe um aviso sempre que uma participante enviar um perfil para avaliação.' : 'Este aparelho recebe um aviso quando seus perfis forem aprovados ou reprovados.'}</p>
      <div class="foot"><button class="btn btn-ghost" data-off>Desativar neste aparelho</button><button class="btn btn-gold" data-test>Enviar teste</button></div>`, {
      onOpen: (m, close) => {
        m.querySelector('[data-test]').addEventListener('click', async () => {
          await App.api('/api/push/test', { method: 'POST' }).catch(() => {});
          App.toast('Teste enviado. Deve chegar em alguns segundos.', 'ok'); close();
        });
        m.querySelector('[data-off]').addEventListener('click', async () => {
          const sub = await currentSub();
          if (sub) { await App.api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {}); await sub.unsubscribe().catch(() => {}); }
          App.toast('Notificações desativadas neste aparelho.'); close(); paint();
        });
      },
    });
  }

  let bar = null;
  async function paint() {
    if (!bar) return;
    const btnI = bar.querySelector('[data-install]'), btnN = bar.querySelector('[data-notif]');
    const showInstall = !standalone();
    btnI.hidden = !showInstall;
    if (btnN) {
      const sub = await currentSub().catch(() => null);
      const on = !!sub && pushSupported() && Notification.permission === 'granted';
      btnN.classList.toggle('on', on);
      btnN.innerHTML = on ? '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg> Notificações ativadas' : '<svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg> Ativar notificações';
      btnN.dataset.on = on ? '1' : '';
    }
    bar.hidden = btnI.hidden && !btnN;
  }

  document.addEventListener('DOMContentLoaded', () => {
    const body = document.body;
    if (!body.hasAttribute('data-app-bar')) return;
    bar = document.createElement('div');
    bar.className = 'app-bar';
    bar.innerHTML = `<button type="button" class="btn btn-ghost btn-sm" data-install><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M5 21h14"/></svg> Instalar app</button>
      ${body.hasAttribute('data-push') ? '<button type="button" class="btn btn-gold btn-sm" data-notif><svg class="i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg> Ativar notificações</button>' : ''}`;
    const tabs = document.querySelector('.tabs');
    if (tabs) tabs.after(bar); else body.prepend(bar);
    bar.querySelector('[data-install]').addEventListener('click', install);
    const n = bar.querySelector('[data-notif]');
    if (n) n.addEventListener('click', () => (n.dataset.on ? pushMenu() : enablePush()));
    paint();
  });
})();
