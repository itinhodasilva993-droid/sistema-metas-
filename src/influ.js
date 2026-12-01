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

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const s of SCHEMA) await D.run(s);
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

// Todos os perfis aprovados (site + WhatsApp) + os adicionados à mão, sem repetir o @
async function allProfiles() {
  const map = new Map();
  const add = (p) => { const k = p.handle.toLowerCase(); if (!map.has(k)) map.set(k, p); };
  const site = await D.all(`SELECT s.handle, s.url, COALESCE(s.reviewed_at, s.created_at) AS at, u.name AS who
    FROM submissions s JOIN users u ON u.id = s.user_id WHERE s.status = 'approved'`);
  for (const r of site) add({ handle: r.handle, url: r.url, who: r.who, source: 'site', at: r.at });
  try {
    const wa = await D.all(`SELECT w.handle, w.url, COALESCE(w.reviewed_at, w.created_at) AS at, w.sender_name, w.sender_phone, g.name AS group_name
      FROM wa_profiles w JOIN wa_groups g ON g.id = w.group_id WHERE w.status = 'aprovado' AND w.repeated = 0`);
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
    const ref = shiftDay(last.day, -7);
    for (let k = series.length - 2; k >= 0; k--) { if (series[k].day <= ref) { prev = series[k]; break; } }
    if (!prev && series.length > 1) prev = series[0];
  }
  const delta = {};
  for (const m of NUMS) delta[m] = last && prev && last[m] != null && prev[m] != null ? last[m] - prev[m] : null;
  // último post conhecido (o mais recente entre os lançamentos)
  let lastPost = null;
  for (const s of series) if (s.last_post && (!lastPost || s.last_post > lastPost)) lastPost = s.last_post;
  let posting = 'unknown';
  if (lastPost) posting = lastPost >= shiftDay(day0, -7) ? 'active' : lastPost >= shiftDay(day0, -14) ? 'slow' : 'stopped';
  return { last, prev, delta, lastPost, posting };
}

async function overview(q = {}) {
  await ensureSchema();
  const day0 = today();
  const profiles = await allProfiles();
  const rows = await D.all('SELECT * FROM profile_stats WHERE day >= ? ORDER BY day', shiftDay(day0, -400));
  const byH = new Map();
  for (const r of rows) {
    const k = r.handle.toLowerCase();
    if (!byH.has(k)) byH.set(k, []);
    byH.get(k).push(r);
  }
  for (const p of profiles) Object.assign(p, summarize(byH.get(p.handle.toLowerCase()) || [], day0));

  const totals = {
    profiles: profiles.length,
    withData: profiles.filter((p) => p.last).length,
    active: profiles.filter((p) => p.posting === 'active').length,
    stopped: profiles.filter((p) => p.posting === 'stopped').length,
    followers: profiles.reduce((a, p) => a + ((p.last && p.last.followers) || 0), 0),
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
  const F = (p) => (p.last && p.last.followers != null ? p.last.followers : -1);
  if (q.sort === 'followers') list.sort((a, b) => F(b) - F(a));
  else if (q.sort === 'growth') list.sort((a, b) => (b.delta.followers ?? -Infinity) - (a.delta.followers ?? -Infinity));
  else if (q.sort === 'lastpost') list.sort((a, b) => String(b.lastPost || '').localeCompare(String(a.lastPost || '')));
  else list.sort((a, b) => b.at - a.at);

  const pages = Math.max(1, Math.ceil(list.length / PAGE));
  const page = Math.min(pages, Math.max(1, parseInt(q.page, 10) || 1));
  const items = list.slice((page - 1) * PAGE, page * PAGE).map((p) => ({
    ...p,
    series: (byH.get(p.handle.toLowerCase()) || []).map((s) => ({ id: s.id, day: s.day, followers: s.followers, following: s.following, posts: s.posts, last_post: s.last_post, story_views: s.story_views, profile_views: s.profile_views, note: s.note })),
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
// Só funciona com APIFY_TOKEN no Render. Roda todo domingo (a partir das 9h) e pelo botão "Atualizar agora".
// Usa o robô público "apify/instagram-profile-scraper": seguidores, seguindo, posts e datas dos últimos posts.
const APIFY_ACTOR = process.env.APIFY_ACTOR || 'apify~instagram-profile-scraper';
const AUTO_WD = 7, AUTO_HOUR = 9;
let running = false;
const getS = async (k) => { const r = await D.get('SELECT value FROM settings WHERE key = ?', k); return r ? r.value : null; };
const setS = (k, v) => D.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, String(v));

async function autoInfo() {
  let last = null;
  try { last = JSON.parse((await getS('influ_auto_info')) || 'null'); } catch { /* */ }
  return { enabled: !!process.env.APIFY_TOKEN, running, last };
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

async function refreshAll(userId = null) {
  if (!process.env.APIFY_TOKEN) return { error: 'Falta colocar o APIFY_TOKEN no Render.' };
  if (running) return { error: 'Já está atualizando. Aguarde alguns minutos.' };
  running = true;
  const started = Date.now();
  try {
    await ensureSchema();
    const handles = [...new Set((await allProfiles()).map((p) => p.handle.toLowerCase()))];
    if (!handles.length) return { ok: true, updated: 0 };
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
    const day = today();
    let updated = 0, priv = 0;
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
      // não apaga stories/visitas lançados à mão no mesmo dia
      await D.run(`INSERT INTO profile_stats (handle, day, followers, following, posts, last_post, source, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, 'apify', ?, ?)
        ON CONFLICT(handle, day) DO UPDATE SET followers = excluded.followers, following = excluded.following, posts = excluded.posts,
          last_post = COALESCE(excluded.last_post, profile_stats.last_post), source = 'apify', created_at = excluded.created_at`,
      h, day, it.followersCount ?? null, it.followsCount ?? null, it.postsCount ?? null, lastPost, Date.now(), userId);
      updated++;
    }
    const info = { at: Date.now(), ok: true, asked: handles.length, updated, private: priv, secs: Math.round((Date.now() - started) / 1000) };
    await setS('influ_auto_info', JSON.stringify(info));
    console.log(`✔ Margem das influ: ${updated}/${handles.length} perfis atualizados pelo Apify`);
    return { ok: true, ...info };
  } catch (e) {
    await setS('influ_auto_info', JSON.stringify({ at: Date.now(), ok: false, error: e.message }));
    console.error('✖ Margem das influ (Apify):', e.message);
    return { error: e.message };
  } finally { running = false; }
}

async function autoTick() {
  if (!process.env.APIFY_TOKEN || running) return;
  try {
    const p = U.localParts(Date.now());
    if (p.wd !== AUTO_WD || p.h < AUTO_HOUR) return;
    const day = today();
    if ((await getS('influ_auto_day')) === day) return;
    await setS('influ_auto_day', day);
    await refreshAll();
  } catch (e) { console.error('✖ Margem das influ (agenda):', e.message); }
}
function start() { setInterval(autoTick, 10 * 60000).unref(); setTimeout(autoTick, 60000).unref(); }

module.exports = { overview, addProfile, removeManual, saveStats, deleteStats, num, refreshAll, autoInfo, start };
