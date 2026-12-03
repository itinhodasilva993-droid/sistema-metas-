/**
 * Envia um resumo dos números do sistema para o Escritório GR (painel virtual).
 *
 * A cada 3 minutos calcula os mesmos números da Visão geral e grava uma única
 * linha na tabela `metas_painel` do Supabase. O escritório lê essa linha.
 * Só roda se SUPABASE_URL e SUPABASE_SERVICE_KEY estiverem definidos.
 * Nada é lido de volta: o sistema continua funcionando igual sem isso.
 */
const { D, getSettings } = require('./db');
const U = require('./util');

const EVERY_MS = 3 * 60 * 1000;
let timer = null;
let lastError = null;

async function snapshot(rankingFn, labelFn) {
  const settings = await getSettings();
  const range = U.weekRange();
  const ranking = await rankingFn(range);
  const week = await D.get(`SELECT COALESCE(SUM(status='approved'),0) AS approved, COALESCE(SUM(status='rejected'),0) AS rejected,
      COUNT(*) AS sent FROM submissions WHERE created_at >= ? AND created_at < ?`, range.start, range.end);
  const pending = (await D.get("SELECT COUNT(*) AS c FROM submissions WHERE status = 'pending'")).c;
  const today = U.dayStart(Date.now(), 0);
  let prospectsToday = null;
  try {
    const r = await D.get('SELECT COUNT(*) AS c FROM wa_profiles WHERE created_at >= ? AND repeated = 0', today);
    prospectsToday = Number(r.c);
  } catch (e) { /* tabela do WhatsApp ainda não existe */ }
  let influPostando = null;
  try {
    const INF = require('./influ');
    const o = await INF.overview({});
    influPostando = o && o.totals ? o.totals.active : null;
  } catch (e) { /* módulo de influ indisponível */ }
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const start = U.dayStart(Date.now(), i), end = U.dayStart(Date.now(), i - 1);
    const r = await D.get(`SELECT COUNT(*) AS sent, COALESCE(SUM(status='approved'),0) AS approved FROM submissions WHERE created_at >= ? AND created_at < ?`, start, end);
    days.push({ dia: new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, weekday: 'short' }).format(start).replace('.', ''), enviados: Number(r.sent), aprovados: Number(r.approved) });
  }
  return {
    semana: labelFn(range),
    aprovados: Number(week.approved),
    recusados: Number(week.rejected),
    enviados: Number(week.sent),
    pendentes: Number(pending),
    meta_equipe: ranking.reduce((a, r) => a + (r.goal || 0), 0),
    meta_semanal: Number(settings.weekly_goal) || null,
    participantes: ranking.length,
    bateram: ranking.filter((r) => r.hit).length,
    prospects_hoje: prospectsToday,
    influ_postando: influPostando,
    ranking: ranking.slice(0, 15).map((r) => ({ pos: r.position, nome: r.name, aprovados: Number(r.approved), pendentes: Number(r.pending), meta: r.goal, bateu: !!r.hit })),
    dias: days,
    atualizado: Date.now(),
  };
}

async function push(rankingFn, labelFn) {
  const base = String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SERVICE_KEY;
  const dados = await snapshot(rankingFn, labelFn);
  const res = await fetch(`${base}/rest/v1/metas_painel?on_conflict=id`, {
    method: 'POST',
    headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' },
    body: JSON.stringify({ id: 1, dados, atualizado: new Date(dados.atualizado).toISOString() }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`Supabase respondeu ${res.status}: ${(await res.text()).slice(0, 200)}`);
}

function start(rankingFn, labelFn) {
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) {
    console.log('  · Escritório GR: SUPABASE_URL/SUPABASE_SERVICE_KEY não definidos, painel desligado.');
    return;
  }
  if (timer) return;
  const run = () => push(rankingFn, labelFn).then(() => {
    if (lastError) console.log('  ✔ Escritório GR: painel voltou a atualizar.');
    lastError = null;
  }).catch((e) => {
    const msg = e && e.message ? e.message : String(e);
    if (msg !== lastError) console.error('  ✖ Escritório GR:', msg);
    lastError = msg;
  });
  run();
  timer = setInterval(run, EVERY_MS);
  timer.unref();
  console.log('  ✔ Escritório GR: painel enviando números a cada 3 minutos.');
}

module.exports = { start, snapshot };
