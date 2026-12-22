'use strict';
/**
 * Margem das influ (só o ADM vê).
 *
 * Mostra sozinha todos os perfis APROVADOS que as meninas mandaram (site + grupos de WhatsApp)
 * e acompanha a evolução de cada um ao longo do tempo: seguidores, seguindo, publicações e
 * a data do último post (para saber se o perfil está postando).
 *
 * Os números ficam em profile_stats (um registro por perfil por dia). Hoje eles são lançados
 * à mão; um provedor de dados externo pode preencher a mesma tabela depois.
 */
const { D } = require('./db');
const U = require('./util');

const SCHEMA = [
  // perfis extras que o ADM adiciona à mão (os aprovados entram sozinhos)
  `CREATE TABLE IF NOT EXISTS influencers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
    note TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS profile_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    handle TEXT NOT NULL COLLATE NOCASE,
    day TEXT NOT NULL,
    followers INTEGER,
    following INTEGER,
    posts INTEGER,
    last_post TEXT,
    story_views INTEGER,
    profile_views INTEGER,
    note TEXT,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_profile_stats_day ON profile_stats(handle, day)',
];
const NUMS = ['followers', 'following', 'posts', 'story_views', 'profile_views'];
const PAGE = 30;
// Rodízio: a cada 2 dias, às 4h de Brasília, sai a turma antiga e entra (com busca no Apify) quem foi aprovado nos 2 dias anteriores.
const CYCLE_MS = 48 * 3600000;
const CYCLE_ANCHOR = Date.UTC(2026, 11, 2, 7, 0, 0); // 02/12/2026 04:00 em Brasília (UTC-3, sem horário de verão)
// busca feita na fila de Avaliação (até 3 dias antes da aprovação) é reaproveitada, sem buscar de novo
const REUSE_MS = 72 * 3600000;
const cycleStart = (now = Date.now()) => CYCLE_ANCHOR + Math.floor((now - CYCLE_ANCHOR) / CYCLE_MS) * CYCLE_MS;

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const s of SCHEMA) await D.run(s);
      // colunas de engajamento (v35)
      const cols = (await D.all('PRAGMA table_info(profile_stats)')).map((c) => c.name);
      for (const c of ['avg_likes', 'avg_comments', 'eng_posts', 'is_private']) if (!cols.includes(c)) await D.run(`ALTER TABLE profile_stats ADD COLUMN ${c} INTEGER`);
      // uma vez só: traz os números lançados na primeira versão da aba (v30)
      const done = await D.get("SELECT value FROM settings WHERE key = 'influ_v31'");
      if (!done) {
        const old = await D.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'influ_stats'");
        if (old) {
          await D.run(`INSERT OR IGNORE INTO profile_stats (handle, day, followers, story_views, profile_views, note, source, created_at, created_by)
            SELECT i.handle, s.day, s.followers, s.story_views, s.profile_views, s.note, 'manual', s.created_at, s.created_by
            FROM influ_stats s JOIN influencers i ON i.id = s.influencer_id`);
        }
        await D.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('influ_v31', '1')");
      }
    })();
    schemaReady.catch(() => { schemaReady = null; });
  }
  return schemaReady;
}

const pad = (n) => String(n).padStart(2, '0');
function today() {
  const p = U.localParts(Date.now());
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}
function shiftDay(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}
function validDay(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
}
// "12,5 mil", "12.500", "1.2k" -> número
function num(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim().toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  let mult = 1;
  if (/(mil|k)$/.test(s)) { mult = 1000; s = s.replace(/(mil|k)$/, ''); }
  else if (/(milhões|milhão|mi|mm|m)$/.test(s)) { mult = 1000000; s = s.replace(/(milhões|milhão|mi|mm|m)$/, ''); }
  if (mult > 1) s = s.replace(',', '.');
  else s = s.replace(/[.,]/g, '');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return Math.round(n * mult);
}

// Todos os perfis aprovados (site + WhatsApp) + os adicionados à mão, sem repetir o @.
// O mesmo @ pode ser aprovado na Avaliação e no Prospect (v39): fica só UMA vez, com a data da 1ª aprovação,
// assim entra numa turma só do rodízio e o Apify não busca de novo à toa.
async function allProfiles() {
  const map = new Map();
  const add = (p) => {
    const k = p.handle.toLowerCase();
    const cur = map.get(k);
    if (!cur) map.set(k, p);
    else if (p.at < cur.at) map.set(k, { ...cur, at: p.at });
  };
  const site = await D.all(`SELECT s.handle, s.url, COALESCE(s.reviewed_at, s.created_at) AS at, u.name AS who
    FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.status = 'approved'`);
  for (const r of site) add({ handle: r.handle, url: r.url, who: r.who, source: 'site', at: r.at });
  try {
    const wa = await D.all(`SELECT w.handle, w.url, COALESCE(w.reviewed_at, w.created_at) AS at, w.sender_name, w.sender_phone, g.name AS group_name
      FROM wa_profiles w JOIN wa_groups g ON g.id = w.group_id WHERE w.status = 'aprovado'`);
    for (const r of wa) add({ handle: r.handle, url: r.url, who: r.sender_name || r.sender_phone || r.group_name, group: r.group_name, source: 'whatsapp', at: r.at });
  } catch { /* bot do WhatsApp ainda sem tabelas */ }
  for (const r of await D.all('SELECT * FROM influencers WHERE active = 1')) {
    add({ handle: r.handle, url: `https://www.instagram.com/${r.handle}/`, who: r.name, source: 'manual', at: r.created_at, manualId: r.id });
  }
  return [...map.values()];
}

function summarize(series, day0) {
  const last = series[series.length - 1] || null;
  let prev = null;
  if (last) {
    if (series.length > 1) prev = series[series.length - 2];
  }
  const delta = {};
  for (const m of NUMS) delta[m] = last && prev && last[m] != null && prev[m] != null ? last[m] - prev[m] : null;
  // último post conhecido (o mais recente entre os lançamentos)
  let lastPost = null;
  for (const s of series) if (s.last_post && (!lastPost || s.last_post > lastPost)) lastPost = s.last_post;
  let posting = 'unknown';
  if (lastPost) posting = lastPost >= shiftDay(day0, -7) ? 'active' : lastPost >= shiftDay(day0, -14) ? 'slow' : 'stopped';
  // engajamento do lançamento mais recente que tiver
  let eng = null;
  for (let k = series.length - 1; k >= 0; k--) {
    const s = series[k];
    if (s.avg_likes != null && s.followers) {
      eng = { likes: s.avg_likes, comments: s.avg_comments || 0, posts: s.eng_posts || 0, rate: Math.round(((s.avg_likes + (s.avg_comments || 0)) / s.followers) * 10000) / 100 };
      break;
    }
  }
  const isPrivate = !!(last && last.is_private);
  return { last, prev, delta, lastPost, posting, eng, isPrivate };
}

async function overview(q = {}) {
  await ensureSchema();
  const day0 = today();
  const now = Date.now();
  // rodízio: turma atual (aprovados nos 2 dias antes do último ciclo) + quem chegou depois (espera o próximo ciclo)
  const cs = cycleStart(now);
  const profiles = (await allProfiles()).filter((p) => p.at >= cs - CYCLE_MS);
  for (const p of profiles) {
    p.waiting = p.at >= cs;
    p.expiresAt = p.waiting ? cs + 2 * CYCLE_MS : cs + CYCLE_MS;
    p.fetchAt = p.waiting ? cs + CYCLE_MS : null;
  }
  const rows = await D.all('SELECT * FROM profile_stats WHERE day >= ? ORDER BY day', shiftDay(day0, -400));
  const byH = new Map();
  for (const r of rows) {
    const k = r.handle.toLowerCase();
    if (!byH.has(k)) byH.set(k, []);
    byH.get(k).push(r);
  }
  for (const p of profiles) {
    const ser = (byH.get(p.handle.toLowerCase()) || []).filter((r) => r.source !== 'apify' || r.created_at >= p.at - REUSE_MS);
    byH.set(p.handle.toLowerCase(), ser);
    Object.assign(p, summarize(ser, day0));
  }

  const totals = {
    profiles: profiles.length,
    withData: profiles.filter((p) => p.last).length,
    active: profiles.filter((p) => p.posting === 'active').length,
    stopped: profiles.filter((p) => p.posting === 'stopped').length,
    followers: profiles.reduce((a, p) => a + ((p.last && p.last.followers) || 0), 0),
    engAvg: (() => { const e = profiles.filter((p) => p.eng); return e.length ? Math.round((e.reduce((a, p) => a + p.eng.rate, 0) / e.length) * 100) / 100 : null; })(),
    engCount: profiles.filter((p) => p.eng).length,
    private: profiles.filter((p) => p.isPrivate).length,
  };
  const people = [...new Set(profiles.map((p) => p.who).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR'));

  let list = profiles;
  const term = String(q.q || '').trim().toLowerCase().replace(/^@/, '');
  if (term) list = list.filter((p) => p.handle.toLowerCase().includes(term) || String(p.who || '').toLowerCase().includes(term));
  if (q.who) list = list.filter((p) => p.who === q.who);
  if (q.filter === 'nodata') list = list.filter((p) => !p.last);
  else if (q.filter === 'active') list = list.filter((p) => p.posting === 'active');
  else if (q.filter === 'stopped') list = list.filter((p) => p.posting === 'stopped' || p.posting === 'slow');
  else if (q.filter === 'data') list = list.filter((p) => p.last);
  else if (q.filter === 'private') list = list.filter((p) => p.isPrivate);
  const F = (p) => (p.last && p.last.followers != null ? p.last.followers : -1);
  if (q.sort === 'followers') list.sort((a, b) => F(b) - F(a));
  else if (q.sort === 'growth') list.sort((a, b) => (b.delta.followers ?? -Infinity) - (a.delta.followers ?? -Infinity));
  else if (q.sort === 'lastpost') list.sort((a, b) => String(b.lastPost || '').localeCompare(String(a.lastPost || '')));
  else if (q.sort === 'eng') list.sort((a, b) => (b.eng ? b.eng.rate : -1) - (a.eng ? a.eng.rate : -1));
  else if (q.sort === 'leaving') list.sort((a, b) => a.at - b.at);
  else list.sort((a, b) => b.at - a.at);

  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const page = Math.min(pages, Math.max(1, parseInt(q.page, 10) || 1));
  const items = list.slice((page - 1) * PAGE, page * PAGE).map((p) => ({
    ...p,
    series: (byH.get(p.handle.toLowerCase()) || []).map((s) => ({ id: s.id, day: s.day, followers: s.followers, following: s.following, posts: s.posts, last_post: s.last_post, avg_likes: s.avg_likes, avg_comments: s.avg_comments, story_views: s.story_views, profile_views: s.profile_views, note: s.note })),
  }));
  return { today: day0, totals, people, items, total: list.length, page, pages, auto: await autoInfo() };
}

async function addProfile(b) {
  await ensureSchema();
  const ig = U.parseInstagram(b && b.handle);
  if (ig.error) return { error: ig.error };
  const name = String((b && b.name) || '').trim().slice(0, 60) || ig.handle;
  const ex = await D.get('SELECT id FROM influencers WHERE handle = ?', ig.handle);
  if (ex) await D.run('UPDATE influencers SET active = 1, name = ? WHERE id = ?', name, ex.id);
  else await D.run('INSERT INTO influencers (name, handle, active, created_at) VALUES (?, ?, 1, ?)', name, ig.handle, Date.now());
  return { ok: true, handle: ig.handle };
}

async function removeManual(handle) {
  await ensureSchema();
  await D.run('DELETE FROM influencers WHERE handle = ?', String(handle || ''));
  return { ok: true };
}

async function saveStats(rawHandle, b, userId) {
  await ensureSchema();
  const ig = U.parseInstagram(rawHandle);
  if (ig.error) return { error: ig.error };
  const day = b.day ? String(b.day) : today();
  if (!validDay(day)) return { error: 'Data inválida.' };
  if (day > today()) return { error: 'Não dá pra lançar números de um dia que ainda não chegou.' };
  const vals = {};
  for (const m of NUMS) {
    const n = num(b[m]);
    if (Number.isNaN(n)) return { error: 'Use só números (ex.: 12500 ou 12,5 mil).' };
    vals[m] = n;
  }
  let lastPost = b.last_post ? String(b.last_post) : null;
  if (lastPost && !validDay(lastPost)) return { error: 'Data do último post inválida.' };
  if (lastPost && lastPost > day) return { error: 'O último post não pode ser depois do dia do lançamento.' };
  if (NUMS.every((m) => vals[m] == null) && !lastPost) return { error: 'Preencha pelo menos um número.' };
  const note = String(b.note || '').trim().slice(0, 200) || null;
  await D.run(`INSERT INTO profile_stats (handle, day, followers, following, posts, last_post, story_views, profile_views, note, source, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
    ON CONFLICT(handle, day) DO UPDATE SET followers = excluded.followers, following = excluded.following, posts = excluded.posts,
      last_post = excluded.last_post, story_views = excluded.story_views, profile_views = excluded.profile_views, note = excluded.note,
      source = excluded.source, created_at = excluded.created_at, created_by = excluded.created_by`,
  ig.handle, day, vals.followers, vals.following, vals.posts, lastPost, vals.story_views, vals.profile_views, note, Date.now(), userId || null);
  return { ok: true };
}

async function deleteStats(id) {
  await ensureSchema();
  await D.run('DELETE FROM profile_stats WHERE id = ?', id);
  return { ok: true };
}


// ---------------- Atualização automática (Apify) ----------------
// Só funciona com APIFY_TOKEN no Render. Rodízio a cada 2 dias às 4h (Brasília): busca a turma nova e a antiga sai da aba.
// Trava mensal (influ_month_limit) para não passar do crédito grátis.
// Usa o robô público "apify/instagram-profile-scraper": seguidores, seguindo, posts e datas dos últimos posts.
const APIFY_ACTOR = process.env.APIFY_ACTOR || 'apify~instagram-profile-scraper';
let running = false;
const getS = async (k) => { const r = await D.get('SELECT value FROM settings WHERE key = ?', k); return r ? r.value : null; };
const setS = (k, v) => D.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));

const monthKey = () => today().slice(0, 7);
async function monthUsage() {
  let u = null;
  try { u = JSON.parse((await getS('influ_month')) || 'null'); } catch { /* */ }
  if (!u || u.m !== monthKey()) u = { m: monthKey(), n: 0 };
  const limit = parseInt(await getS('influ_month_limit'), 10) || 1800;
  return { used: u.n, limit };
}
async function addUsage(n) {
  const u = await monthUsage();
  await setS('influ_month', JSON.stringify({ m: monthKey(), n: u.used + n }));
}
async function setLimit(v) {
  const n = parseInt(v, 10);
  if (!Number.isFinite(n) || n < 0 || n > 100000) return { error: 'Limite inválido.' };
  await setS('influ_month_limit', n);
  return { ok: true };
}

async function autoInfo() {
  let last = null;
  try { last = JSON.parse((await getS('influ_auto_info')) || 'null'); } catch { /* */ }
  const cs = cycleStart();
  return { enabled: !!process.env.APIFY_TOKEN, running, last, nextCycle: cs + CYCLE_MS, queueMode: (await getS('influ_queue_mode')) || 'auto', ...(await monthUsage()) };
}

// @ que o Apify não achou (perfil apagado, trocou de nome...). Ficam 7 dias sem buscar de novo:
// antes a fila buscava esses perfis a cada 5 minutos e gastava o limite do mês à toa.
const MISSING_MS = 7 * 86400000;
async function missingMap() {
  let m = {};
  try { m = JSON.parse((await getS('influ_missing')) || '{}') || {}; } catch { m = {}; }
  const now = Date.now();
  for (const [h, t] of Object.entries(m)) if (now - t > 2 * MISSING_MS) delete m[h];
  return m;
}
async function recentMissing() {
  const m = await missingMap(), now = Date.now();
  return new Set(Object.keys(m).filter((h) => now - m[h] < MISSING_MS));
}
async function saveMissing(notFound, found) {
  const m = await missingMap();
  for (const h of notFound) m[h] = Date.now();
  for (const h of found) delete m[h];
  await setS('influ_missing', JSON.stringify(m));
}
// depois de uma falha do Apify, espera 30 min antes de tentar sozinho de novo
const FAIL_WAIT_MS = 30 * 60000;
async function inBackoff() {
  return Date.now() < (parseInt(await getS('influ_fail_until'), 10) || 0);
}

// @ que a última busca do Apify viu como privados
async function privateHandles() {
  const rows = await D.all(`SELECT s.handle FROM profile_stats s
    JOIN (SELECT handle, MAX(created_at) AS m FROM profile_stats WHERE source = 'apify' GROUP BY handle) x ON x.handle = s.handle AND x.m = s.created_at
    WHERE s.source = 'apify' AND s.is_private = 1`);
  return rows.map((r) => r.handle.toLowerCase());
}

// Turma do ciclo que começou em cs: aprovados em [cs-48h, cs) que ainda não têm busca do Apify depois da aprovação
async function cycleHandles(cs) {
  await ensureSchema();
  const batch = (await allProfiles()).filter((p) => p.at >= cs - CYCLE_MS && p.at < cs);
  if (!batch.length) return [];
  const rows = await D.all("SELECT handle, created_at FROM profile_stats WHERE source = 'apify' AND created_at >= ?", cs - CYCLE_MS - REUSE_MS);
  const done = new Map();
  for (const r of rows) { const k = r.handle.toLowerCase(); done.set(k, Math.max(done.get(k) || 0, r.created_at)); }
  const priv = new Set(await privateHandles());
  const miss = await recentMissing();
  return [...new Set(batch.filter((p) => !((done.get(p.handle.toLowerCase()) || 0) >= p.at - REUSE_MS)).map((p) => p.handle.toLowerCase()))].filter((h) => !priv.has(h) && !miss.has(h));
}

async function apify(path, opts = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(`${process.env.APIFY_BASE || 'https://api.apify.com/v2'}${path}${sep}token=${encodeURIComponent(process.env.APIFY_TOKEN)}`, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'content-type': 'application/json' } : undefined,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch { /* */ }
  if (!r.ok) {
    const msg = (j && j.error && j.error.message) || txt.slice(0, 200);
    throw new Error(r.status === 401 ? 'APIFY_TOKEN inválido (confira o token no Render).' : r.status === 402 ? 'Os créditos do Apify acabaram neste mês.' : `Apify respondeu ${r.status}: ${msg}`);
  }
  return j;
}

async function refreshAll(userId = null, list = null) {
  if (!process.env.APIFY_TOKEN) return { error: 'Falta colocar o APIFY_TOKEN no Render.' };
  if (running) return { error: 'Já está atualizando. Aguarde alguns minutos.' };
  running = true;
  const started = Date.now();
  try {
    await ensureSchema();
    let handles = list;
    let skippedPrivate = 0;
    if (!handles) {
      const now = Date.now();
      handles = [...new Set((await allProfiles()).filter((p) => p.at >= cycleStart(now) - CYCLE_MS).map((p) => p.handle.toLowerCase()))];
      // economia: quem já apareceu como privado não é buscado de novo (não dá pra ver nada dele)
      const priv = new Set(await privateHandles());
      skippedPrivate = handles.filter((h) => priv.has(h)).length;
      handles = handles.filter((h) => !priv.has(h));
    }
    if (!handles.length) return { ok: true, updated: 0, asked: 0 };
    const usage = await monthUsage();
    const room = usage.limit - usage.used;
    if (room <= 0) throw new Error(`Chegou no limite do mês (${usage.limit} perfis). Volta a buscar no dia 1º, ou aumente o limite.`);
    if (handles.length > room) handles = handles.slice(0, room);
    const run = await apify(`/acts/${APIFY_ACTOR}/runs`, { method: 'POST', body: { usernames: handles } });
    const runId = run.data.id;
    let st = run.data;
    const deadline = Date.now() + 45 * 60000;
    while (!['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT'].includes(st.status)) {
      if (Date.now() > deadline) throw new Error('O Apify demorou demais (mais de 45 minutos).');
      await new Promise((r) => setTimeout(r, 15000));
      st = (await apify(`/actor-runs/${runId}`)).data;
    }
    if (st.status !== 'SUCCEEDED') throw new Error(`O robô do Apify terminou com status ${st.status}.`);
    const items = await apify(`/datasets/${st.defaultDatasetId}/items?clean=true&format=json`);
    await addUsage(handles.length);
    const day = today();
    let updated = 0, priv = 0;
    const got = new Set();
    for (const it of Array.isArray(items) ? items : []) {
      const h = String(it.username || '').toLowerCase();
      if (!h || !handles.includes(h)) continue;
      if (it.private) priv++;
      let lastPost = null;
      for (const p of it.latestPosts || []) {
        const t = p && p.timestamp ? Date.parse(p.timestamp) : NaN;
        if (!Number.isNaN(t)) { const lp = U.localParts(t); const d = `${lp.y}-${pad(lp.m)}-${pad(lp.d)}`; if (!lastPost || d > lastPost) lastPost = d; }
      }
      if (it.followersCount == null && it.postsCount == null) continue;
      // engajamento: média de curtidas e comentários dos últimos posts (curtidas ocultas vêm -1 e ficam de fora)
      const posts = (it.latestPosts || []).filter((p) => p && Number(p.likesCount) >= 0);
      const avg = (k) => (posts.length ? Math.round(posts.reduce((a, p) => a + (Number(p[k]) > 0 ? Number(p[k]) : 0), 0) / posts.length) : null);
      const avgLikes = avg('likesCount'), avgComments = avg('commentsCount');
      // não apaga stories/visitas lançados à mão no mesmo dia
      await D.run(`INSERT INTO profile_stats (handle, day, followers, following, posts, last_post, avg_likes, avg_comments, eng_posts, is_private, source, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'apify', ?, ?)
        ON CONFLICT(handle, day) DO UPDATE SET followers = excluded.followers, following = excluded.following, posts = excluded.posts,
          last_post = COALESCE(excluded.last_post, profile_stats.last_post), avg_likes = excluded.avg_likes, avg_comments = excluded.avg_comments,
          eng_posts = excluded.eng_posts, is_private = excluded.is_private, source = 'apify', created_at = excluded.created_at`,
      h, day, it.followersCount ?? null, it.followsCount ?? null, it.postsCount ?? null, lastPost, avgLikes, avgComments, posts.length || null, it.private ? 1 : 0, Date.now(), userId);
      updated++;
      got.add(h);
    }
    const notFound = handles.filter((h) => !got.has(h));
    await saveMissing(notFound, [...got]);
    await setS('influ_fail_until', 0);
    const info = { at: Date.now(), ok: true, asked: handles.length, updated, private: priv, skippedPrivate, notFound: notFound.length, secs: Math.round((Date.now() - started) / 1000) };
    await setS('influ_auto_info', JSON.stringify(info));
    console.log(`✔ Margem das influ: ${updated}/${handles.length} perfis atualizados pelo Apify`);
    return { ok: true, ...info };
  } catch (e) {
    await setS('influ_auto_info', JSON.stringify({ at: Date.now(), ok: false, error: e.message }));
    await setS('influ_fail_until', Date.now() + FAIL_WAIT_MS).catch(() => {});
    console.error('✖ Margem das influ (Apify):', e.message);
    return { error: e.message };
  } finally { running = false; }
}

// ---------------- Fila de Avaliação ----------------
// Números dos perfis da fila (última busca de cada @, de qualquer data)
async function peek(handles) {
  await ensureSchema();
  const hs = [...new Set((handles || []).map((h) => String(h).toLowerCase()).filter(Boolean))].slice(0, 100);
  const out = {};
  if (!hs.length) return { items: out, ...(await queueInfo()) };
  const rows = await D.all(`SELECT * FROM profile_stats WHERE handle IN (${hs.map(() => '?').join(',')}) ORDER BY day`, ...hs);
  const by = new Map();
  for (const r of rows) { const k = r.handle.toLowerCase(); if (!by.has(k)) by.set(k, []); by.get(k).push(r); }
  const miss = await recentMissing();
  for (const h of hs) {
    const ser = by.get(h);
    if (!ser) { if (miss.has(h)) out[h] = { notFound: true }; continue; }
    const sm = summarize(ser, today());
    out[h] = { last: sm.last && { day: sm.last.day, followers: sm.last.followers, posts: sm.last.posts, following: sm.last.following }, eng: sm.eng, lastPost: sm.lastPost, posting: sm.posting, isPrivate: sm.isPrivate, delta: sm.delta };
  }
  return { items: out, ...(await queueInfo()) };
}
async function queueInfo() {
  return { mode: (await getS('influ_queue_mode')) || 'auto', enabled: !!process.env.APIFY_TOKEN, running, ...(await monthUsage()) };
}
async function setQueueMode(m) {
  if (!['auto', 'manual'].includes(m)) return { error: 'Modo inválido.' };
  await setS('influ_queue_mode', m);
  return { ok: true };
}
// Perfis em avaliação que ainda não têm busca recente (7 dias) e não são privados
async function queueHandles() {
  await ensureSchema();
  const pend = await D.all("SELECT DISTINCT handle FROM submissions WHERE status = 'pending'");
  if (!pend.length) return [];
  const recent = new Set((await D.all("SELECT DISTINCT handle FROM profile_stats WHERE source = 'apify' AND created_at >= ?", Date.now() - 7 * 86400000)).map((r) => r.handle.toLowerCase()));
  const priv = new Set(await privateHandles());
  const miss = await recentMissing();
  return pend.map((r) => r.handle.toLowerCase()).filter((h) => !recent.has(h) && !priv.has(h) && !miss.has(h));
}
async function fetchNow(handles, userId) {
  if (!process.env.APIFY_TOKEN) return { error: 'Falta colocar o APIFY_TOKEN no Render.' };
  if (running) return { error: 'Já está buscando. Aguarde um pouco.' };
  const priv = new Set(await privateHandles());
  const list = [...new Set((handles || []).map((h) => String(h).toLowerCase()))].filter((h) => /^[a-z0-9._]{1,30}$/.test(h) && !priv.has(h)).slice(0, 100);
  if (!list.length) return { error: 'Nada para buscar (perfil privado ou inválido).' };
  const u = await monthUsage();
  if (u.used >= u.limit) return { error: `Chegou no limite do mês (${u.limit} buscas).` };
  refreshAll(userId, list); // em segundo plano
  return { ok: true, count: list.length };
}
async function queueTick() {
  if (!process.env.APIFY_TOKEN || running) return;
  if (((await getS('influ_queue_mode')) || 'auto') !== 'auto') return;
  if (await inBackoff()) return;
  const u = await monthUsage();
  if (u.used >= u.limit) return;
  const list = await queueHandles();
  if (list.length) await refreshAll(null, list);
}

async function autoTick() {
  if (!process.env.APIFY_TOKEN || running) return;
  try {
    const cs = cycleStart();
    if (Date.now() - cs > 12 * 3600000) return; // só roda perto das 4h do dia do ciclo
    if (String(await getS('influ_last_cycle')) === String(cs)) return;
    if (await inBackoff()) return;
    const usage = await monthUsage();
    const list = await cycleHandles(cs);
    if (!list.length || usage.used >= usage.limit) { await setS('influ_last_cycle', cs); return; }
    const r = await refreshAll(null, list);
    // se o Apify falhar às 4h, tenta de novo em 30 min (antes a turma ficava sem números até a troca seguinte)
    if (r && r.ok) await setS('influ_last_cycle', cs);
  } catch (e) { console.error('✖ Margem das influ (rodízio):', e.message); }
}
async function tick() {
  await autoTick();
  try { await queueTick(); } catch (e) { console.error('✖ Fila (Apify):', e.message); }
}
function start() { setInterval(tick, 5 * 60000).unref(); setTimeout(tick, 60000).unref(); }

module.exports = { ensureSchema, overview, addProfile, removeManual, saveStats, deleteStats, num, refreshAll, autoInfo, setLimit, start, cycleHandles, cycleStart, peek, setQueueMode, fetchNow, queueHandles };
