/* Tarefas automáticas (rodam sozinhas dentro do servidor):
   - Resumo do dia para o ADM às 16h e às 22h30
   - Lembrete na quinta às 19h para quem está atrasada na meta
   - Horário de silêncio (23h às 7h): os avisos de "Avaliar perfil" ficam guardados e chegam juntos às 7h
   - Fechamento da semana: à meia-noite de domingo para segunda grava o resultado, a campeã e avisa o ADM
   O Render grátis "dorme" sem visitas; quando acorda, o que ficou para trás é enviado (dentro do mesmo dia/semana). */
const { D, getAllSettings: getSettings, setSetting } = require('./db');
const U = require('./util');
const Push = require('./push');

const QUIET_START = 23, QUIET_END = 7, REMINDER_WD = 4, REMINDER_HOUR = 19;
// Horários do resumo do dia (Brasília): 16h00 e 22h30, em minutos do dia
const SUMMARY_SLOTS = [16 * 60, 22 * 60 + 30];
const on = (v) => String(v) !== '0';
const dateKey = (p) => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;

function isQuiet(ms = Date.now()) {
  const h = U.localParts(ms).h;
  return h >= QUIET_START || h < QUIET_END;
}

// Chamado quando uma participante envia perfis. Envia na hora ou guarda para as 7h.
// opts.title / opts.url: usado pelo bot do WhatsApp (título = nome do grupo)
// A fila da madrugada é lida e regravada; esta trava faz uma mudança por vez
// (sem ela, dois envios ao mesmo tempo podiam apagar o aviso um do outro).
let queueLock = Promise.resolve();
function withQueueLock(fn) {
  const run = queueLock.then(fn, fn);
  queueLock = run.catch(() => {});
  return run;
}
const readQueue = async () => {
  const r = await D.get("SELECT value FROM settings WHERE key = 'quiet_queue'");
  try { const q = JSON.parse((r && r.value) || '[]'); return Array.isArray(q) ? q : []; } catch { return []; }
};

// v43: avisos dos grupos do WhatsApp juntam por grupo (no máximo 1 aviso por grupo a cada 2 min)
const WA_EVERY_MS = 2 * 60000;
const waLast = new Map(); // título -> { at, pending, timer }
function waCoalesce(title, url, count) {
  const st = waLast.get(title) || { at: 0, pending: 0, timer: null };
  waLast.set(title, st);
  st.pending += count;
  const fire = () => {
    st.timer = null; st.at = Date.now();
    const n = st.pending; st.pending = 0;
    if (n > 0) sendEach([{ who: '', handle: '', title, url, body: n > 1 ? `${n} perfis novos` : '' }]);
  };
  const wait = st.at + WA_EVERY_MS - Date.now();
  if (wait <= 0 && !st.timer) fire();
  else if (!st.timer) { st.timer = setTimeout(fire, Math.max(0, wait)); st.timer.unref && st.timer.unref(); }
}

async function adminNewProfiles(who, handles, opts = {}) {
  const s = await getSettings();
  if (opts.silent) return; // perfis recuperados de mensagens antigas: entram no painel sem aviso
  const items = handles.map((h) => ({ who, handle: typeof h === 'string' ? h : h.handle, note: (h && h.note) || '', title: opts.title || '', url: opts.url || '', ...(opts.body !== undefined ? { body: opts.body } : {}) }));
  if (on(s.quiet_hours) && isQuiet()) {
    await withQueueLock(async () => {
      const q = await readQueue();
      q.push(...items);
      await setSetting('quiet_queue', JSON.stringify(q.slice(-500)));
    });
    return;
  }
  if (opts.coalesce) { waCoalesce(opts.title, opts.url, items.length); return; }
  await sendEach(items);
}

// Uma notificação para cada perfil, com um intervalo entre elas para o celular
// mostrar e tocar cada uma separada (sem juntar nem trocar uma pela outra).
const GAP_MS = 2500;
let chain = Promise.resolve();
function sendEach(items) {
  chain = chain.then(async () => {
    for (const [i, it] of items.entries()) {
      if (i) await new Promise((r) => setTimeout(r, GAP_MS));
      await Push.notifyAdmins({ title: it.title || 'Avaliar perfil 📲', body: it.body !== undefined ? it.body : `${it.who}\n@${it.handle}${it.note ? ' ' + it.note : ''}`, url: it.url || '/admin#avaliacao', tag: `novo-perfil-${it.handle}-${Date.now()}` }).catch(() => {});
    }
    await new Promise((r) => setTimeout(r, GAP_MS));
  }).catch(() => {});
  return chain;
}

async function flushQuiet() {
  // lê a fila de novo dentro da trava: o que chegou agora há pouco não se perde
  const q = await withQueueLock(async () => {
    const list = await readQueue();
    if (list.length) await setSetting('quiet_queue', '[]');
    return list;
  });
  if (!q.length) return;
  // v43: de manhã chega UM aviso por grupo/tipo com o total (antes era um por perfil e virava enxurrada)
  const groups = new Map();
  for (const it of q) {
    const k = it.title || 'Avaliar perfil 📲';
    const g = groups.get(k) || { ...it, n: 0 };
    g.n++; groups.set(k, g);
  }
  sendEach([...groups.values()].map((g) => (g.n === 1 ? g : { ...g, body: `${g.n} perfis chegaram de madrugada` })));
}

async function dailySummary(rankingFn) {
  const today = U.dayStart();
  const [pend, appr] = await Promise.all([
    D.get("SELECT COUNT(*) AS c FROM submissions WHERE status = 'pending'"),
    D.get("SELECT COUNT(*) AS c FROM submissions WHERE status = 'approved' AND reviewed_at >= ?", today),
  ]);
  const rank = await rankingFn(U.weekRange());
  const lines = [`Na fila: ${pend.c} · Aprovados hoje: ${appr.c}`];
  if (rank.length) {
    const top = rank[0], low = rank[rank.length - 1];
    lines.push(`Na frente: ${top.name} (${top.approved}/${top.goal})`);
    if (rank.length > 1) lines.push(`Mais atrás: ${low.name} (${low.approved}/${low.goal})`);
    lines.push(`Bateram a meta: ${rank.filter((r) => r.hit).length} de ${rank.length}`);
  }
  await Push.notifyAdmins({ title: 'Resumo do dia 📊', body: lines.join('\n'), url: '/admin#dashboard', tag: 'resumo' });
}

async function behindReminder(rankingFn) {
  const rank = await rankingFn(U.weekRange());
  for (const r of rank) {
    if (r.approved >= r.goal * 0.6) continue; // só quem está bem atrás
    const falta = r.goal - r.approved;
    await Push.notifyUser(r.id, {
      title: 'Bora bater a meta! 🏆',
      body: `Faltam ${falta} perfis pra sua meta de ${r.goal}. Ainda dá tempo até domingo!`,
      url: '/painel', tag: 'lembrete',
    });
  }
}

// Lista da semana com a meta extra alcançada por cada participante (usada no fechamento e na planilha)
async function weekRows(rankingFn, range) {
  const [rank, tiers] = await Promise.all([rankingFn(range), D.all('SELECT name, target, reward FROM tiers ORDER BY target ASC')]);
  return rank.map((r) => {
    const tier = tiers.filter((t) => r.approved >= t.target).pop() || null;
    return { ...r, tier: tier ? tier.name : '', reward: tier ? (tier.reward || '') : '' };
  });
}

async function closeWeek(rankingFn, labelFn, weeksBack = 1, { notify = true } = {}) {
  const range = U.weekRange(Date.now(), weeksBack);
  if (range.end > Date.now()) return null; // semana ainda não acabou
  const exists = await D.get('SELECT week_start FROM week_closings WHERE week_start = ?', range.start);
  if (exists) return null;
  const rows = await weekRows(rankingFn, range);
  if (!rows.length) return null;
  const champ = rows[0].approved > 0 ? rows[0] : null;
  const hit = rows.filter((r) => r.hit).length;
  const total = rows.reduce((a, r) => a + r.approved, 0);
  const label = labelFn(range);
  const data = rows.map((r) => ({ id: r.id, name: r.name, position: r.position, goal: r.goal, approved: r.approved, approved_private: r.approved_private, rejected: r.rejected, pending: r.pending, sent: r.sent, hit: r.hit, tier: r.tier, reward: r.reward }));
  const ins = await D.run(`INSERT OR IGNORE INTO week_closings (week_start, week_end, label, closed_at, champion_name, champion_approved, hit_count, members, total_approved, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, range.start, range.end, label, Date.now(), champ ? champ.name : null, champ ? champ.approved : null, hit, rows.length, total, JSON.stringify(data));
  if (!ins.changes || !notify) return { label };
  const pend = rows.reduce((a, r) => a + r.pending, 0);
  const lines = [champ ? `Campeã: ${champ.name} (${champ.approved} aprovados)` : 'Nenhum perfil aprovado na semana', `Bateram a meta: ${hit} de ${rows.length}`];
  if (pend) lines.push(`Ainda tem ${pend} perfi${pend === 1 ? 'l' : 's'} dessa semana na fila`);
  await Push.notifyAdmins({ title: `Semana fechada 🏁 ${label}`, body: lines.join('\n'), url: '/admin#ranking', tag: 'fechamento' }).catch(() => {});
  if (champ) {
    await Push.notifyUser(champ.id, { title: 'Você foi a campeã da semana! 👑', body: `${champ.approved} perfis aprovados de ${label}. Parabéns!`, url: '/painel', tag: 'campea' }).catch(() => {});
  }
  return { label };
}

let running = false;
async function tick(rankingFn, labelFn) {
  if (running) return;
  running = true;
  try {
    const s = await getSettings();
    const p = U.localParts(Date.now());
    const day = dateKey(p);
    if (!on(s.quiet_hours) || !isQuiet()) await flushQuiet();
    // Se o servidor acordar atrasado, manda só o último horário que já passou (nunca dois de uma vez)
    const nowMin = p.h * 60 + (p.min || 0);
    const slot = SUMMARY_SLOTS.reduce((acc, m, i) => (nowMin >= m ? i : acc), -1);
    const slotKey = `${day}#${slot}`;
    if (on(s.auto_summary) && slot >= 0 && s.last_summary !== slotKey) {
      await setSetting('last_summary', slotKey);
      await dailySummary(rankingFn);
    }
    const week = String(U.weekRange().start);
    const late = (p.wd === REMINDER_WD && p.h >= REMINDER_HOUR) || (p.wd === REMINDER_WD + 1 && p.h < 21);
    if (on(s.auto_reminder) && late && s.last_reminder !== week) {
      await setSetting('last_reminder', week);
      await behindReminder(rankingFn);
    }
    if (on(s.auto_close)) await closeWeek(rankingFn, labelFn, 1);
  } catch (e) {
    console.error('  Falha nas tarefas automáticas:', e.message);
  } finally { running = false; }
}

// Mantém o site acordado: o Render grátis dorme depois de 15 min sem visitas.
// O próprio servidor visita o endereço público a cada 10 min (passa pelo Render, então conta como visita).
// Se mesmo assim ele dormir (ex.: reinício do Render), o robô do GitHub (.github/workflows/manter-acordado.yml) acorda de novo.
function keepAwake() {
  const base = process.env.KEEP_AWAKE_URL || process.env.RENDER_EXTERNAL_URL;
  if (!base || process.env.KEEP_AWAKE === '0') return;
  const url = base.replace(/\/+$/, '') + '/api/ping';
  const ping = () => fetch(url, { headers: { 'User-Agent': 'metas-keep-awake' } }).catch(() => {});
  setInterval(ping, 10 * 60 * 1000).unref();
  console.log('  Mantendo o site acordado (ping a cada 10 min).');
}

function start(rankingFn, labelFn) {
  setTimeout(() => tick(rankingFn, labelFn), 15000).unref();
  setInterval(() => tick(rankingFn, labelFn), 60000).unref();
  keepAwake();
}

module.exports = { start, adminNewProfiles, isQuiet, closeWeek, weekRows };
