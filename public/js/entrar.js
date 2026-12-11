/* Página do link de convite: guarda o WhatsApp de quem vai entrar e manda para o grupo */
(function () {
  'use strict';
  var f = document.getElementById('f');
  f.addEventListener('submit', function (e) {
    e.preventDefault();
    var btn = document.getElementById('go'), err = document.getElementById('err');
    err.textContent = ''; btn.disabled = true; btn.textContent = 'Abrindo o WhatsApp...';
    fetch('/api' + location.pathname, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: JSON.stringify({ name: document.getElementById('nm').value, phone: document.getElementById('ph').value }),
    }).then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (x) {
        if (!x.ok || !x.d.link) throw new Error(x.d.error || 'Não deu certo. Tente de novo.');
        location.href = x.d.link;
      })
      .catch(function (e2) { err.textContent = e2.message || 'Sem conexão.'; btn.disabled = false; btn.textContent = 'Entrar no grupo'; });
  });
})();
