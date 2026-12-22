'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const { D, ready, getSettings, setSetting } = require('./db');
const U = require('./util');
const Push = require('./push');
const Jobs = require('./jobs');
const WA = require('./whatsapp');
const INF = require('./influ');

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = process.env.NODE_ENV === 'production';
const SETUP_TOKEN = process.env.SETUP_TOKEN || '';
const SESSION_DAYS = 30;
const PUBLIC = path.join(__dirname, '..', 'public');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1); // necessário atrás de proxy (Render, Railway, Nginx...)
app.use(express.json({ limit: '200kb' }));
// Ping leve (não usa o banco): usado para manter o site acordado no Render grátis
app.get('/api/ping', (req, res) => { res.set('Cache-Control', 'no-store'); res.type('text').send('ok'); });
app.use(async (req, res, next) => {
  try { await ready(); } catch (e) { console.error('Banco indisponível:', e.message); return res.status(503).send('Banco de dados indisponível. Tente de novo em instantes.'); }
  next();
});

// Cabeçalhos de segurança
app.use(async (req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  if (IS_PROD) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});

// ---------------- Sessões ----------------
function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = Date.now();
  const expires = now + SESSION_DAYS * 86400000;
  await D.run('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', sha(token), userId, now, expires);
  res.setHeader('Set-Cookie',
    `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS * 86400}${IS_PROD ? '; Secure' : ''}`);
}

async function clearSession(req, res) {
  const token = parseCookies(req.headers.cookie).sid;
  if (token) await D.run('DELETE FROM sessions WHERE id = ?', sha(token));
  res.setHeader('Set-Cookie', `sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${IS_PROD ? '; Secure' : ''}`);
}

app.use(async (req, res, next) => {
  req.user = null;
  const token = parseCookies(req.headers.cookie).sid;
  if (token) {
    const row = await D.get(`
      SELECT u.id, u.name, u.username, u.role, u.active, u.must_change_password, u.weekly_goal, s.expires_at
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`, sha(token));
    if (row && row.expires_at > Date.now() && row.active) req.user = row;
  }
  next();
});

// Proteção CSRF: toda escrita na API precisa do cabeçalho enviado pelo nosso JS
app.use('/api', async (req, res, next) => {
  if (req.method !== 'GET' && req.get('X-Requested-With') !== 'fetch') {
    return res.status(403).json({ error: 'Requisição bloqueada.' });
  }
  next();
});

const needsSetup = async () => (await D.get("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'")).c === 0;
const publicUser = (u) => u && ({
  id: u.id, name: u.name, username: u.username, role: u.role, mustChangePassword: !!u.must_change_password,
});
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Faça login para continuar.' });
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Faça login para continuar.' });
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Acesso restrito ao ADM.' });
  next();
}
function requireMember(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Faça login para continuar.' });
  if (req.user.role !== 'member') return res.status(403).json({ error: 'Área exclusiva das participantes.' });
  next();
}
const bad = (res, msg, code = 400) => res.status(code).json({ error: msg });

// Limite de tentativas de login (memória)
const attempts = new Map();
function tooMany(key) {
  const a = attempts.get(key);
  if (!a) return false;
  if (Date.now() - a.first > 15 * 60000) { attempts.delete(key); return false; }
  return a.count >= 10;
}
function failAttempt(key) {
  const a = attempts.get(key);
  if (!a || Date.now() - a.first > 15 * 60000) attempts.set(key, { count: 1, first: Date.now() });
  else a.count++;
}

// ---------------- Cálculos de meta ----------------
function goalFor(user, settings) {
  return user.weekly_goal || settings.weekly_goal;
}

// Perfil privado = marcado à mão pelo ADM ou, sem marcação, o que a última busca do Apify viu.
// Os privados aprovados contam na meta como os outros; aqui só são contados à parte.
const PRIVATE_SQL = `COALESCE(s.is_private, (SELECT p.is_private FROM profile_stats p
  WHERE p.handle = s.handle AND p.source = 'apify' AND p.is_private IS NOT NULL ORDER BY p.created_at DESC LIMIT 1), 0)`;
const kindCond = (kind) => (kind === 'privado' ? `${PRIVATE_SQL} = 1` : kind === 'normal' ? `${PRIVATE_SQL} = 0` : null);

async function weeklyRanking(range) {
  await INF.ensureSchema(); // PRIVATE_SQL lê a tabela profile_stats
  const settings = (await getSettings());
  const rows = await D.all(`
    SELECT u.id, u.name, u.weekly_goal,
      COALESCE(SUM(CASE WHEN s.status = 'approved' THEN 1 ELSE 0 END), 0) AS approved,
      COALESCE(SUM(CASE WHEN s.status = 'approved' AND ${PRIVATE_SQL} = 1 THEN 1 ELSE 0 END), 0) AS approved_private,
      COALESCE(SUM(CASE WHEN s.status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
      COALESCE(SUM(CASE WHEN s.status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
      COUNT(s.id) AS sent
    FROM users u
    LEFT JOIN submissions s ON s.user_id = u.id AND s.created_at >= ? AND s.created_at < ?
    WHERE u.role = 'member' AND u.active = 1
    GROUP BY u.id
    ORDER BY approved DESC, sent DESC, u.name COLLATE NOCASE ASC`, range.start, range.end);
  let pos = 0, last = null;
  return rows.map((r, i) => {
    if (r.approved !== last) { pos = i + 1; last = r.approved; }
    const goal = goalFor(r, settings);
    return { ...r, goal, position: pos, percent: Math.min(100, Math.round((r.approved / goal) * 100)), hit: r.approved >= goal };
  });
}

function weekLabel(range) {
  const f = new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, day: '2-digit', month: '2-digit' });
  return `${f.format(range.start)} a ${f.format(range.end - 1)}`;
}

// ---------------- Destaque semanal ----------------
// Campeã = quem mais teve perfis aprovados na semana (empate: quem chegou nesse número primeiro).
// Bateu a meta primeiro = quem enviou antes o perfil aprovado que completou a própria meta.
// Tudo é calculado dos envios, então aprovações feitas depois (na segunda) também entram.
const HIGHLIGHT_WEEKS = 8;
async function weeklyHighlights() {
  const settings = await getSettings();
  const ranges = [];
  for (let i = 0; i <= HIGHLIGHT_WEEKS; i++) ranges.push(U.weekRange(Date.now(), i));
  const rows = await D.all(`SELECT s.user_id, s.created_at, u.name, u.weekly_goal
    FROM submissions s JOIN users u ON u.id = s.user_id
    WHERE s.status = 'approved' AND u.role = 'member' AND s.created_at >= ? AND s.created_at < ?
    ORDER BY s.created_at ASC, s.id ASC`, ranges[HIGHLIGHT_WEEKS].start, ranges[0].end);
  const weeks = ranges.map((r) => ({ range: r, people: new Map() }));
  for (const row of rows) {
    const w = weeks.find((x) => row.created_at >= x.range.start && row.created_at < x.range.end);
    if (!w) continue;
    let p = w.people.get(row.user_id);
    if (!p) { p = { id: row.user_id, name: row.name, goal: row.weekly_goal || settings.weekly_goal, times: [] }; w.people.set(row.user_id, p); }
    p.times.push(row.created_at);
  }
  const out = weeks.map((w, i) => {
    const people = [...w.people.values()];
    let champion = null, first = null;
    for (const p of people) {
      const n = p.times.length, at = p.times[n - 1];
      if (!champion || n > champion.approved || (n === champion.approved && at < champion.at)) champion = { id: p.id, name: p.name, approved: n, at };
      if (n >= p.goal) {
        const hitAt = p.times[p.goal - 1];
        if (!first || hitAt < first.at) first = { id: p.id, name: p.name, goal: p.goal, at: hitAt };
      }
    }
    return { weeksBack: i, label: weekLabel(w.range), start: w.range.start, champion, first, hitCount: people.filter((p) => p.times.length >= p.goal).length };
  });
  return { current: out[0], last: out[1], history: out.slice(1).filter((w) => w.champion) };
}

// ---------------- Rotas: estado / setup / login ----------------
app.get('/api/state', async (req, res) => {
  const s = (await getSettings());
  res.json({ needsSetup: (await needsSetup()), setupTokenRequired: !!SETUP_TOKEN, user: publicUser(req.user), siteName: s.site_name });
});

app.post('/api/setup', async (req, res) => {
  if (!(await needsSetup())) return bad(res, 'A conta ADM já foi criada.', 409);
  const { name, username, password, token } = req.body || {};
  if (SETUP_TOKEN) {
    const a = Buffer.from(String(token || '')), b = Buffer.from(SETUP_TOKEN);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return bad(res, 'Código de configuração incorreto.', 403);
  }
  const uname = String(username || '').trim().toLowerCase();
  if (!String(name || '').trim()) return bad(res, 'Informe seu nome.');
  if (!/^[a-z0-9._-]{3,30}$/.test(uname)) return bad(res, 'Usuário: 3 a 30 caracteres (letras, números, ponto, traço).');
  const pwErr = U.validatePassword(password);
  if (pwErr) return bad(res, pwErr);
  const r = await D.run(`INSERT INTO users (name, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)`, String(name).trim().slice(0, 60), uname, U.hashPassword(password), Date.now());
  await createSession(res, Number(r.lastInsertRowid));
  res.json({ ok: true, redirect: '/admin' });
});

// ---------------- Recuperar acesso do ADM (usa o SETUP_TOKEN do servidor) ----------------
const recoverTries = new Map();
function recoverBlocked(ip) {
  const a = recoverTries.get(ip);
  if (!a) return false;
  if (Date.now() - a.first > 15 * 60000) { recoverTries.delete(ip); return false; }
  return a.count >= 5;
}
function recoverFail(ip) {
  const a = recoverTries.get(ip);
  if (!a || Date.now() - a.first > 15 * 60000) recoverTries.set(ip, { count: 1, first: Date.now() });
  else a.count++;
}
function recoverTokenOk(token) {
  if (!SETUP_TOKEN) return false;
  const a = crypto.createHash('sha256').update(String(token || '')).digest();
  const b = crypto.createHash('sha256').update(SETUP_TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
}
async function recoverGuard(req, res) {
  if (!SETUP_TOKEN) { bad(res, 'Recuperação desativada: o servidor não tem SETUP_TOKEN configurado.', 403); return false; }
  if (recoverBlocked(req.ip)) { bad(res, 'Muitas tentativas. Aguarde 15 minutos e tente de novo.', 429); return false; }
  if (!recoverTokenOk((req.body || {}).token)) { recoverFail(req.ip); bad(res, 'Código de configuração incorreto.', 403); return false; }
  return true;
}
app.get('/api/recover/state', (req, res) => res.json({ enabled: !!SETUP_TOKEN }));
app.post('/api/recover/check', async (req, res) => {
  if (!(await recoverGuard(req, res))) return;
  const admins = await D.all("SELECT username, name FROM users WHERE role = 'admin' ORDER BY id");
  res.json({ admins });
});
app.post('/api/recover/reset', async (req, res) => {
  if (!(await recoverGuard(req, res))) return;
  const { username, password } = req.body || {};
  const user = await D.get("SELECT * FROM users WHERE role = 'admin' AND username = ?", String(username || '').trim().toLowerCase());
  if (!user) return bad(res, 'Conta ADM não encontrada.', 404);
  const pwErr = U.validatePassword(password);
  if (pwErr) return bad(res, pwErr);
  await D.run('UPDATE users SET password_hash = ?, must_change_password = 0, active = 1 WHERE id = ?', U.hashPassword(password), user.id);
  await D.run('DELETE FROM sessions WHERE user_id = ?', user.id);
  recoverTries.delete(req.ip);
  console.log(`  🔑 Senha do ADM "${user.username}" redefinida pela tela de recuperação.`);
  await createSession(res, user.id);
  res.json({ ok: true, redirect: '/admin' });
});

app.post('/api/login', async (req, res) => {
  const { username, password } = req.body || {};
  const uname = String(username || '').trim().toLowerCase();
  const key = `${req.ip}|${uname}`;
  if (tooMany(key)) return bad(res, 'Muitas tentativas. Aguarde 15 minutos e tente de novo.', 429);
  const user = await D.get('SELECT * FROM users WHERE username = ?', uname);
  const pw = String(password || '');
  // aceita também a senha sem espaços sobrando no começo/fim (autocompletar do PC às vezes coloca)
  const okPw = user && (U.verifyPassword(pw, user.password_hash) || (pw.trim() !== pw && U.verifyPassword(pw.trim(), user.password_hash)));
  if (!okPw) {
    failAttempt(key);
    return bad(res, 'Usuário ou senha incorretos.', 401);
  }
  if (!user.active) return bad(res, 'Sua conta está desativada. Fale com o ADM.', 403);
  attempts.delete(key);
  await D.run('UPDATE users SET last_login_at = ? WHERE id = ?', Date.now(), user.id);
  await D.run('DELETE FROM sessions WHERE expires_at < ?', Date.now());
  await createSession(res, user.id);
  res.json({ ok: true, user: publicUser(user), redirect: user.role === 'admin' ? '/admin' : '/painel' });
});

app.post('/api/logout', async (req, res) => {
  await clearSession(req, res);
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

app.post('/api/me/password', requireAuth, async (req, res) => {
  const { current, next } = req.body || {};
  const user = await D.get('SELECT * FROM users WHERE id = ?', req.user.id);
  if (!U.verifyPassword(String(current || ''), user.password_hash)) return bad(res, 'Senha atual incorreta.');
  const pwErr = U.validatePassword(next);
  if (pwErr) return bad(res, pwErr);
  if (current === next) return bad(res, 'A nova senha precisa ser diferente da atual.');
  await D.run('UPDATE users SET password_hash = ?, must_change_password = 0 WHERE id = ?', U.hashPassword(next), user.id);
  // encerra outras sessões
  const token = parseCookies(req.headers.cookie).sid;
  await D.run('DELETE FROM sessions WHERE user_id = ? AND id != ?', user.id, sha(token || ''));
  res.json({ ok: true });
});

// ---------------- Painel da participante ----------------
app.get('/api/member/overview', requireMember, async (req, res) => {
  const settings = (await getSettings());
  const range = U.weekRange();
  const ranking = await weeklyRanking(range);
  const me = ranking.find((r) => r.id === req.user.id) || { approved: 0, approved_private: 0, pending: 0, rejected: 0, sent: 0, position: null };
  const goal = goalFor(req.user, settings);
  const tiers = (await D.all('SELECT id, name, target, reward FROM tiers ORDER BY target ASC'))
    .map((t) => ({ ...t, hit: me.approved >= t.target }));

  const history = [];
  for (let i = 1; i <= 6; i++) {
    const r = U.weekRange(Date.now(), i);
    const c = (await D.get(`SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND status = 'approved' AND created_at >= ? AND created_at < ?`, req.user.id, r.start, r.end)).c;
    history.push({ label: weekLabel(r), approved: c, hit: c >= goal });
  }
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const start = U.dayStart(Date.now(), i), end = U.dayStart(Date.now(), i - 1);
    const c = (await D.get(`SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND created_at >= ? AND created_at < ?`, req.user.id, start, end)).c;
    days.push({ label: new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, weekday: 'short' }).format(start).replace('.', ''), count: c });
  }
  const total = (await D.get(`SELECT COUNT(*) AS c FROM submissions WHERE user_id = ? AND status = 'approved'`, req.user.id)).c;
  const totalPrivate = (await D.get(`SELECT COUNT(*) AS c FROM submissions s WHERE s.user_id = ? AND s.status = 'approved' AND ${PRIVATE_SQL} = 1`, req.user.id)).c;

  res.json({
    user: publicUser(req.user),
    week: { label: weekLabel(range), start: range.start, end: range.end },
    goal, approved: me.approved, approvedPrivate: me.approved_private, totalApprovedPrivate: totalPrivate, pending: me.pending, rejected: me.rejected, sent: me.sent,
    position: me.position, participants: ranking.length,
    remaining: Math.max(0, goal - me.approved),
    tiers, message: settings.message, siteName: settings.site_name,
    ranking: ranking.map((r) => ({ id: r.id, name: r.name, approved: r.approved, goal: r.goal, position: r.position, percent: r.percent, hit: r.hit, me: r.id === req.user.id })),
    history, days, totalApproved: total,
    highlights: await weeklyHighlights(),
  });
});

app.get('/api/member/submissions', requireMember, async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = 30;
  await INF.ensureSchema();
  const kind = kindCond(req.query.tipo);
  const where = (status ? 'AND s.status = ?' : '') + (kind ? ` AND ${kind}` : '');
  const args = status ? [req.user.id, status] : [req.user.id];
  const items = await D.all(`SELECT s.id, s.url, s.handle, s.status, s.note, s.created_at, s.reviewed_at, ${PRIVATE_SQL} AS is_private FROM submissions s
    WHERE s.user_id = ? ${where} ORDER BY s.created_at DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`, ...args);
  const total = (await D.get(`SELECT COUNT(*) AS c FROM submissions s WHERE s.user_id = ? ${where}`, ...args)).c;
  res.json({ items, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
});

app.post('/api/member/submissions', requireMember, async (req, res) => {
  const raw = String((req.body && req.body.links) || '');
  const lines = raw.split(/[\n,;\s]+/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return bad(res, 'Cole pelo menos um link de perfil.');
  if (lines.length > 100) return bad(res, 'Envie no máximo 100 links por vez.');
  const results = [];
  const seen = new Set();
  await D.tx(async (t) => {
    for (const line of lines) {
      const p = U.parseInstagram(line);
      if (p.error) { results.push({ input: line, ok: false, error: p.error }); continue; }
      if (seen.has(p.handle)) { results.push({ input: line, ok: false, error: 'Repetido nesta lista.' }); continue; }
      seen.add(p.handle);
      const existing = await t.get('SELECT user_id, status FROM submissions WHERE handle = ?', p.handle);
      if (existing) {
        const st = { approved: 'já foi aprovado', rejected: 'já foi reprovado', pending: 'está aguardando avaliação' }[existing.status] || 'já está no sistema';
        results.push({ input: line, handle: p.handle, ok: false, duplicate: true,
          error: existing.user_id === req.user.id
            ? `Perfil duplicado: você já enviou este perfil antes (${st}).`
            : `Perfil duplicado: já foi enviado por outra participante (${st}). Não conta para a meta.` });
        continue;
      }
      await t.run('INSERT INTO submissions (user_id, url, handle, status, created_at) VALUES (?, ?, ?, ?, ?)', req.user.id, p.url, p.handle, 'pending', Date.now());
      results.push({ input: line, handle: p.handle, ok: true });
    }
  });
  const added = results.filter((r) => r.ok);
  res.json({ results, added: added.length });
  if (added.length) {
    const who = req.user.name || req.user.username;
    // um aviso por perfil ("Avaliar perfil 📲" + nome e @); de madrugada fica guardado até as 7h
    Jobs.adminNewProfiles(who, added.map((a) => a.handle)).catch(() => {});
  }
});

// Perfis avaliados desde a última visita (aviso dentro do painel)
app.get('/api/member/updates', requireMember, async (req, res) => {
  const since = Math.max(0, parseInt(req.query.since, 10) || 0);
  const items = await D.all(`SELECT handle, status, note, reviewed_at FROM submissions
    WHERE user_id = ? AND status IN ('approved', 'rejected') AND reviewed_at > ? ORDER BY reviewed_at DESC LIMIT 50`, req.user.id, since);
  res.json({ items, now: Date.now() });
});

// ---------------- Notificações ----------------
app.get('/api/push/key', requireAuth, async (req, res) => {
  res.json({ publicKey: await Push.publicKey(), devices: await Push.countFor(req.user.id) });
});
app.post('/api/push/subscribe', requireAuth, async (req, res) => {
  try { await Push.subscribe(req.user.id, (req.body || {}).subscription, req.get('user-agent')); }
  catch (e) { return bad(res, e.message); }
  res.json({ ok: true, devices: await Push.countFor(req.user.id) });
});
app.post('/api/push/unsubscribe', requireAuth, async (req, res) => {
  await Push.unsubscribe(req.user.id, (req.body || {}).endpoint);
  res.json({ ok: true });
});
app.post('/api/push/test', requireAuth, async (req, res) => {
  const admin = req.user.role === 'admin';
  const n = await Push.notifyUser(req.user.id, admin
    ? { title: 'Avaliar perfil 📲', body: 'Nome da participante\n@perfil', url: '/admin#avaliacao', tag: 'teste' }
    : { title: 'Notificações ativadas ✅', body: 'Você vai receber um aviso quando seus perfis forem aprovados ou reprovados.', url: '/painel#envios', tag: 'teste' });
  res.json({ ok: true, sent: n });
});

// ---------------- Ranking (ADM e participantes) ----------------
app.get('/api/ranking', requireAuth, async (req, res) => {
  const weeksBack = Math.max(0, Math.min(52, parseInt(req.query.weeksBack, 10) || 0));
  const range = U.weekRange(Date.now(), weeksBack);
  res.json({ week: weekLabel(range), ranking: (await weeklyRanking(range)).map((r) => ({
    id: r.id, name: r.name, approved: r.approved, goal: r.goal, position: r.position, percent: r.percent, hit: r.hit,
    ...(req.user.role === 'admin' ? { approved_private: r.approved_private, pending: r.pending, rejected: r.rejected, sent: r.sent } : {}),
  })) });
});

// ---------------- Painel ADM ----------------
app.get('/api/admin/dashboard', requireAdmin, async (req, res) => {
  const settings = (await getSettings());
  const range = U.weekRange();
  const ranking = await weeklyRanking(range);
  const pending = (await D.get("SELECT COUNT(*) AS c FROM submissions WHERE status = 'pending'")).c;
  const week = await D.get(`SELECT
      COALESCE(SUM(status='approved'),0) AS approved, COALESCE(SUM(status='rejected'),0) AS rejected,
      COALESCE(SUM(status='pending'),0) AS pending, COUNT(*) AS sent
    FROM submissions WHERE created_at >= ? AND created_at < ?`, range.start, range.end);
  const weekPrivate = (await D.get(`SELECT COUNT(*) AS c FROM submissions s
    WHERE s.status = 'approved' AND s.created_at >= ? AND s.created_at < ? AND ${PRIVATE_SQL} = 1`, range.start, range.end)).c;
  // mesma altura da semana passada (para comparar: ▲ ou ▼)
  const prev = U.weekRange(Date.now(), 1);
  const lastSoFar = (await D.get(`SELECT COALESCE(SUM(status='approved'),0) AS approved, COUNT(*) AS sent
    FROM submissions WHERE created_at >= ? AND created_at < ?`, prev.start, prev.start + (Date.now() - range.start))) || { approved: 0, sent: 0 };
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const start = U.dayStart(Date.now(), i), end = U.dayStart(Date.now(), i - 1);
    const r = await D.get(`SELECT COUNT(*) AS sent, COALESCE(SUM(status='approved'),0) AS approved FROM submissions WHERE created_at >= ? AND created_at < ?`, start, end);
    days.push({ label: new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, weekday: 'short', day: '2-digit' }).format(start).replace('.', ''), ...r });
  }
  const recent = await D.all(`SELECT s.id, s.handle, s.url, s.status, s.created_at, u.name AS user_name
    FROM submissions s JOIN users u ON u.id = s.user_id ORDER BY s.created_at DESC LIMIT 8`);
  res.json({
    week: { label: weekLabel(range) }, goal: settings.weekly_goal, pendingTotal: pending,
    weekTotals: { ...week, approvedPrivate: weekPrivate }, lastWeekSoFar: lastSoFar, teamGoal: ranking.reduce((a, r) => a + (r.goal || 0), 0),
    weekProgress: Math.min(1, (Date.now() - range.start) / (range.end - range.start)),
    members: ranking.length, hitCount: ranking.filter((r) => r.hit).length,
    ranking, days, recent,
    highlights: await weeklyHighlights(),
  });
});

app.get('/api/admin/users', requireAdmin, async (req, res) => {
  await INF.ensureSchema();
  const range = U.weekRange();
  const users = await D.all(`SELECT u.id, u.name, u.username, u.role, u.active, u.must_change_password, u.weekly_goal, u.created_at, u.last_login_at,
      (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id AND s.status='approved' AND s.created_at >= ? AND s.created_at < ?) AS week_approved,
      (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id AND s.status='approved' AND s.created_at >= ? AND s.created_at < ? AND ${PRIVATE_SQL} = 1) AS week_private,
      (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id AND s.status='approved') AS total_approved,
      (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id AND s.status='approved' AND ${PRIVATE_SQL} = 1) AS total_private,
      (SELECT COUNT(*) FROM submissions s WHERE s.user_id = u.id AND s.status='pending') AS pending
    FROM users u WHERE u.role = 'member' ORDER BY u.active DESC, u.name COLLATE NOCASE`, range.start, range.end, range.start, range.end);
  res.json({ users, defaultGoal: (await getSettings()).weekly_goal });
});

app.post('/api/admin/users', requireAdmin, async (req, res) => {
  const { name, username, password, weeklyGoal } = req.body || {};
  const nm = String(name || '').trim();
  const uname = String(username || '').trim().toLowerCase();
  if (!nm) return bad(res, 'Informe o nome.');
  if (!/^[a-z0-9._-]{3,30}$/.test(uname)) return bad(res, 'Usuário: 3 a 30 caracteres (letras minúsculas, números, ponto, traço).');
  if (await D.get('SELECT 1 FROM users WHERE username = ?', uname)) return bad(res, 'Esse usuário já existe.', 409);
  const pw = password ? String(password) : U.randomPassword();
  const pwErr = U.validatePassword(pw);
  if (pwErr) return bad(res, pwErr);
  const goal = weeklyGoal ? Math.max(1, Math.min(10000, parseInt(weeklyGoal, 10) || 0)) || null : null;
  const r = await D.run(`INSERT INTO users (name, username, password_hash, role, must_change_password, weekly_goal, created_at)
    VALUES (?, ?, ?, 'member', 1, ?, ?)`, nm.slice(0, 60), uname, U.hashPassword(pw), goal, Date.now());
  res.json({ ok: true, id: Number(r.lastInsertRowid), username: uname, password: pw });
});

app.patch('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const user = await D.get("SELECT * FROM users WHERE id = ? AND role = 'member'", id);
  if (!user) return bad(res, 'Conta não encontrada.', 404);
  const b = req.body || {};
  const out = { ok: true };
  if (b.name !== undefined) {
    const nm = String(b.name).trim();
    if (!nm) return bad(res, 'Nome vazio.');
    await D.run('UPDATE users SET name = ? WHERE id = ?', nm.slice(0, 60), id);
  }
  if (b.active !== undefined) {
    await D.run('UPDATE users SET active = ? WHERE id = ?', b.active ? 1 : 0, id);
    if (!b.active) await D.run('DELETE FROM sessions WHERE user_id = ?', id);
  }
  if (b.weeklyGoal !== undefined) {
    const g = b.weeklyGoal === null || b.weeklyGoal === '' ? null : Math.max(1, Math.min(10000, parseInt(b.weeklyGoal, 10) || 1));
    await D.run('UPDATE users SET weekly_goal = ? WHERE id = ?', g, id);
  }
  if (b.resetPassword) {
    const pw = typeof b.resetPassword === 'string' && b.resetPassword.length >= 6 ? b.resetPassword : U.randomPassword();
    await D.run('UPDATE users SET password_hash = ?, must_change_password = 1 WHERE id = ?', U.hashPassword(pw), id);
    await D.run('DELETE FROM sessions WHERE user_id = ?', id);
    out.password = pw;
    out.username = user.username;
  }
  res.json(out);
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  const r = await D.run("DELETE FROM users WHERE id = ? AND role = 'member'", id);
  if (!r.changes) return bad(res, 'Conta não encontrada.', 404);
  res.json({ ok: true });
});

app.get('/api/admin/submissions', requireAdmin, async (req, res) => {
  const status = ['pending', 'approved', 'rejected'].includes(req.query.status) ? req.query.status : null;
  const userId = parseInt(req.query.user, 10) || null;
  const q = String(req.query.q || '').trim().toLowerCase().replace(/^@/, '');
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = 40;
  const cond = [], args = [];
  if (status) { cond.push('s.status = ?'); args.push(status); }
  if (userId) { cond.push('s.user_id = ?'); args.push(userId); }
  if (q) { cond.push('(s.handle LIKE ? OR u.name LIKE ?)'); args.push(`%${q}%`, `%${q}%`); }
  await INF.ensureSchema();
  const kind = kindCond(req.query.tipo);
  if (kind) cond.push(kind);
  const where = cond.length ? 'WHERE ' + cond.join(' AND ') : '';
  const order = status === 'pending' ? 'ASC' : 'DESC';
  const items = await D.all(`SELECT s.id, s.url, s.handle, s.status, s.note, s.created_at, s.reviewed_at, ${PRIVATE_SQL} AS is_private, u.id AS user_id, u.name AS user_name
    FROM submissions s JOIN users u ON u.id = s.user_id ${where}
    ORDER BY s.created_at ${order} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, ...args);
  const total = (await D.get(`SELECT COUNT(*) AS c FROM submissions s JOIN users u ON u.id = s.user_id ${where}`, ...args)).c;
  res.json({ items, total, page, pages: Math.max(1, Math.ceil(total / limit)) });
});

async function review(ids, status, note, adminId) {
  let n = 0;
  await D.tx(async (t) => {
    for (const id of ids) {
      n += (await t.run('UPDATE submissions SET status = ?, note = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?', status, note || null, Date.now(), adminId, id)).changes;
    }
  });
  return n;
}

app.post('/api/admin/submissions/review', requireAdmin, async (req, res) => {
  const { ids, status, note } = req.body || {};
  if (!['approved', 'rejected', 'pending'].includes(status)) return bad(res, 'Status inválido.');
  const list = (Array.isArray(ids) ? ids : [ids]).map((x) => parseInt(x, 10)).filter(Boolean).slice(0, 500);
  if (!list.length) return bad(res, 'Nenhum perfil selecionado.');
  const before = status === 'pending' ? [] : await D.all(`SELECT id, user_id, handle FROM submissions WHERE status != ? AND id IN (${list.map(() => '?').join(',')})`, status, ...list);
  const cleanNote = status === 'pending' ? null : String(note || '').slice(0, 300);
  const n = await review(list, status, cleanNote, req.user.id);
  res.json({ ok: true, updated: n });
  // avisa cada participante sobre os perfis dela que mudaram
  const byUser = new Map();
  for (const r of before) { if (!byUser.has(r.user_id)) byUser.set(r.user_id, []); byUser.get(r.user_id).push(r.handle); }
  for (const [uid, handles] of byUser) {
    const ok = status === 'approved', one = handles.length === 1;
    Push.notifyUser(uid, {
      title: ok ? (one ? 'Perfil aprovado ✅' : `${handles.length} perfis aprovados ✅`) : (one ? 'Perfil reprovado ❌' : `${handles.length} perfis reprovados ❌`),
      body: (one ? `@${handles[0]} foi ${ok ? 'aprovado' : 'reprovado'}.` : `${handles.slice(0, 3).map((h) => '@' + h).join(', ')}${handles.length > 3 ? ' e outros' : ''} foram ${ok ? 'aprovados' : 'reprovados'}.`)
        + (ok ? ' Já conta na sua meta!' : (cleanNote ? ` Motivo: ${cleanNote}` : '')),
      url: '/painel#envios', tag: 'avaliacao-' + status,
    });
  }
});

// Marca à mão se o perfil é privado ou normal (vale mais que a busca do Apify)
app.put('/api/admin/submissions/:id/private', requireAdmin, async (req, res) => {
  const value = (req.body || {}).private;
  if (typeof value !== 'boolean') return bad(res, 'Informe se o perfil é privado.');
  const r = await D.run('UPDATE submissions SET is_private = ? WHERE id = ?', value ? 1 : 0, parseInt(req.params.id, 10));
  if (!r.changes) return bad(res, 'Envio não encontrado.', 404);
  res.json({ ok: true, private: value });
});

app.delete('/api/admin/submissions/:id', requireAdmin, async (req, res) => {
  const r = await D.run('DELETE FROM submissions WHERE id = ?', parseInt(req.params.id, 10));
  if (!r.changes) return bad(res, 'Envio não encontrado.', 404);
  res.json({ ok: true });
});

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  res.json({ settings: (await getSettings()), tiers: await D.all('SELECT * FROM tiers ORDER BY target ASC') });
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  const b = req.body || {};
  if (b.weekly_goal !== undefined) {
    const g = parseInt(b.weekly_goal, 10);
    if (!(g >= 1 && g <= 10000)) return bad(res, 'Meta semanal inválida.');
    await setSetting('weekly_goal', g);
  }
  if (b.site_name !== undefined) await setSetting('site_name', String(b.site_name).trim().slice(0, 40) || 'Metas GR');
  if (b.message !== undefined) await setSetting('message', String(b.message).slice(0, 500));
  for (const k of ['auto_summary', 'auto_reminder', 'quiet_hours', 'auto_close']) if (b[k] !== undefined) await setSetting(k, b[k] === '1' || b[k] === true || b[k] === 'on' ? '1' : '0');
  res.json({ ok: true, settings: (await getSettings()) });
});

app.post('/api/admin/tiers', requireAdmin, async (req, res) => {
  const { name, target, reward } = req.body || {};
  const t = parseInt(target, 10);
  if (!String(name || '').trim()) return bad(res, 'Dê um nome para a meta.');
  if (!(t >= 1 && t <= 10000)) return bad(res, 'Quantidade inválida.');
  await D.run('INSERT INTO tiers (name, target, reward, created_at) VALUES (?, ?, ?, ?)', String(name).trim().slice(0, 40), t, String(reward || '').trim().slice(0, 80), Date.now());
  res.json({ ok: true });
});

app.delete('/api/admin/tiers/:id', requireAdmin, async (req, res) => {
  await D.run('DELETE FROM tiers WHERE id = ?', parseInt(req.params.id, 10));
  res.json({ ok: true });
});

// ---------------- Histórico de metas (só ADM) ----------------
// Uma entrada por semana já encerrada, com o resultado de cada participante.
// Aprovados vêm sempre dos envios (aprovação atrasada também entra). A meta é a que valia no
// fechamento da semana; se a semana não foi fechada, usa a meta atual.
const GOAL_WEEKS_PAGE = 8;
async function goalHistoryWeek(range, users, settings) {
  const [counts, closing] = await Promise.all([
    D.all(`SELECT s.user_id AS id, SUM(s.status = 'approved') AS approved,
        SUM(CASE WHEN s.status = 'approved' AND ${PRIVATE_SQL} = 1 THEN 1 ELSE 0 END) AS approved_private,
        SUM(s.status = 'pending') AS pending, SUM(s.status = 'rejected') AS rejected, COUNT(*) AS sent
      FROM submissions s WHERE s.created_at >= ? AND s.created_at < ? GROUP BY s.user_id`, range.start, range.end),
    D.get('SELECT data FROM week_closings WHERE week_start = ?', range.start),
  ]);
  let closed = [];
  try { closed = JSON.parse((closing && closing.data) || '[]'); } catch { /* fechamento ilegível: segue com os envios */ }
  const closedById = new Map(closed.map((c) => [c.id, c]));
  const countById = new Map(counts.map((c) => [c.id, c]));
  const none = { approved: 0, approved_private: 0, pending: 0, rejected: 0, sent: 0 };
  const people = users
    .filter((u) => countById.has(u.id) || closedById.has(u.id) || (!closing && u.active && u.created_at < range.end))
    .map((u) => ({ ...none, ...countById.get(u.id), id: u.id, name: u.name, goal: (closedById.get(u.id) || {}).goal || goalFor(u, settings) }));
  // conta excluída depois: os envios foram apagados junto, então vale o que ficou guardado no fechamento
  for (const c of closed) {
    if (users.some((u) => u.id === c.id)) continue;
    people.push({ id: c.id, name: c.name, goal: c.goal, approved: c.approved, approved_private: c.approved_private || 0, pending: 0, rejected: c.rejected || 0, sent: c.sent || 0, removed: true });
  }
  people.sort((a, b) => b.approved - a.approved || b.sent - a.sent || a.name.localeCompare(b.name, 'pt-BR'));
  let pos = 0, last = null;
  const rows = people.map((p, i) => {
    if (p.approved !== last) { pos = i + 1; last = p.approved; }
    return { ...p, position: pos, percent: Math.min(100, Math.round((p.approved / p.goal) * 100)), hit: p.approved >= p.goal };
  });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  return { start: range.start, label: weekLabel(range), approved: sum('approved'), approvedPrivate: sum('approved_private'),
    goal: sum('goal'), hitCount: rows.filter((r) => r.hit).length, rows };
}

app.get('/api/admin/goal-history', requireAdmin, async (req, res) => {
  await INF.ensureSchema(); // PRIVATE_SQL lê a tabela profile_stats
  const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
  const [settings, users, firstSub, firstClosing] = await Promise.all([
    getSettings(),
    D.all("SELECT id, name, active, weekly_goal, created_at FROM users WHERE role = 'member'"),
    D.get('SELECT MIN(created_at) AS at FROM submissions'),
    D.get('SELECT MIN(week_start) AS at FROM week_closings'),
  ]);
  const first = Math.min(...[firstSub, firstClosing].map((r) => (r && r.at) || Infinity));
  const ranges = [];
  let more = false;
  for (let i = skip + 1; ; i++) {
    const range = U.weekRange(Date.now(), i);
    if (range.end <= first) break; // antes do primeiro envio não tem nada para mostrar
    if (ranges.length === GOAL_WEEKS_PAGE) { more = true; break; }
    ranges.push({ ...range, weeksBack: i });
  }
  const weeks = await Promise.all(ranges.map(async (r) => ({ weeksBack: r.weeksBack, ...(await goalHistoryWeek(r, users, settings)) })));
  res.json({ weeks, more, next: skip + ranges.length });
});

// ---------------- Fechamento semanal e planilha ----------------
app.get('/api/admin/closings', requireAdmin, async (req, res) => {
  const rows = await D.all('SELECT week_start, week_end, label, closed_at, champion_name, champion_approved, hit_count, members, total_approved FROM week_closings ORDER BY week_start DESC LIMIT 26');
  const cur = U.weekRange(), last = U.weekRange(Date.now(), 1);
  const lastClosed = rows.some((r) => r.week_start === last.start);
  const settings = await getSettings();
  res.json({
    current: { week_start: cur.start, label: weekLabel(cur) },
    last: { week_start: last.start, label: weekLabel(last), closed: lastClosed },
    autoClose: String(settings.auto_close) !== '0',
    closings: rows,
  });
});

app.post('/api/admin/closings/close', requireAdmin, async (req, res) => {
  const r = await Jobs.closeWeek(weeklyRanking, weekLabel, 1, { notify: false });
  res.json({ ok: true, closed: !!r });
});

const csvCell = (v) => {
  const t = v === null || v === undefined ? '' : String(v);
  const safe = /^[=+\-@]/.test(t) ? "'" + t : t; // evita fórmulas ao abrir no Excel
  return /[";\r\n]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
};
const toCsv = (rows) => '\ufeff' + rows.map((r) => r.map(csvCell).join(';')).join('\r\n') + '\r\n';

app.get('/api/admin/planilha', requireAdmin, async (req, res) => {
  await INF.ensureSchema();
  const startMs = parseInt(req.query.semana, 10);
  const range = U.weekRange(Number.isFinite(startMs) && startMs > 0 ? startMs + 3600000 : Date.now());
  const label = weekLabel(range);
  const f = new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, day: '2-digit', month: '2-digit', year: 'numeric' });
  const fDay = (ms) => f.format(ms).replace(/\//g, '-');
  let csv, name;
  if (req.query.tipo === 'perfis') {
    const items = await D.all(`SELECT u.name, s.handle, s.url, s.created_at, s.reviewed_at, ${PRIVATE_SQL} AS is_private FROM submissions s JOIN users u ON u.id = s.user_id
      WHERE s.status = 'approved' AND s.created_at >= ? AND s.created_at < ? ORDER BY u.name COLLATE NOCASE, s.created_at`, range.start, range.end);
    const dt = new Intl.DateTimeFormat('pt-BR', { timeZone: U.TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    csv = toCsv([['Participante', 'Perfil (@)', 'Tipo', 'Link', 'Enviado em', 'Aprovado em'],
      ...items.map((i) => [i.name, i.handle, i.is_private ? 'Privado' : 'Normal', i.url, dt.format(i.created_at), i.reviewed_at ? dt.format(i.reviewed_at) : ''])]);
    name = `perfis-aprovados-${fDay(range.start)}.csv`;
  } else {
    const rows = await Jobs.weekRows(weeklyRanking, range);
    csv = toCsv([[`Semana ${label}`], [],
      ['Posição', 'Participante', 'Meta', 'Aprovados (total)', 'Privados aprovados', 'Recusados', 'Em avaliação', 'Enviados', 'Bateu a meta', 'Meta extra', 'Recompensa', 'Valor a pagar (R$)'],
      ...rows.map((r) => [r.position + 'º', r.name, r.goal, r.approved, r.approved_private, r.rejected, r.pending, r.sent, r.hit ? 'SIM' : 'não', r.tier, r.reward, '']),
      [], ['', 'TOTAL', '', rows.reduce((a, r) => a + r.approved, 0), rows.reduce((a, r) => a + r.approved_private, 0), rows.reduce((a, r) => a + r.rejected, 0), rows.reduce((a, r) => a + r.pending, 0), rows.reduce((a, r) => a + r.sent, 0), `${rows.filter((r) => r.hit).length} de ${rows.length}`]]);
    name = `planilha-semana-${fDay(range.start)}.csv`;
  }
  res.set('Cache-Control', 'no-store');
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="${name}"`);
  res.send(csv);
});

// ---------------- Bot dos grupos de WhatsApp (Z-API / Evolution API) ----------------
// Fica fora de /api porque quem chama é a Z-API (sem login e sem o cabeçalho do nosso JS).
// Protegido pela senha que vai no endereço (?token=...).
const waFails = new Map();
app.post('/webhook/whatsapp', async (req, res) => {
  const ip = req.ip || '';
  const f = waFails.get(ip);
  if (f && f.count >= 20 && Date.now() - f.first < 15 * 60000) return res.status(429).json({ error: 'Muitas tentativas.' });
  const token = req.query.token || req.get('x-webhook-token') || '';
  if (!WA.sameSecret(token, await WA.webhookToken())) {
    if (!f || Date.now() - f.first > 15 * 60000) waFails.set(ip, { count: 1, first: Date.now() }); else f.count++;
    return res.status(401).json({ error: 'Senha do webhook incorreta.' });
  }
  try {
    const r = await WA.handleMessage(req.body);
    res.json({ ok: true, ...r });
  } catch (e) {
    console.error('Webhook WhatsApp:', e && e.message ? e.message : e);
    res.status(500).json({ error: 'Erro ao salvar.' });
  }
});
app.get('/webhook/whatsapp', (req, res) => res.json({ ok: true, info: 'Endereço do bot de WhatsApp. A Z-API envia as mensagens aqui (POST).' }));

const siteOrigin = (req) => (process.env.RENDER_EXTERNAL_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
const waSend = (res, r) => (r && r.error ? bad(res, r.error, r.code || 400) : res.json(r));
app.get('/api/admin/whatsapp', requireAdmin, async (req, res) => res.json(await WA.overview(req.query.day, siteOrigin(req))));
app.get('/api/admin/whatsapp/profiles', requireAdmin, async (req, res) => res.json(await WA.profiles(req.query)));
app.patch('/api/admin/whatsapp/groups/:id', requireAdmin, async (req, res) => waSend(res, await WA.updateGroup(parseInt(req.params.id, 10), req.body)));
app.delete('/api/admin/whatsapp/groups/:id', requireAdmin, async (req, res) => waSend(res, await WA.deleteGroup(parseInt(req.params.id, 10))));
app.post('/api/admin/whatsapp/profiles/:id/status', requireAdmin, async (req, res) => waSend(res, await WA.setStatus(parseInt(req.params.id, 10), (req.body || {}).status, req.user.id)));
// Bot próprio (Baileys): QR code na aba Prospects, sem Z-API
app.get('/api/admin/whatsapp/native', requireAdmin, (req, res) => res.json(require('./wa-native').status()));
app.post('/api/admin/whatsapp/native/start', requireAdmin, async (req, res) => res.json(await require('./wa-native').begin()));
app.post('/api/admin/whatsapp/native/logout', requireAdmin, async (req, res) => res.json(await require('./wa-native').logout()));
app.post('/api/admin/whatsapp/groups', requireAdmin, async (req, res) => waSend(res, await WA.createGroup(req.body)));
app.post('/api/admin/whatsapp/groups/adopt', requireAdmin, async (req, res) => waSend(res, await WA.adoptGroup(String((req.body || {}).chat_id || ''))));
app.post('/api/admin/whatsapp/profiles', requireAdmin, async (req, res) => waSend(res, await WA.addProfiles(req.body)));
app.delete('/api/admin/whatsapp/profiles/:id', requireAdmin, async (req, res) => waSend(res, await WA.deleteProfile(parseInt(req.params.id, 10))));
app.post('/api/admin/whatsapp/token', requireAdmin, async (req, res) => {
  if (process.env.WHATSAPP_WEBHOOK_TOKEN) return bad(res, 'A senha está fixa no Render (WHATSAPP_WEBHOOK_TOKEN). Troque por lá.');
  await WA.rotateToken();
  res.json(await WA.overview(req.query.day, siteOrigin(req)));
});

// ---------- Margem das influ (só ADM) ----------
app.get('/api/admin/influ', requireAdmin, async (req, res) => res.json(await INF.overview(req.query)));
app.post('/api/admin/influ', requireAdmin, async (req, res) => waSend(res, await INF.addProfile(req.body || {})));
app.delete('/api/admin/influ/manual/:handle', requireAdmin, async (req, res) => waSend(res, await INF.removeManual(req.params.handle)));
app.post('/api/admin/influ/stats/:handle', requireAdmin, async (req, res) => waSend(res, await INF.saveStats(req.params.handle, req.body || {}, req.user.id)));
app.post('/api/admin/influ/refresh', requireAdmin, async (req, res) => {
  const info = await INF.autoInfo();
  if (!info.enabled) return bad(res, 'Falta colocar o APIFY_TOKEN no Render.');
  if (info.running) return bad(res, 'Já está atualizando. Aguarde alguns minutos.');
  INF.refreshAll(req.user.id); // roda em segundo plano (pode levar alguns minutos)
  res.json({ ok: true });
});
app.get('/api/admin/influ/peek', requireAdmin, async (req, res) => res.json(await INF.peek(String(req.query.handles || '').split(','))));
app.post('/api/admin/influ/fetch', requireAdmin, async (req, res) => waSend(res, await INF.fetchNow((req.body || {}).handles, req.user.id)));
app.put('/api/admin/influ/queue-mode', requireAdmin, async (req, res) => waSend(res, await INF.setQueueMode((req.body || {}).mode)));
app.put('/api/admin/influ/limit', requireAdmin, async (req, res) => waSend(res, await INF.setLimit((req.body || {}).limit)));
app.delete('/api/admin/influ/stats/:id', requireAdmin, async (req, res) => waSend(res, await INF.deleteStats(parseInt(req.params.id, 10))));

app.use('/api', (req, res) => bad(res, 'Rota não encontrada.', 404));

// ---------------- Páginas ----------------
const page = (file) => (req, res) => { res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); res.sendFile(path.join(PUBLIC, file)); };
app.get('/', async (req, res) => {
  if ((await needsSetup())) return res.redirect('/setup');
  if (!req.user) return res.redirect('/login');
  res.redirect(req.user.role === 'admin' ? '/admin' : '/painel');
});
app.get('/setup', async (req, res, next) => ((await needsSetup()) ? next() : res.redirect('/login')), page('setup.html'));
app.get('/recuperar-adm', page('recuperar.html'));
app.get('/login', async (req, res, next) => {
  if ((await needsSetup())) return res.redirect('/setup');
  if (req.user) return res.redirect(req.user.role === 'admin' ? '/admin' : '/painel');
  next();
}, page('login.html'));
app.get('/admin', async (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'admin') return res.redirect('/painel');
  next();
}, page('admin.html'));
app.get('/painel', async (req, res, next) => {
  if (!req.user) return res.redirect('/login');
  if (req.user.role !== 'member') return res.redirect('/admin');
  next();
}, page('painel.html'));

// Materiais GR: página pública (sem login) com fotos e vídeos guardados no Supabase
const SB_MAT = 'https://gnhfbprknituwgtwfzxu.supabase.co';
app.get(['/materiais', '/materiais/'], (req, res, next) => {
  res.setHeader('Content-Security-Policy',
    `default-src 'self'; img-src 'self' data: blob: ${SB_MAT}; media-src 'self' blob: ${SB_MAT}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; ` +
    `font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self' ${SB_MAT}; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`);
  next();
}, page('materiais.html'));

app.get('/sw.js', (req, res) => { res.set('Cache-Control', 'no-cache'); res.set('Service-Worker-Allowed', '/'); res.sendFile(path.join(PUBLIC, 'sw.js')); });
app.get('/manifest.webmanifest', (req, res) => { res.type('application/manifest+json'); res.set('Cache-Control', 'no-cache'); res.sendFile(path.join(PUBLIC, 'manifest.webmanifest')); });
app.use(express.static(PUBLIC, { index: false, maxAge: IS_PROD ? '1h' : 0 }));
app.use((req, res) => res.status(404).sendFile(path.join(PUBLIC, '404.html')));

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  console.error(err);
  if (req.path.startsWith('/api')) return bad(res, 'Erro interno. Tente novamente.', 500);
  res.status(500).send('Erro interno.');
});

if (require.main === module) {
  app.listen(PORT, () => console.log(`\n  🦅  Sistema de Metas rodando na porta ${PORT} (banco: ${D.kind})`));
  console.log('  Conectando ao banco de dados...');
  // Se o banco demorar a responder na hora de ligar, tenta de novo a cada 30s.
  // (Antes, uma falha aqui deixava as tarefas automáticas desligadas até o próximo deploy.)
  const boot = () => ready().then(async () => {
    console.log('  ✔ Banco de dados conectado.');
    WA.ensureSchema().catch((e) => console.error('  ✖ Tabelas do WhatsApp:', e.message));
    if (await needsSetup()) console.log(`  Primeiro acesso: abra /setup para criar a conta ADM.\n`);
    Jobs.start(weeklyRanking, weekLabel);
    INF.start();
    require('./painel-sync').start(weeklyRanking, weekLabel);
    require('./wa-native').start();
  }).catch((e) => {
    console.error('  ✖ Falha ao conectar no banco de dados (tento de novo em 30s):', e && e.message ? e.message : e);
    setTimeout(boot, 30000);
  });
  boot();
}

module.exports = app;
