'use strict';
/**
 * Margem das influ (só o ADM vê).
 *
 * Acompanha a evolução dos perfis das influenciadoras ao longo do tempo:
 * seguidores, visualizações dos stories, visitas ao perfil e alcance.
 * Os números são lançados à mão (são dados internos do Instagram que só a dona da conta vê).
 * Um lançamento por influ por dia: lançar de novo no mesmo dia substitui.
 */
const { D } = require('./db');
const U = require('./util');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS influencers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    handle TEXT NOT NULL UNIQUE COLLATE NOCASE,
    note TEXT,
    active INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS influ_stats (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    influencer_id INTEGER NOT NULL REFERENCES influencers(id) ON DELETE CASCADE,
    day TEXT NOT NULL,
    followers INTEGER,
    story_views INTEGER,
    profile_views INTEGER,
    reach INTEGER,
    note TEXT,
    created_at INTEGER NOT NULL,
    created_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_influ_stats_day ON influ_stats(influencer_id, day)',
];
const METRICS = ['followers', 'story_views', 'profile_views', 'reach'];

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => { for (const s of SCHEMA) await D.run(s); })();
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
  else if (/(mi|m|milhões|milhão|mm)$/.test(s)) { mult = 1000000; s = s.replace(/(mi|m|milhões|milhão|mm)$/, ''); }
  if (mult > 1) s = s.replace(',', '.');
  else s = s.replace(/[.,]/g, '');
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return NaN;
  return Math.round(n * mult);
}

async function overview() {
  await ensureSchema();
  const list = await D.all('SELECT * FROM influencers ORDER BY active DESC, name COLLATE NOCASE');
  const since = shiftDay(today(), -400);
  const rows = await D.all('SELECT * FROM influ_stats WHERE day >= ? ORDER BY day', since);
  const byInf = new Map();
  for (const r of rows) {
    if (!byInf.has(r.influencer_id)) byInf.set(r.influencer_id, []);
    byInf.get(r.influencer_id).push(r);
  }
  const items = list.map((i) => {
    const series = byInf.get(i.id) || [];
    const last = series[series.length - 1] || null;
    let prev = null;
    if (last) {
      const ref = shiftDay(last.day, -7);
      // lançamento mais recente com 7+ dias antes do último; se não tiver, o mais antigo antes dele
      for (let k = series.length - 2; k >= 0; k--) { if (series[k].day <= ref) { prev = series[k]; break; } }
      if (!prev && series.length > 1) prev = series[0];
    }
    const delta = {};
    for (const m of METRICS) delta[m] = last && prev && last[m] != null && prev[m] != null ? last[m] - prev[m] : null;
    return { ...i, last, prev, delta, series: series.map((s) => ({ id: s.id, day: s.day, followers: s.followers, story_views: s.story_views, profile_views: s.profile_views, reach: s.reach, note: s.note })) };
  });
  const act = items.filter((i) => i.active);
  const sum = (f) => act.reduce((a, i) => a + (f(i) || 0), 0);
  const totals = {
    influ: act.length,
    followers: sum((i) => i.last && i.last.followers),
    followersDelta: sum((i) => i.delta.followers),
    storyViews: sum((i) => i.last && i.last.story_views),
    profileViews: sum((i) => i.last && i.last.profile_views),
    updatedToday: act.filter((i) => i.last && i.last.day === today()).length,
  };
  return { today: today(), items, totals };
}

async function createInflu(b) {
  await ensureSchema();
  const name = String((b && b.name) || '').trim().slice(0, 60);
  const ig = U.parseInstagram(b && b.handle);
  if (ig.error) return { error: ig.error };
  if (!name) return { error: 'Coloque o nome da influ.' };
  const ex = await D.get('SELECT id FROM influencers WHERE handle = ?', ig.handle);
  if (ex) return { error: `@${ig.handle} já está na lista.` };
  const r = await D.run('INSERT INTO influencers (name, handle, note, active, created_at) VALUES (?, ?, ?, 1, ?)', name, ig.handle, String(b.note || '').trim().slice(0, 200) || null, Date.now());
  return { ok: true, id: r.lastInsertRowid };
}

async function updateInflu(id, b) {
  await ensureSchema();
  const cur = await D.get('SELECT * FROM influencers WHERE id = ?', id);
  if (!cur) return { error: 'Influ não encontrada.', code: 404 };
  let handle = cur.handle;
  if (b.handle !== undefined) {
    const ig = U.parseInstagram(b.handle);
    if (ig.error) return { error: ig.error };
    handle = ig.handle;
    const ex = await D.get('SELECT id FROM influencers WHERE handle = ? AND id <> ?', handle, id);
    if (ex) return { error: `@${handle} já está na lista.` };
  }
  const name = b.name !== undefined ? String(b.name).trim().slice(0, 60) : cur.name;
  if (!name) return { error: 'Coloque o nome da influ.' };
  const note = b.note !== undefined ? (String(b.note).trim().slice(0, 200) || null) : cur.note;
  const active = b.active !== undefined ? (b.active ? 1 : 0) : cur.active;
  await D.run('UPDATE influencers SET name = ?, handle = ?, note = ?, active = ? WHERE id = ?', name, handle, note, active, id);
  return { ok: true };
}

async function deleteInflu(id) {
  await ensureSchema();
  await D.run('DELETE FROM influ_stats WHERE influencer_id = ?', id);
  await D.run('DELETE FROM influencers WHERE id = ?', id);
  return { ok: true };
}

async function saveStats(id, b, userId) {
  await ensureSchema();
  const inf = await D.get('SELECT id FROM influencers WHERE id = ?', id);
  if (!inf) return { error: 'Influ não encontrada.', code: 404 };
  const day = b.day ? String(b.day) : today();
  if (!validDay(day)) return { error: 'Data inválida.' };
  if (day > today()) return { error: 'Não dá pra lançar números de um dia que ainda não chegou.' };
  const vals = {};
  for (const m of METRICS) {
    const n = num(b[m]);
    if (Number.isNaN(n)) return { error: 'Use só números (ex.: 12500 ou 12,5 mil).' };
    vals[m] = n;
  }
  if (METRICS.every((m) => vals[m] == null)) return { error: 'Preencha pelo menos um número.' };
  const note = String(b.note || '').trim().slice(0, 200) || null;
  await D.run(`INSERT INTO influ_stats (influencer_id, day, followers, story_views, profile_views, reach, note, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(influencer_id, day) DO UPDATE SET followers = excluded.followers, story_views = excluded.story_views,
      profile_views = excluded.profile_views, reach = excluded.reach, note = excluded.note, created_at = excluded.created_at, created_by = excluded.created_by`,
  id, day, vals.followers, vals.story_views, vals.profile_views, vals.reach, note, Date.now(), userId || null);
  return { ok: true };
}

async function deleteStats(id) {
  await ensureSchema();
  await D.run('DELETE FROM influ_stats WHERE id = ?', id);
  return { ok: true };
}

module.exports = { overview, createInflu, updateInflu, deleteInflu, saveStats, deleteStats, num };
