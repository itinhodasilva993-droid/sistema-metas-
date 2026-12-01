/* Tarefas automáticas (rodam sozinhas dentro do servidor):
   - Resumo diário para o ADM às 20h
   - Lembrete na quinta às 19h para quem está atrasada na meta
   - Horário de silêncio (23h às 7h): os avisos de "Avaliar perfil" ficam guardados e chegam juntos às 7h
   O Render grátis "dorme" sem visitas; quando acorda, o que ficou para trás é enviado (dentro do mesmo dia/semana). */
const { D, getSettings, setSetting } = require('./db');
const U = require('./util');
const Push = require('./push');

const QUIET_START = 23, QUIET_END = 7, SUMMARY_HOUR = 20, REMINDER_WD = 4, REMINDER_HOUR = 19;
const on = (v) => String(v) !== '0';
const dateKey = (p) => `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;

function isQuiet(ms = Date.now()) {
  const h = U.localParts(ms).h;
  return h >= QUIET_START || h < QUIET_END;
}

// Chamado quando uma participante envia perfis. Envia na hora ou guarda para as 7h.
async function adminNewProfiles(who, handles) {
  const s = await getSettings();
  if (on(s.quiet_hours) && isQuiet()) {
    let q = [];
    try { q = JSON.parse(s.quiet_queue || '[]'); } catch { q = []; }
    for (const h of handles) q.push({ who, handle: h });
    await setSetting('quiet_queue', JSON.stringify(q.slice(-500)));
    return;
  }
  for (const h of handles) {
    await Push.notifyAdmins({ title: 'Avaliar perfil 📲', body: `${who}\n@${h}`, url: '/admin#avaliacao', tag: `novo-perfil-${h}` }).catch(() => {});
  }
}

async function flushQuiet(s) {
  let q = [];
  try { q = JSON.parse(s.quiet_queue || '[]'); } catch { q = []; }
  if (!q.length) return;
  await setSetting('quiet_queue', '[]');
  const names = [...new Set(q.map((x) => x.who))];
  await Push.notifyAdmins({
    title: 'Avaliar perfil 📲',
    body: `${q.length} perfi${q.length === 1 ? 'l chegou' : 's chegaram'} durante a noite\n${names.slice(0, 4).join(', ')}${names.length > 4 ? ' e outras' : ''}`,
    url: '/admin#avaliacao', tag: 'noite',
  });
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

let running = false;
async function tick(rankingFn) {
  if (running) return;
  running = true;
  try {
    const s = await getSettings();
    const p = U.localParts(Date.now());
    const day = dateKey(p);
    if (!isQuiet()) await flushQuiet(s);
    if (on(s.auto_summary) && p.h >= SUMMARY_HOUR && s.last_summary !== day) {
      await setSetting('last_summary', day);
      await dailySummary(rankingFn);
    }
    const week = String(U.weekRange().start);
    const late = (p.wd === REMINDER_WD && p.h >= REMINDER_HOUR) || (p.wd === REMINDER_WD + 1 && p.h < 21);
    if (on(s.auto_reminder) && late && s.last_reminder !== week) {
      await setSetting('last_reminder', week);
      await behindReminder(rankingFn);
    }
  } catch (e) {
    console.error('  Falha nas tarefas automáticas:', e.message);
  } finally { running = false; }
}

function start(rankingFn) {
  setTimeout(() => tick(rankingFn), 15000).unref();
  setInterval(() => tick(rankingFn), 60000).unref();
}

module.exports = { start, adminNewProfiles, isQuiet };
