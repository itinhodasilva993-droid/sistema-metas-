/* Materiais GR: biblioteca pública de fotos e vídeos por pasta.
   Ver e baixar não pede login. Adicionar, editar e apagar só para o ADM
   (mesmo login do Sistema Agência GR, no Supabase). */
{
const SB = 'https://gnhfbprknituwgtwfzxu.supabase.co';
const KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImduaGZicHJrbml0dXdndHdmenh1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYwOTg4ODcsImV4cCI6MjExMTY3NDg4N30.QGOVHKN1ryJ-bbY0BHCtPd2UaNWZdah1p8mi9UkJHkM';
const BUCKET = 'materiais';
const LOGO = document.querySelector('.brand img').getAttribute('src');

const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ico = (d) => `<svg class="i" viewBox="0 0 24 24">${d}</svg>`;
const I = {
  dl: ico('<path d="M12 3v12M7 10l5 5 5-5M5 21h14"/>'),
  copy: ico('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  play: '<svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  link: ico('<path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1"/>'),
  file: ico('<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6"/>'),
  plus: ico('<path d="M12 5v14M5 12h14"/>'),
  back: ico('<path d="m15 18-6-6 6-6"/>'),
  go: ico('<path d="M5 12h14M13 6l6 6-6 6"/>'),
  edit: ico('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  del: ico('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>'),
};

let ideias = [], filtroI = 'todas';
let cats = [], items = [], demo = false, filtro = 'tudo', busca = '';
let sess = null; // {access_token, refresh_token, expires_at, nome}
let lbList = [], lbIdx = 0;

/* ---------- utilidades ---------- */
function toast(m, err) { const t = $('#toast'); t.textContent = m; t.className = err ? 'err' : ''; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => (t.style.display = 'none'), 3500); }
const store = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }, set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} } };
const pub = (p) => `${SB}/storage/v1/object/public/${BUCKET}/${p.split('/').map(encodeURIComponent).join('/')}`;
const urlOf = (it) => (it.arquivo_path ? pub(it.arquivo_path) : it.url_externa && /^https:\/\//i.test(it.url_externa) ? it.url_externa : '');
const nomeArq = (it) => { const ext = (it.arquivo_path || '').split('.').pop(); return (it.titulo || 'material').replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-') + (it.arquivo_path && ext ? '.' + ext : ''); };
const dlOf = (it) => (it.arquivo_path ? pub(it.arquivo_path) + '?download=' + encodeURIComponent(nomeArq(it)) : urlOf(it));
const plural = (n, s, p) => `${n} ${n === 1 ? s : p}`;
const ofCat = (id) => items.filter((i) => i.categoria_id === id);
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

async function api(path, opt = {}) {
  const tok = opt.auth ? await token() : null;
  const r = await fetch(SB + path, {
    method: opt.method || 'GET',
    headers: { apikey: KEY, Authorization: 'Bearer ' + (tok || KEY), ...(opt.body && !(opt.body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}), Prefer: 'return=representation', ...(opt.headers || {}) },
    body: opt.body && !(opt.body instanceof Blob) ? JSON.stringify(opt.body) : opt.body,
  });
  const txt = await r.text(); let data = null; try { data = txt ? JSON.parse(txt) : null; } catch (e) { data = txt; }
  if (!r.ok) throw new Error(traduz(data && (data.msg || data.message || data.error_description || data.error) || r.status));
  return data;
}
function traduz(m) {
  m = String(m);
  if (/Invalid login/i.test(m)) return 'Usuário ou senha incorretos.';
  if (/Email not confirmed/i.test(m)) return 'Confirme seu e-mail antes de entrar.';
  if (/row-level security|permission|Unauthorized|403/i.test(m)) return 'Só o administrador pode mudar os materiais.';
  if (/JWT|expired|invalid claim/i.test(m)) return 'Sua sessão expirou. Saia e entre de novo na área do ADM.';
  if (/maximum allowed size|Payload too large|413/i.test(m)) return 'Arquivo grande demais para o limite do armazenamento. Use "Adicionar link" com o arquivo no Google Drive.';
  return m;
}

/* ---------- login da equipe ---------- */
async function token() {
  if (!sess) throw new Error('Entre na área do ADM primeiro.');
  if (Date.now() / 1000 > sess.expires_at - 60) {
    try {
      const r = await fetch(SB + '/auth/v1/token?grant_type=refresh_token', { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: sess.refresh_token }) });
      const d = await r.json(); if (!r.ok) throw new Error();
      sess = { ...sess, access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Math.floor(Date.now() / 1000) + d.expires_in }; store.set('mgr_sess', sess);
    } catch (e) { sair(); throw new Error('Sua sessão expirou. Entre de novo.'); }
  }
  return sess.access_token;
}
async function entrar(email, senha) {
  if (!email.includes('@')) {
    const e = await api('/rest/v1/rpc/materiais_email_login', { method: 'POST', body: { p_usuario: email } });
    if (!e) throw new Error('Usuário ou senha incorretos.');
    email = e;
  }
  const r = await fetch(SB + '/auth/v1/token?grant_type=password', { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: senha }) });
  const d = await r.json(); if (!r.ok) throw new Error(traduz(d.error_description || d.msg || d.error));
  sess = { access_token: d.access_token, refresh_token: d.refresh_token, expires_at: Math.floor(Date.now() / 1000) + d.expires_in };
  const eq = await api('/rest/v1/equipe?select=nome,funcao,ativo&id=eq.' + encodeURIComponent(d.user.id), { auth: true });
  if (!eq || !eq[0] || !eq[0].ativo || eq[0].funcao !== 'admin') { sess = null; throw new Error('Só o administrador da Agência GR pode adicionar materiais. Para pegar os materiais não precisa entrar.'); }
  sess.nome = eq[0].nome; store.set('mgr_sess', sess);
}
function sair() { sess = null; store.set('mgr_sess', null); modo(); render(); }
function modo() { const ts = $('#trocaSenha'); if (ts) ts.style.display = sess ? '' : 'none'; const m = $('#modo'); m.style.display = sess ? 'inline-block' : 'none'; m.textContent = sess ? 'Modo ADM' : ''; $('#equipeBtn').textContent = sess ? 'Sair do modo ADM' : 'Área do ADM'; }

/* ---------- dados ---------- */
async function carregar() {
  try {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 8000);
    const h = { apikey: KEY, Authorization: 'Bearer ' + KEY };
    const [c, m, d] = await Promise.all([
      fetch(SB + '/rest/v1/materiais_categorias?select=*&order=ordem.asc,criado_em.asc', { headers: h, signal: ctl.signal }).then((r) => { if (!r.ok) throw 0; return r.json(); }),
      fetch(SB + '/rest/v1/materiais?select=*&order=ordem.asc,criado_em.desc', { headers: h, signal: ctl.signal }).then((r) => { if (!r.ok) throw 0; return r.json(); }),
      fetch(SB + '/rest/v1/materiais_ideias?select=*&order=ordem.asc,criado_em.asc', { headers: h, signal: ctl.signal }).then((r) => { if (!r.ok) throw 0; return r.json(); }),
    ]);
    clearTimeout(tm); cats = c; items = m; ideias = d; demo = false;
  } catch (e) { usarExemplo(); }
}
function usarExemplo() {
  demo = true;
  cats = ['Count Master', 'Subway', 'Helix', 'Bubble'].map((n, k) => ({ id: 'd' + (k + 1), nome: 'Materiais ' + n, descricao: 'Fotos e vídeos para postar sobre o ' + n + '.' }));
  ideias = [
    { id: 'i1', titulo: 'Primeira vez jogando', formato: 'Reels', texto: 'Grave a sua reação real jogando pela primeira vez.\nGancho na tela: "Testei esse jogo pela primeira vez e olha no que deu"', legenda: 'Testei pela primeira vez e não consegui parar 😂 Link na bio #publi' },
    { id: 'i2', titulo: 'Desafio para os seguidores', formato: 'Reels + Stories', texto: 'Mostre a sua pontuação no final e desafie quem está assistindo.\nGancho: "Duvido você passar disso"', legenda: 'Duvido você bater meu recorde 👀 #publi' },
    { id: 'i3', titulo: 'Enquete nos Stories', formato: 'Stories', texto: 'Story 1: vídeo curto do jogo.\nStory 2: enquete "Você jogaria?".\nStory 3: figurinha de link.' },
  ];
  const t = ['foto', 'video', 'foto', 'video', 'foto', 'foto'];
  items = [];
  cats.forEach((c, ci) => t.slice(0, 6 - ci).forEach((tipo, i) => items.push({ id: c.id + i, categoria_id: c.id, titulo: (tipo === 'foto' ? 'Foto ' : 'Vídeo ') + (i + 1), tipo, legenda: i % 2 ? '' : 'Bora jogar? Link na bio 🔥 #publi', demo: true })));
}

/* ---------- capas ---------- */
const capa = () => `<div class="cv"><img src="${esc(LOGO)}" alt=""></div>`;
function coverHTML(c) {
  if (c.capa_path) return `<img src="${esc(pub(c.capa_path))}" alt="" loading="lazy">`;
  const l = ofCat(c.id);
  const f = l.find((i) => i.tipo === 'foto' && i.arquivo_path); if (f) return `<img src="${esc(urlOf(f))}" alt="" loading="lazy">`;
  const v = l.find((i) => i.tipo === 'video' && i.arquivo_path); if (v && v.thumb_path) return `<img src="${esc(pub(v.thumb_path))}" alt="" loading="lazy">`; if (v) return `<video src="${esc(urlOf(v))}#t=0.5" preload="metadata" muted playsinline></video>`;
  return capa();
}
function thumbHTML(it) {
  const u = urlOf(it);
  if (it.tipo === 'foto' && u) return `<img src="${esc(u)}" alt="" loading="lazy">`;
  if (it.tipo === 'video' && it.thumb_path) return `<img src="${esc(pub(it.thumb_path))}" alt="" loading="lazy">`;
  if (it.tipo === 'video' && u) return `<video src="${esc(u)}#t=0.5" preload="metadata" muted playsinline></video>`;
  return capa();
}

/* ---------- telas ---------- */
const view = $('#view');
function render() {
  const h = location.hash.slice(1);
  $('#hero').style.display = h.startsWith('pasta-') || h === 'ideias' ? 'none' : '';
  $('#tI').classList.toggle('on', h === 'ideias'); $('#tM').classList.toggle('on', h !== 'ideias');
  if (h === 'ideias') return verIdeias();
  if (h.startsWith('pasta-') && cats.some((c) => 'pasta-' + c.id === h)) return pasta(cats.find((c) => 'pasta-' + c.id === h));
  home();
}

function topo() {
  $('#nP').textContent = cats.length;
  $('#nF').textContent = items.filter((i) => i.tipo === 'foto').length;
  $('#nV').textContent = items.filter((i) => i.tipo === 'video').length;
  const vis = items.filter((i) => (i.tipo === 'foto' || i.tipo === 'video') && urlOf(i)).slice(0, 3);
  $('#stack').innerHTML = [0, 1, 2].map((k) => `<div class="ph">${vis[k] ? thumbHTML(vis[k]) : capa()}</div>`).join('');
}

function home() {
  topo();
  const q = norm(busca);
  const adm = sess && !demo ? `<button class="btn p" data-a="novaPasta">${I.plus} Nova pasta</button>` : '';
  const aviso = demo ? '<p class="note">Exemplo de como fica. Os seus materiais aparecem aqui assim que o ADM subir as fotos e os vídeos.</p>' : '';
  if (q) {
    const cs = cats.filter((c) => norm(c.nome + ' ' + c.descricao).includes(q));
    const is = items.filter((i) => norm(i.titulo + ' ' + i.legenda).includes(q));
    view.innerHTML = `<div class="bar"><h2>Resultado para “${esc(busca)}”</h2></div>
      ${cs.length ? `<div class="grid" style="margin-bottom:26px">${cs.map(tile).join('')}</div>` : ''}
      ${is.length ? `<div class="mgrid">${is.map(card).join('')}</div>` : ''}
      ${!cs.length && !is.length ? '<div class="empty"><h3>Nada encontrado</h3>Tente outra palavra.</div>' : ''}`;
    lbList = is.filter((i) => i.tipo === 'foto' || i.tipo === 'video');
    return;
  }
  view.innerHTML = `<div class="bar"><h2 class="gt">Pastas de materiais</h2>${adm}</div>${aviso}
    ${cats.length ? `<div class="grid">${cats.map(tile).join('')}</div>`
      : `<div class="empty"><h3>Nenhuma pasta ainda</h3>${sess ? 'Clique em “Nova pasta” para criar a primeira, por exemplo “Count Master” ou “Stories prontos”.' : 'Os materiais vão aparecer aqui em breve.'}</div>`}`;
}
function tile(c) {
  const l = ofCat(c.id), f = l.filter((i) => i.tipo === 'foto').length, v = l.filter((i) => i.tipo === 'video').length, o = l.length - f - v;
  return `<a class="tile" href="#pasta-${esc(c.id)}"><div class="cover">${coverHTML(c)}</div><span class="go">${I.go}</span>
    <div class="meta"><h3>${esc(c.nome)}</h3><div class="cnt">${f ? `<span>${plural(f, 'foto', 'fotos')}</span>` : ''}${v ? `<span>${plural(v, 'vídeo', 'vídeos')}</span>` : ''}${o ? `<span>${plural(o, 'link ou arquivo', 'links e arquivos')}</span>` : ''}${!l.length ? '<span>Vazia</span>' : ''}</div></div></a>`;
}
function card(it) {
  const u = urlOf(it), midia = it.tipo === 'foto' || it.tipo === 'video';
  const topoCard = midia
    ? `<button class="th" data-v="${esc(it.id)}" aria-label="Ver ${esc(it.titulo)}">${thumbHTML(it)}${it.tipo === 'video' ? `<span class="pl"><span>${I.play}</span></span>` : ''}<span class="tag">${it.tipo === 'foto' ? 'Foto' : 'Vídeo'}</span></button>`
    : `<a class="lk" href="${esc(u || '#')}" target="_blank" rel="noopener"><div>${it.tipo === 'link' ? I.link : I.file}<div>${it.tipo === 'link' ? 'Abrir link' : 'Arquivo'}</div></div></a>`;
  const baixar = it.demo ? `<button class="btn p s" data-demo>${I.dl} Baixar</button>`
    : u ? `<a class="btn p s" href="${esc(it.tipo === 'link' ? u : dlOf(it))}" target="_blank" rel="noopener">${it.tipo === 'link' ? I.link + ' Abrir' : I.dl + ' Baixar'}</a>` : '';
  const adm = sess && !demo ? `<div class="adm"><button class="btn s" data-a="editItem" data-id="${esc(it.id)}">${I.edit} Editar</button><button class="btn s x" data-a="delItem" data-id="${esc(it.id)}">${I.del} Apagar</button></div>` : '';
  return `<div class="it">${topoCard}<div class="bd"><b>${esc(it.titulo)}</b>${it.legenda ? `<div class="lg">${esc(it.legenda)}</div>` : ''}
    <div class="ac">${baixar}${it.legenda ? `<button class="btn s" data-copy="${esc(it.id)}">${I.copy} Legenda</button>` : ''}</div></div>${adm}</div>`;
}

function pasta(c) {
  const l = ofCat(c.id);
  const f = l.filter((i) => i.tipo === 'foto').length, v = l.filter((i) => i.tipo === 'video').length;
  const lista = l.filter((i) => filtro === 'tudo' || (filtro === 'outros' ? !['foto', 'video'].includes(i.tipo) : i.tipo === filtro));
  lbList = lista.filter((i) => i.tipo === 'foto' || i.tipo === 'video');
  const chips = [['tudo', 'Tudo (' + l.length + ')'], ['foto', 'Fotos (' + f + ')'], ['video', 'Vídeos (' + v + ')']];
  if (l.length - f - v) chips.push(['outros', 'Links e arquivos (' + (l.length - f - v) + ')']);
  const adm = sess && !demo ? `<div class="chips" style="margin-top:14px"><button class="btn p s" data-a="subir">${I.plus} Adicionar fotos e vídeos</button><button class="btn s" data-a="novoLink">${I.link} Adicionar link</button><button class="btn s" data-a="editPasta">${I.edit} Editar pasta</button><button class="btn s x" data-a="delPasta">${I.del} Apagar pasta</button></div>` : '';
  view.innerHTML = `<a class="btn s back" href="#">${I.back} Todas as pastas</a>
    <div class="phead"><div class="cover">${coverHTML(c)}</div><div><h2 class="gt">${esc(c.nome)}</h2>${c.descricao ? `<p>${esc(c.descricao)}</p>` : ''}<div class="chips" style="margin-top:14px"><a class="btn s" href="#ideias" data-ip="${esc(c.id)}">Ideias de postagem ${I.go}</a></div>${adm}</div></div>
    ${demo ? '<p class="note">Exemplo de como fica.</p>' : ''}
    <div class="bar"><div class="chips">${chips.map(([k, t]) => `<button class="chip${filtro === k ? ' on' : ''}" data-f="${k}">${t}</button>`).join('')}</div></div>
    ${lista.length ? `<div class="mgrid">${lista.map(card).join('')}</div>` : `<div class="empty"><h3>Pasta vazia</h3>${sess ? 'Clique em “Adicionar fotos e vídeos”.' : 'Os materiais desta pasta vão aparecer aqui.'}</div>`}`;
  window.scrollTo({ top: 0 });
}
const pastaAtual = () => cats.find((c) => 'pasta-' + c.id === location.hash.slice(1));

/* ---------- ideias de postagem ---------- */
function verIdeias() {
  const usadas = cats.filter((c) => ideias.some((i) => i.categoria_id === c.id));
  const chips = [['todas', 'Todas (' + ideias.length + ')'], ...(usadas.length ? [['geral', 'Para qualquer jogo']] : []), ...usadas.map((c) => [c.id, c.nome.replace(/^Materiais\s+/i, '')])];
  if (!chips.some(([k]) => k === filtroI)) filtroI = 'todas';
  const lista = ideias.filter((i) => filtroI === 'todas' || (filtroI === 'geral' ? !i.categoria_id : i.categoria_id === filtroI));
  lbList = lista.filter((i) => i.midia_path).map(midiaIdeia);
  const adm = sess && !demo ? `<button class="btn p" data-a="novaIdeia">${I.plus} Nova ideia</button>` : '';
  view.innerHTML = `<div class="bar"><h2 class="gt">Ideias de postagem</h2>${adm}</div>
    <p class="note" style="margin-top:-6px">Ideias de Reels e Stories para usar com os materiais. Copie a ideia ou só a legenda pronta.</p>
    ${chips.length > 1 ? `<div class="chips" style="margin-bottom:20px">${chips.map(([k, n]) => `<button class="chip${filtroI === k ? ' on' : ''}" data-a="filtroI" data-v2="${esc(k)}">${esc(n)}</button>`).join('')}</div>` : ''}
    ${lista.length ? `<div class="ideias">${lista.map(ideiaCard).join('')}</div>` : `<div class="empty"><h3>Nenhuma ideia aqui ainda</h3>${sess ? 'Clique em “Nova ideia”.' : 'As ideias vão aparecer aqui em breve.'}</div>`}`;
  window.scrollTo({ top: 0 });
}
const midiaIdeia = (i) => ({ id: 'm' + i.id, titulo: i.titulo, tipo: i.midia_tipo || 'foto', arquivo_path: i.midia_path, thumb_path: i.thumb_path, legenda: i.legenda });
function ideiaCard(i) {
  const c = cats.find((x) => x.id === i.categoria_id), m = i.midia_path ? midiaIdeia(i) : null;
  return `<div class="idea">${m ? `<div class="it" style="border:0;background:none"><button class="th" style="border-radius:14px;overflow:hidden" data-v="${esc(m.id)}" aria-label="Ver exemplo">${thumbHTML(m)}${m.tipo === 'video' ? `<span class="pl"><span>${I.play}</span></span>` : ''}<span class="tag">Exemplo</span></button></div>` : ''}<div class="tp">${i.formato ? `<span>${esc(i.formato)}</span>` : ''}<span>${c ? esc(c.nome.replace(/^Materiais\s+/i, '')) : 'Qualquer jogo'}</span></div>
    <h3>${esc(i.titulo)}</h3><div class="tx">${esc(i.texto)}</div>
    ${i.legenda ? `<div class="lgb"><small>Legenda pronta</small>${esc(i.legenda)}</div>` : ''}
    <div class="chips"><button class="btn p s" data-copy="${esc(i.id)}" data-k="tudo">${I.copy} Copiar ideia</button>${i.legenda ? `<button class="btn s" data-copy="${esc(i.id)}">${I.copy} Copiar legenda</button>` : ''}${c ? `<a class="btn s" href="#pasta-${esc(c.id)}">Ver materiais</a>` : ''}${m ? `<a class="btn s" href="${esc(dlOf(m))}" target="_blank" rel="noopener">${I.dl} Baixar exemplo</a>` : ''}</div>
    ${sess && !demo ? `<div class="chips"><button class="btn s" data-a="editIdeia" data-id="${esc(i.id)}">${I.edit} Editar</button><button class="btn s x" data-a="delIdeia" data-id="${esc(i.id)}">${I.del} Apagar</button></div>` : ''}</div>`;
}
function ideiaDlg(i) {
  dlg(`<h2 class="gt">${i ? 'Editar ideia' : 'Nova ideia'}</h2><form>${campo('titulo', 'Título da ideia', i?.titulo, 'text', 'required maxlength="120" placeholder="Ex.: Desafio para os seguidores"')}
    ${campo('formato', 'Formato (opcional)', i?.formato, 'text', 'maxlength="40" placeholder="Reels, Stories, Carrossel…"')}
    <label>Jogo<select name="cat"><option value="">Qualquer jogo</option>${cats.map((c) => `<option value="${esc(c.id)}"${c.id === i?.categoria_id ? ' selected' : ''}>${esc(c.nome)}</option>`).join('')}</select></label>
    <label>Como fazer<textarea name="texto" rows="6" required>${esc(i?.texto)}</textarea></label>
    <label>Foto ou vídeo de exemplo (opcional)<input name="midia" type="file" accept="image/*,video/*"></label>
    ${i?.midia_path ? '<label style="display:flex;gap:8px;align-items:center"><input type="checkbox" name="tirar" style="width:auto;min-height:0"> Tirar a foto ou vídeo atual</label>' : ''}
    <div class="prog"><i id="pg"></i></div>
    ${area('legenda', 'Legenda pronta (opcional)', i?.legenda)}${campo('ordem', 'Posição (menor aparece primeiro)', i?.ordem ?? ideias.length + 1, 'number')}${rodape(i ? 'Salvar' : 'Adicionar')}</form>`,
  async (d, f) => {
    const body = { titulo: d.titulo.trim(), formato: d.formato.trim() || null, categoria_id: d.cat || null, texto: d.texto.trim(), legenda: d.legenda.trim() || null, ordem: parseInt(d.ordem, 10) || 0 };
    const file = f.querySelector('[name=midia]').files[0], velho = i?.midia_path;
    if (file) {
      const p = `ideias/${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${slug(file.name)}`;
      await subirArquivo(p, file, (r) => ($('#pg').style.width = r * 100 + '%'));
      body.midia_path = p; body.midia_tipo = file.type.startsWith('video/') ? 'video' : 'foto';
      body.thumb_path = body.midia_tipo === 'video' ? await subirCapa(p, await capaDoVideo(file)).catch(() => null) : null;
    } else if (d.tirar) { body.midia_path = null; body.midia_tipo = null; body.thumb_path = null; }
    await api('/rest/v1/materiais_ideias' + (i ? '?id=eq.' + i.id : ''), { method: i ? 'PATCH' : 'POST', auth: true, body });
    if (velho && (file || d.tirar)) apagarArquivos([velho, i.thumb_path].filter(Boolean));
    await carregar(); fecharDlg(); render(); toast(i ? 'Ideia salva.' : 'Ideia adicionada.');
  });
}

/* ---------- visualizador ---------- */
function abrir(id) { lbIdx = Math.max(0, lbList.findIndex((i) => i.id === id)); mostrar(); $('#lb').classList.add('on'); document.body.style.overflow = 'hidden'; }
function mostrar() {
  const it = lbList[lbIdx]; if (!it) return;
  const u = urlOf(it);
  $('#lbT').textContent = it.titulo + (lbList.length > 1 ? `  ·  ${lbIdx + 1}/${lbList.length}` : '');
  $('#lbM').innerHTML = !u ? capa() : it.tipo === 'video' ? `<video src="${esc(u)}"${it.thumb_path ? ` poster="${esc(pub(it.thumb_path))}"` : ''} controls autoplay playsinline></video>` : `<img src="${esc(u)}" alt="">`;
  $('#lbC').textContent = it.legenda || '';
  $('#lbA').innerHTML = (it.legenda ? `<button class="btn s" data-copy="${esc(it.id)}">${I.copy} Copiar legenda</button> ` : '') + (it.demo ? `<button class="btn p s" data-demo>${I.dl} Baixar</button>` : `<a class="btn p s" href="${esc(dlOf(it))}" target="_blank" rel="noopener">${I.dl} Baixar</a>`);
}
function fechar() { $('#lb').classList.remove('on'); $('#lbM').innerHTML = ''; document.body.style.overflow = ''; }
const mover = (d) => { if (lbList.length) { lbIdx = (lbIdx + d + lbList.length) % lbList.length; mostrar(); } };
$('#lbX').onclick = fechar; $('#lbP').onclick = () => mover(-1); $('#lbN').onclick = () => mover(1);
$('#lb').addEventListener('click', (e) => { if (e.target.id === 'lbM' || e.target.classList.contains('st')) fechar(); });
document.addEventListener('keydown', (e) => {
  if ($('#lb').classList.contains('on')) { if (e.key === 'Escape') fechar(); if (e.key === 'ArrowLeft') mover(-1); if (e.key === 'ArrowRight') mover(1); }
  else if (e.key === 'Escape') fecharDlg();
});

/* ---------- janelas ---------- */
function dlg(html, onSubmit) {
  $('#box').innerHTML = html; $('#dlg').classList.add('on');
  const f = $('#box form'); const x = $('#box [data-x]'); if (x) x.onclick = fecharDlg;
  if (f) {
    const first = f.querySelector('input,textarea'); if (first) setTimeout(() => first.focus(), 30);
    f.onsubmit = async (e) => {
      e.preventDefault(); const b = f.querySelector('button.p'); b.disabled = true; $('#box .msg').textContent = '';
      try { await onSubmit(Object.fromEntries(new FormData(f)), f); } catch (err) { $('#box .msg').textContent = err.message || String(err); b.disabled = false; }
    };
  }
}
function fecharDlg() { $('#dlg').classList.remove('on'); }
$('#dlg').addEventListener('click', (e) => { if (e.target.id === 'dlg') fecharDlg(); });
const rodape = (ok, cls = 'p') => `<p class="msg"></p><div class="row"><button type="button" class="btn" data-x>Cancelar</button><button class="btn ${cls}">${ok}</button></div>`;
const campo = (n, l, v = '', t = 'text', extra = '') => `<label>${l}<input name="${n}" type="${t}" value="${esc(v)}" ${extra}></label>`;
const area = (n, l, v = '') => `<label>${l}<textarea name="${n}" rows="4">${esc(v)}</textarea></label>`;

function loginDlg() {
  dlg(`<h2 class="gt">Área do ADM</h2><p style="color:var(--mute);margin:-6px 0 14px;font-size:14px">Só para o administrador adicionar ou apagar materiais e ideias. Use a conta de ADM do Sistema Agência GR. Quem só vai pegar os materiais não precisa entrar.</p>
    <form>${campo('email', 'Usuário ou e-mail', '', 'text', 'required autocomplete="username" autocapitalize="none"')}${campo('senha', 'Senha', '', 'password', 'required autocomplete="current-password"')}${rodape('Entrar')}
    <button type="button" class="btn s" id="esqueci" style="justify-self:start">Esqueci a senha</button></form>`,
  async (d) => { await entrar(d.email.trim().toLowerCase(), d.senha); fecharDlg(); modo(); render(); toast('Pronto, modo ADM ligado.'); });
  $('#esqueci').onclick = async () => {
    let u = $('#box [name=email]').value.trim().toLowerCase();
    if (!u) { $('#box .msg').textContent = 'Digite seu usuário ou e-mail primeiro.'; return; }
    try {
      if (!u.includes('@')) { u = await api('/rest/v1/rpc/materiais_email_login', { method: 'POST', body: { p_usuario: u } }); if (!u) throw new Error('Usuário não encontrado.'); }
      const rr = await fetch(SB + '/auth/v1/recover?redirect_to=' + encodeURIComponent(location.origin + location.pathname), { method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: u }) });
      if (rr.status === 429) throw new Error('Já foram pedidos muitos e-mails agora. O limite é de 2 por hora: espere e tente de novo daqui a 1 hora.');
      if (!rr.ok) throw new Error('Não deu para enviar o e-mail agora. Tente de novo em alguns minutos.');
      $('#box .msg').style.color = 'var(--ok)'; $('#box .msg').textContent = 'Enviamos um link para o seu e-mail. Abra o link e escolha a senha nova.';
    } catch (e) { $('#box .msg').textContent = e.message; }
  };
}
function senhaDlg(tok) {
  dlg(`<h2 class="gt">Nova senha</h2><form>${campo('s1', 'Senha nova (mínimo 6 caracteres)', '', 'password', 'required minlength="6" autocomplete="new-password"')}${campo('s2', 'Repita a senha nova', '', 'password', 'required minlength="6" autocomplete="new-password"')}${rodape('Salvar senha')}</form>`,
  async (d) => {
    if (d.s1 !== d.s2) throw new Error('As duas senhas não estão iguais.');
    const t = tok || (await token());
    const r = await fetch(SB + '/auth/v1/user', { method: 'PUT', headers: { apikey: KEY, Authorization: 'Bearer ' + t, 'Content-Type': 'application/json' }, body: JSON.stringify({ password: d.s1 }) });
    const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(/same/i.test(j.msg || j.error_code || '') ? 'A senha nova precisa ser diferente da atual.' : traduz(j.msg || j.error_description || r.status));
    fecharDlg(); toast('Senha trocada. Use a nova senha para entrar.');
  });
}

function slug(n) { return norm(n).replace(/[^a-z0-9.]+/g, '-').replace(/^-+|-+$/g, '').slice(-60) || 'arquivo'; }
function subirArquivo(path, file, onProg) {
  return token().then((tok) => new Promise((ok, no) => {
    const x = new XMLHttpRequest();
    x.open('POST', `${SB}/storage/v1/object/${BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`);
    x.setRequestHeader('apikey', KEY); x.setRequestHeader('Authorization', 'Bearer ' + tok);
    x.setRequestHeader('Content-Type', file.type || 'application/octet-stream'); x.setRequestHeader('x-upsert', 'false');
    x.upload.onprogress = (e) => e.lengthComputable && onProg(e.loaded / e.total);
    x.onload = () => { if (x.status < 300) return ok(); let m = x.status; try { const j = JSON.parse(x.responseText); m = j.message || j.error || m; } catch (e) {} if (x.status === 413) m = 413; no(new Error(traduz(m))); };
    x.onerror = () => no(new Error('Falha na conexão durante o envio.'));
    x.send(file);
  }));
}
const apagarArquivos = (paths) => (paths.length ? api(`/storage/v1/object/${BUCKET}`, { method: 'DELETE', auth: true, body: { prefixes: paths } }).catch(() => {}) : Promise.resolve());

/* Tira uma foto de um momento do vídeo para usar de capa */
function capaDoVideo(file) {
  return new Promise((ok) => {
    const v = document.createElement('video'), url = URL.createObjectURL(file);
    const fim = (b) => { clearTimeout(t); URL.revokeObjectURL(url); ok(b); };
    const t = setTimeout(() => fim(null), 10000);
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    v.onloadeddata = () => { v.currentTime = Math.min(1, (v.duration || 2) / 4); };
    v.onseeked = () => {
      try {
        const k = Math.min(1, 720 / (v.videoWidth || 720)), c = document.createElement('canvas');
        c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
        if (!c.width || !c.height) return fim(null);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        c.toBlob((b) => fim(b), 'image/jpeg', 0.85);
      } catch (e) { fim(null); }
    };
    v.onerror = () => fim(null);
  });
}
async function subirCapa(base, img) { if (!img) return null; const p = base + '-capa.jpg'; const f = img instanceof File ? img : new File([img], 'capa.jpg', { type: 'image/jpeg' }); await subirArquivo(p, f, () => {}); return p; }

async function salvarPasta(c, d, f) {
  const body = { nome: d.nome.trim(), descricao: d.descricao.trim() || null, ordem: parseInt(d.ordem, 10) || 0 };
  const file = f.querySelector('[name=capa]').files[0];
  let row = c ? (await api('/rest/v1/materiais_categorias?id=eq.' + c.id, { method: 'PATCH', auth: true, body }))[0] : (await api('/rest/v1/materiais_categorias', { method: 'POST', auth: true, body }))[0];
  if (file) {
    const p = `${row.id}/capa-${Date.now()}-${slug(file.name)}`;
    await subirArquivo(p, file, () => {});
    if (row.capa_path) apagarArquivos([row.capa_path]);
    row = (await api('/rest/v1/materiais_categorias?id=eq.' + row.id, { method: 'PATCH', auth: true, body: { capa_path: p } }))[0];
  }
  await carregar(); fecharDlg(); location.hash = 'pasta-' + row.id; render(); toast(c ? 'Pasta salva.' : 'Pasta criada. Agora adicione os materiais.');
}
function pastaDlg(c) {
  dlg(`<h2 class="gt">${c ? 'Editar pasta' : 'Nova pasta'}</h2><form>${campo('nome', 'Nome da pasta', c?.nome, 'text', 'required maxlength="80" placeholder="Ex.: Count Master"')}
    ${area('descricao', 'Descrição (opcional)', c?.descricao)}
    <label>Foto de capa (opcional, se não tiver usa a primeira foto da pasta)<input name="capa" type="file" accept="image/*"></label>
    ${campo('ordem', 'Posição na lista (menor aparece primeiro)', c?.ordem ?? cats.length + 1, 'number')}${rodape(c ? 'Salvar' : 'Criar pasta')}</form>`, (d, f) => salvarPasta(c, d, f));
}

function subirDlg(c) {
  dlg(`<h2 class="gt">Adicionar em ${esc(c.nome)}</h2><form>
    <label>Fotos e vídeos (pode escolher vários)<input name="arqs" type="file" accept="image/*,video/*" multiple required></label>
    ${area('legenda', 'Legenda pronta (opcional, vai para todos)')}
    <div class="prog"><i id="pg"></i></div><p id="pgT" style="margin:0;font-size:14px;color:var(--mute)"></p>${rodape('Enviar')}</form>`,
  async (d, f) => {
    const files = [...f.querySelector('[name=arqs]').files]; if (!files.length) throw new Error('Escolha pelo menos um arquivo.');
    const total = files.reduce((a, x) => a + x.size, 0); let feito = 0, erros = [];
    let ordem = Math.max(0, ...ofCat(c.id).map((i) => i.ordem || 0));
    for (const [k, file] of files.entries()) {
      $('#pgT').textContent = `Enviando ${k + 1} de ${files.length}: ${file.name}`;
      const tipo = file.type.startsWith('image/') ? 'foto' : file.type.startsWith('video/') ? 'video' : 'arquivo';
      const p = `${c.id}/${Date.now()}-${Math.random().toString(36).slice(2, 7)}-${slug(file.name)}`;
      try {
        await subirArquivo(p, file, (r) => ($('#pg').style.width = (100 * (feito + r * file.size)) / total + '%'));
        let thumb = null;
        if (tipo === 'video') { $('#pgT').textContent = `Fazendo a capa do vídeo ${k + 1}…`; thumb = await subirCapa(p, await capaDoVideo(file)).catch(() => null); }
        await api('/rest/v1/materiais', { method: 'POST', auth: true, body: { categoria_id: c.id, titulo: file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Material', tipo, arquivo_path: p, thumb_path: thumb, legenda: d.legenda.trim() || null, ordem: ++ordem } });
      } catch (e) { erros.push(file.name + ': ' + e.message); }
      feito += file.size; $('#pg').style.width = (100 * feito) / total + '%';
    }
    await carregar(); render();
    if (erros.length) { $('#box .msg').textContent = erros.join(' · '); f.querySelector('button.p').disabled = false; $('#pgT').textContent = `${files.length - erros.length} de ${files.length} enviados.`; return; }
    fecharDlg(); toast(plural(files.length, 'material adicionado', 'materiais adicionados') + '.');
  });
}
function linkDlg(c) {
  dlg(`<h2 class="gt">Adicionar link</h2><p style="color:var(--mute);margin:-6px 0 14px;font-size:14px">Use para vídeos muito pesados que estão no Google Drive, ou para qualquer outro link.</p><form>
    ${campo('titulo', 'Título', '', 'text', 'required maxlength="120"')}${campo('url', 'Link (começando com https://)', '', 'url', 'required pattern="https://.*"')}${area('legenda', 'Legenda pronta (opcional)')}${rodape('Adicionar')}</form>`,
  async (d) => {
    await api('/rest/v1/materiais', { method: 'POST', auth: true, body: { categoria_id: c.id, titulo: d.titulo.trim(), tipo: 'link', url_externa: d.url.trim(), legenda: d.legenda.trim() || null, ordem: Math.max(0, ...ofCat(c.id).map((i) => i.ordem || 0)) + 1 } });
    await carregar(); fecharDlg(); render(); toast('Link adicionado.');
  });
}
function itemDlg(it) {
  dlg(`<h2 class="gt">Editar material</h2><form>${campo('titulo', 'Título', it.titulo, 'text', 'required maxlength="120"')}${area('legenda', 'Legenda pronta', it.legenda)}
    ${it.tipo === 'link' ? campo('url', 'Link', it.url_externa, 'url', 'required pattern="https://.*"') : ''}
    ${it.tipo === 'video' ? '<label>Trocar a capa do vídeo (foto que aparece antes de dar play)<input name="capa" type="file" accept="image/*"></label>' : ''}
    <label>Pasta<select name="cat">${cats.map((c) => `<option value="${esc(c.id)}"${c.id === it.categoria_id ? ' selected' : ''}>${esc(c.nome)}</option>`).join('')}</select></label>
    ${campo('ordem', 'Posição (menor aparece primeiro)', it.ordem, 'number')}${rodape('Salvar')}</form>`,
  async (d, f) => {
    const body = { titulo: d.titulo.trim(), legenda: d.legenda.trim() || null, categoria_id: d.cat, ordem: parseInt(d.ordem, 10) || 0 };
    if (it.tipo === 'link') body.url_externa = d.url.trim();
    const capaF = f.querySelector('[name=capa]')?.files[0];
    if (capaF) { body.thumb_path = await subirCapa(it.arquivo_path + '-' + Date.now(), capaF); if (it.thumb_path) apagarArquivos([it.thumb_path]); }
    await api('/rest/v1/materiais?id=eq.' + it.id, { method: 'PATCH', auth: true, body });
    await carregar(); fecharDlg(); render(); toast('Salvo.');
  });
}
function confirmar(titulo, texto, ok, fn) { dlg(`<h2 class="gt">${titulo}</h2><p style="color:var(--mute)">${texto}</p><form>${rodape(ok, 'x')}</form>`, fn); }

/* ---------- cliques ---------- */
document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-v],[data-copy],[data-f],[data-a],[data-demo],[data-ip]'); if (!t) return;
  if (t.dataset.v) return abrir(t.dataset.v);
  if (t.dataset.ip) { filtroI = ideias.some((i) => i.categoria_id === t.dataset.ip) ? t.dataset.ip : 'todas'; return; }
  if (t.dataset.demo !== undefined) return toast('Isso é só um exemplo. Com os materiais de verdade, o botão baixa o arquivo.');
  if (t.dataset.f) { filtro = t.dataset.f; return render(); }
  if (t.dataset.copy) {
    const it = items.find((i) => String(i.id) === t.dataset.copy) || ideias.find((i) => String(i.id) === t.dataset.copy);
    const txt = t.dataset.k === 'tudo' ? [it.titulo, it.texto, it.legenda ? 'Legenda: ' + it.legenda : ''].filter(Boolean).join('\n\n') : it.legenda;
    try { await navigator.clipboard.writeText(txt); toast(t.dataset.k === 'tudo' ? 'Ideia copiada.' : 'Legenda copiada.'); }
    catch (err) { dlg(`<h2 class="gt">Copiar</h2><form><label>Segure no texto e copie<textarea rows="6" readonly>${esc(txt)}</textarea></label><div class="row"><button type="button" class="btn p" data-x>Fechar</button></div></form>`, () => {}); }
    return;
  }
  const a = t.dataset.a, c = pastaAtual(), it = items.find((i) => String(i.id) === t.dataset.id);
  const ide = ideias.find((i) => String(i.id) === t.dataset.id);
  if (a === 'novaIdeia') ideiaDlg(null);
  if (a === 'editIdeia') ideiaDlg(ide);
  if (a === 'delIdeia') confirmar('Apagar ideia?', `“${esc(ide.titulo)}” sai do site. Não dá para desfazer.`, 'Apagar', async () => {
    await api('/rest/v1/materiais_ideias?id=eq.' + ide.id, { method: 'DELETE', auth: true }); await apagarArquivos([ide.midia_path, ide.thumb_path].filter(Boolean)); await carregar(); fecharDlg(); render(); toast('Ideia apagada.');
  });
  if (a === 'filtroI') { filtroI = t.dataset.v2; return render(); }
  if (a === 'novaPasta') pastaDlg(null);
  if (a === 'editPasta') pastaDlg(c);
  if (a === 'subir') subirDlg(c);
  if (a === 'novoLink') linkDlg(c);
  if (a === 'editItem') itemDlg(it);
  if (a === 'delItem') confirmar('Apagar material?', `“${esc(it.titulo)}” sai do site e o arquivo é apagado. Não dá para desfazer.`, 'Apagar', async () => {
    await api('/rest/v1/materiais?id=eq.' + it.id, { method: 'DELETE', auth: true }); await apagarArquivos([it.arquivo_path, it.thumb_path].filter(Boolean));
    await carregar(); fecharDlg(); render(); toast('Material apagado.');
  });
  if (a === 'delPasta') { const l = ofCat(c.id); confirmar('Apagar pasta?', `A pasta “${esc(c.nome)}” e ${plural(l.length, 'material', 'materiais')} dentro dela serão apagados. Não dá para desfazer.`, 'Apagar pasta', async () => {
    await api('/rest/v1/materiais_categorias?id=eq.' + c.id, { method: 'DELETE', auth: true });
    await apagarArquivos([...l.flatMap((i) => [i.arquivo_path, i.thumb_path]), c.capa_path].filter(Boolean));
    await carregar(); fecharDlg(); location.hash = ''; render(); toast('Pasta apagada.');
  }); }
});
$('#equipeBtn').onclick = () => (sess ? sair() : loginDlg());
$('#tM').onclick = (e) => { e.preventDefault(); location.hash = ''; render(); };
$('#home').onclick = (e) => { e.preventDefault(); busca = ''; $('#q').value = ''; location.hash = ''; render(); };
let bt; $('#q').oninput = (e) => { clearTimeout(bt); bt = setTimeout(() => { busca = e.target.value.trim(); render(); }, 250); };
window.addEventListener('hashchange', () => { filtro = 'tudo'; render(); if (!location.hash) window.scrollTo({ top: 0 }); });

/* ---------- início ---------- */
$('#trocaSenha').onclick = () => senhaDlg(null);
sess = store.get('mgr_sess'); modo();
{ const hp = new URLSearchParams(location.hash.slice(1));
  if (hp.get('type') === 'recovery' && hp.get('access_token')) { const t = hp.get('access_token'); history.replaceState(null, '', location.pathname); setTimeout(() => senhaDlg(t), 300); }
  else if (hp.get('error_description')) { history.replaceState(null, '', location.pathname); setTimeout(() => toast('O link expirou. Peça outro em Área do ADM → Esqueci a senha.', true), 300); } }
carregar().then(render);
}
