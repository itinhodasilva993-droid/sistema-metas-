/* Tela de login: abertura animada (GR desenhado → cor → zoom), abas, mostrar senha,
   validação dos campos e animações de entrada/erro/sucesso. */
(function () {
  'use strict';
  const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const M = () => window.Motion;

  // ---------- Abertura (uma vez por sessão) ----------
  let seen = false;
  try { seen = sessionStorage.getItem('metas-intro') === '1'; } catch (e) {}
  const intro = $('#intro');
  const playIntro = !seen && !reduce && intro;
  if (!playIntro && intro) intro.remove();
  else document.documentElement.classList.add('has-intro');

  let ending = false;
  function endIntro(fast) {
    if (!intro || ending) return;
    ending = true;
    try { sessionStorage.setItem('metas-intro', '1'); } catch (e) {}
    document.documentElement.classList.remove('has-intro');
    const m = M();
    if (m && !fast) {
      m.animate($('.intro-logo', intro), { scale: [1, 14], opacity: [1, 0] }, { duration: 0.75, ease: [0.7, 0, 0.84, 0] });
      m.animate($$('.intro-name, .intro-tag, .intro-skip', intro), { opacity: 0 }, { duration: 0.25 });
      m.animate(intro, { opacity: [1, 0] }, { duration: 0.45, delay: 0.4 }).then(() => intro.remove());
    } else intro.remove();
    entrance(fast ? 0 : 0.35);
  }

  async function runIntro() {
    const m = M();
    if (!m) return endIntro(true);
    // espera a fonte do GR (no máximo 0,8 s)
    try { await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]); } catch (e) {}
    const gr = $('.intro-gr', intro);
    let len = 900;
    try { len = Math.ceil(gr.getComputedTextLength() * 3.2) || 900; } catch (e) {}
    gr.style.strokeDasharray = len; gr.style.strokeDashoffset = len;
    intro.classList.add('go');
    // traço sendo desenhado (Web Animations: funciona em SVG no iPhone e no Android)
    try { await gr.animate([{ strokeDashoffset: len }, { strokeDashoffset: 0 }], { duration: 1200, easing: 'ease-in-out', fill: 'forwards' }).finished; } catch (e) {}
    if (ending) return;
    gr.animate([{ fillOpacity: 0 }, { fillOpacity: 1 }], { duration: 500, fill: 'forwards' });
    await m.animate($('.intro-logo', intro), { scale: [0.96, 1.04, 1] }, { duration: 0.6 });
    if (ending) return;
    m.animate($('.intro-name', intro), { opacity: [0, 1], y: [14, 0] }, { duration: 0.5 });
    await m.animate($('.intro-tag', intro), { opacity: [0, 1], y: [10, 0] }, { duration: 0.5, delay: 0.15 });
    await new Promise((r) => setTimeout(r, 650));
    endIntro(false);
  }

  // ---------- Entrada da tela ----------
  let entered = false;
  function entrance(delay) {
    if (entered) return; entered = true;
    const m = M();
    const items = [$('.lx-brand'), $('.lx-title'), $('.lx-sub')];
    const sheet = $('.lx-sheet');
    if (!m || reduce) { document.documentElement.classList.add('motion-off'); return; }
    items.concat(sheet).forEach((e) => { if (e) e.style.animation = 'none'; });
    m.animate(items, { opacity: [0, 1], y: [24, 0], filter: ['blur(8px)', 'blur(0px)'] }, { delay: m.stagger(0.12, { startDelay: delay }), duration: 0.7, ease: [0.22, 1, 0.36, 1] });
    m.animate(sheet, { opacity: [0, 1], y: [120, 0] }, { type: 'spring', stiffness: 120, damping: 18, delay: delay + 0.3 });
    m.animate($$('.lx-sheet > *'), { opacity: [0, 1], y: [16, 0] }, { delay: m.stagger(0.06, { startDelay: delay + 0.5 }), duration: 0.45 });
  }

  document.addEventListener('DOMContentLoaded', () => {
    // abas
    const pill = $('.lx-seg-pill');
    const segs = $$('.lx-seg [data-seg]');
    function seg(name) {
      segs.forEach((b, i) => {
        const on = b.dataset.seg === name;
        b.classList.toggle('active', on); b.setAttribute('aria-selected', on);
        if (on && pill) pill.style.transform = `translateX(${i * 100}%)`;
      });
      $$('.lx-pane').forEach((p) => { p.hidden = p.dataset.pane !== name; });
      const shown = $(`.lx-pane[data-pane="${name}"]`);
      if (M() && !reduce && shown) M().animate(shown, { opacity: [0, 1], x: [name === 'ajuda' ? 30 : -30, 0] }, { duration: 0.35 });
    }
    segs.forEach((b) => b.addEventListener('click', () => seg(b.dataset.seg)));
    document.addEventListener('click', (e) => { const g = e.target.closest('[data-seg-go]'); if (g) { e.preventDefault(); seg(g.dataset.segGo); } });

    // mostrar/ocultar senha
    const eye = $('.lx-eye'), pw = $('#password');
    if (eye) eye.addEventListener('click', () => {
      const show = pw.type === 'password';
      pw.type = show ? 'text' : 'password';
      eye.classList.toggle('on', show); eye.setAttribute('aria-label', show ? 'Ocultar senha' : 'Mostrar senha');
      pw.focus();
    });

    // aviso de Caps Lock (no PC é a causa mais comum de "senha errada")
    const caps = $('.lx-caps');
    if (caps && pw) ['keydown', 'keyup'].forEach((ev) => pw.addEventListener(ev, (e) => {
      if (e.getModifierState) caps.hidden = !e.getModifierState('CapsLock');
    }));
    if (caps && pw) pw.addEventListener('blur', () => { caps.hidden = true; });

    // validação: campos vazios ficam vermelhos com aviso embaixo
    const form = $('#login-form');
    const fields = [$('#username'), $('#password')];
    const mark = (inp, bad) => inp.closest('.lx-field').classList.toggle('bad', bad);
    fields.forEach((inp) => inp.addEventListener('input', () => mark(inp, false)));
    document.addEventListener('submit', (e) => {
      if (e.target !== form) return;
      let ok = true;
      fields.forEach((inp) => { const bad = !inp.value.trim(); mark(inp, bad); if (bad) ok = false; });
      if (!ok) {
        e.preventDefault(); e.stopImmediatePropagation();
        if (window.onLoginError) window.onLoginError();
        (fields.find((f) => !f.value.trim()) || fields[0]).focus();
      }
    }, true);

    // instalar app
    $$('[data-install-app]').forEach((b) => b.addEventListener('click', () => (window.MetasInstall ? window.MetasInstall() : null)));

    // botão: efeito ao passar/pressionar
    const m = M(), btn = $('#btn');
    if (m && btn && !reduce) {
      const spring = { type: 'spring', stiffness: 260, damping: 18 };
      m.hover(btn, (el) => { m.animate(el, { scale: 1.02 }, spring); return () => m.animate(el, { scale: 1 }, spring); });
      m.press(btn, (el) => { m.animate(el, { scale: 0.96 }, { duration: 0.1 }); return () => m.animate(el, { scale: 1 }, spring); });
    }

    // ganchos usados pelo auth.js
    const sheet = $('.lx-sheet');
    window.onLoginError = () => { if (M() && !reduce) M().animate(sheet, { x: [0, -14, 12, -9, 7, -3, 0] }, { duration: 0.5 }); };
    window.onLoginSuccess = () => new Promise((resolve) => {
      if (!M() || reduce) return resolve();
      const flash = document.createElement('div'); flash.className = 'gold-flash'; document.body.appendChild(flash);
      M().animate(sheet, { y: [0, 40], opacity: [1, 0], scale: [1, 0.96] }, { duration: 0.45, ease: 'easeIn' });
      M().animate('.lx-top', { y: [0, -30], opacity: [1, 0] }, { duration: 0.45, ease: 'easeIn' });
      M().animate(flash, { opacity: [0, 0.9, 1] }, { duration: 0.55, delay: 0.15 }).then(resolve);
      setTimeout(resolve, 900);
    });

    if (playIntro) {
      $('.intro-skip', intro).addEventListener('click', () => endIntro(false));
      intro.addEventListener('click', (e) => { if (e.target === intro) endIntro(false); });
      runIntro();
    } else entrance(0.1);
  });
})();
