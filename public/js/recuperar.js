/* Tela de recuperação do acesso ADM (usa o SETUP_TOKEN do servidor). */
(function () {
  'use strict';
  const { api, esc } = window.App;
  const $ = (id) => document.getElementById(id);
  const err = $('err');
  const showErr = (m) => { err.textContent = m; err.classList.add('show'); };
  const s1 = $('step1'), s2 = $('step2');
  let token = '';

  api('/api/recover/state', { allow401: true }).then((s) => {
    if (!s.enabled) { $('off').style.display = 'block'; s1.classList.add('hide'); }
  }).catch(() => {});

  s1.addEventListener('submit', async (e) => {
    e.preventDefault(); err.classList.remove('show');
    const b = $('btn'); b.disabled = true; b.textContent = 'Verificando...';
    try {
      token = s1.elements.token.value.trim();
      const r = await api('/api/recover/check', { method: 'POST', allow401: true, body: { token } });
      if (!r.admins.length) throw new Error('Nenhuma conta ADM encontrada. Use a tela /setup.');
      $('username').innerHTML = r.admins.map((a) => `<option value="${esc(a.username)}">${esc(a.username)} (${esc(a.name)})</option>`).join('');
      s1.classList.add('hide'); s2.classList.remove('hide');
      s2.elements.password.focus();
    } catch (ex) { showErr(ex.message); }
    b.disabled = false; b.textContent = 'Continuar';
  });

  s2.addEventListener('submit', async (e) => {
    e.preventDefault(); err.classList.remove('show');
    if (s2.elements.password.value !== s2.elements.password2.value) return showErr('As senhas não conferem.');
    const b = $('btn2'); b.disabled = true; b.textContent = 'Salvando...';
    try {
      const r = await api('/api/recover/reset', { method: 'POST', allow401: true, body: { token, username: s2.elements.username.value, password: s2.elements.password.value } });
      location.href = r.redirect;
    } catch (ex) { showErr(ex.message); b.disabled = false; b.textContent = 'Salvar nova senha e entrar'; }
  });
})();
