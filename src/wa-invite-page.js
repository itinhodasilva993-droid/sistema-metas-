'use strict';
// Página pública do link de convite de cada pessoa (/entrar/<pessoa>/<grupo>).
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

module.exports = function invitePage({ person, name }) {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#060608">
<meta name="robots" content="noindex">
<title>Entrar no grupo ${esc(name)}</title>
<link rel="icon" href="/img/favicon.png" type="image/png">
<style>
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(circle at 50% 0,#1b1609,#060608 60%);color:#eee;font:16px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:20px}
  .card{width:100%;max-width:400px;background:#0e0e11;border:1px solid rgba(212,175,55,.35);border-radius:18px;padding:28px 24px;box-shadow:0 20px 60px rgba(0,0,0,.5)}
  img{width:64px;height:64px;display:block;margin:0 auto 14px}
  h1{font-size:21px;margin:0 0 6px;text-align:center;color:#e7c766}
  p{margin:0 0 18px;text-align:center;color:#aaa;font-size:14px}
  label{display:block;font-size:13px;color:#bbb;margin:12px 0 6px}
  input{width:100%;padding:13px 14px;border-radius:12px;border:1px solid #333;background:#16161a;color:#fff;font-size:16px}
  input:focus{outline:none;border-color:#d4af37}
  button{width:100%;margin-top:18px;padding:14px;border:0;border-radius:12px;background:linear-gradient(135deg,#f1d27a,#b8901f);color:#1a1405;font-weight:700;font-size:16px;cursor:pointer}
  button:disabled{opacity:.6}
  .err{color:#ff7b7b;font-size:14px;margin-top:10px;min-height:20px;text-align:center}
  .by{margin-top:16px;font-size:12px;color:#777;text-align:center}
</style>
</head>
<body>
<form class="card" id="f" autocomplete="on">
  <img src="/img/logo-gr.png" alt="">
  <h1>${esc(name)}</h1>
  <p>Digite seu WhatsApp para entrar no grupo.</p>
  <label for="nm">Seu nome</label>
  <input id="nm" name="name" maxlength="60" autocomplete="name" placeholder="Seu nome">
  <label for="ph">Seu WhatsApp (com DDD)</label>
  <input id="ph" name="phone" inputmode="tel" autocomplete="tel" placeholder="19 99999-9999" required>
  <button id="go">Entrar no grupo</button>
  <div class="err" id="err"></div>
  <div class="by">Convite de ${esc(person.name)}</div>
</form>
<script src="/js/entrar.js?v=44"></script>
</body>
</html>`;
};
