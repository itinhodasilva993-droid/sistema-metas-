/* Painel da participante: avisa dentro do site quando perfis enviados foram
   aprovados ou reprovados desde a última visita (e confere a cada 1 minuto). */
(function () {
  'use strict';
  const KEY = 'metas-updates-since';
  const getSince = () => { try { return parseInt(localStorage.getItem(KEY), 10) || 0; } catch (e) { return 0; } };
  const setSince = (v) => { try { localStorage.setItem(KEY, String(v)); } catch (e) {} };

  function render(items) {
    const { esc } = window.App;
    let card = document.getElementById('updates-card');
    if (!card) {
      card = document.createElement('div');
      card.id = 'updates-card';
      card.className = 'card updates-card';
      const view = document.getElementById('view-inicio');
      const head = view && view.querySelector('.page-head');
      if (head) head.after(card); else if (view) view.prepend(card); else return;
    }
    const ok = items.filter((i) => i.status === 'approved').length, bad = items.length - ok;
    card.innerHTML = `<div class="updates-head"><h3>🔔 Novidades nos seus perfis</h3><button class="btn btn-ghost btn-sm" data-dismiss>Ok, vi</button></div>
      <p class="muted">${ok ? `<b class="ok-t">${ok} aprovado${ok > 1 ? 's' : ''}</b>` : ''}${ok && bad ? ' e ' : ''}${bad ? `<b class="bad-t">${bad} reprovado${bad > 1 ? 's' : ''}</b>` : ''}</p>
      <ul class="updates-list">${items.slice(0, 8).map((i) => `<li class="${i.status}">${i.status === 'approved' ? '✅' : '❌'} <b>@${esc(i.handle)}</b> ${i.status === 'approved' ? 'foi aprovado' : 'foi reprovado'}${i.note ? ` <span class="muted">· ${esc(i.note)}</span>` : ''}</li>`).join('')}</ul>
      ${items.length > 8 ? `<p class="muted">e mais ${items.length - 8}...</p>` : ''}`;
    card.querySelector('[data-dismiss]').addEventListener('click', () => card.remove());
  }

  async function check(first) {
    const since = getSince();
    try {
      const d = await window.App.api('/api/member/updates?since=' + since);
      if (!since) { setSince(d.now); return; } // primeira visita: começa a contar daqui
      setSince(d.now);
      if (!d.items.length) return;
      render(d.items);
      if (!first && window.MetasAlert) window.MetasAlert();
      const ok = d.items.filter((i) => i.status === 'approved').length, bad = d.items.length - ok;
      window.App.toast(ok && !bad ? `✅ ${ok} perfil(is) aprovado(s)!` : !ok ? `❌ ${bad} perfil(is) reprovado(s)` : `✅ ${ok} aprovado(s) e ❌ ${bad} reprovado(s)`, ok ? 'ok' : 'err');
      if (!first) document.dispatchEvent(new CustomEvent('metas:updates'));
    } catch (e) { /* silencioso */ }
  }

  document.addEventListener('DOMContentLoaded', () => {
    setTimeout(() => check(true), 800);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) check(false); });
    document.addEventListener('metas:push', () => setTimeout(() => check(true), 500));
    setInterval(() => { if (!document.hidden) check(false); }, 30000);
  });
})();
