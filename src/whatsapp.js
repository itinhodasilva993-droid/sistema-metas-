'use strict';
/**
 * Bot dos grupos de WhatsApp (só o ADM vê).
 *
 * A Z-API (ou Evolution API) manda cada mensagem recebida para /webhook/whatsapp?token=...
 * O sistema procura perfis do Instagram (@perfil ou link) e salva com o grupo, quem mandou e a hora.
 *  - Conversas privadas, mensagens do próprio número e grupos desligados são ignorados.
 *  - Grupo novo entra DESLIGADO (o ADM liga só os grupos das meninas).
 *  - Prospect NÃO checa repetido: o mesmo @ pode vir nos grupos e na Avaliação das meninas sem ser marcado
 *    (o bloqueio de repetido vale só entre os envios da Avaliação, no site).
 *  - Fica separado da meta semanal de 140 (não entra na fila de Avaliação nem no ranking).
 */
const crypto = require('node:crypto');
const { D } = require('./db');
const U = require('./util');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wa_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    chat_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    custom_name INTEGER NOT NULL DEFAULT 0,
    daily_goal INTEGER NOT NULL DEFAULT 5,
    active INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS wa_profiles (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_id INTEGER NOT NULL REFERENCES wa_groups(id) ON DELETE CASCADE,
    handle TEXT NOT NULL COLLATE NOCASE,
    url TEXT NOT NULL,
    sender_name TEXT,
    sender_phone TEXT,
    message_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'novo' CHECK (status IN ('novo','aprovado','reprovado','abordado')),
    repeated INTEGER NOT NULL DEFAULT 0,
    repeat_note TEXT,
    reviewed_at INTEGER,
    reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL
  )`,
  'CREATE UNIQUE INDEX IF NOT EXISTS ux_wa_profiles_msg ON wa_profiles(message_id, handle)',
  'CREATE INDEX IF NOT EXISTS ix_wa_profiles_created ON wa_profiles(created_at)',
  'CREATE INDEX IF NOT EXISTS ix_wa_profiles_handle ON wa_profiles(handle, repeated)',
];

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const s of SCHEMA) await D.run(s);
      // v41: nome que o grupo tem no WhatsApp agora (pode ser diferente do nome editado no painel)
      try { await D.run('ALTER TABLE wa_groups ADD COLUMN wa_name TEXT'); } catch { /* já existe */ }
      // uma vez só: desliga grupos de relatório que já tinham ligado sozinhos
      const done = await D.get("SELECT value FROM settings WHERE key = 'wa_report_off'");
      if (!done) {
        for (const g of await D.all('SELECT id, name FROM wa_groups WHERE active = 1')) {
          if (isReportGroup(g.name)) await D.run('UPDATE wa_groups SET active = 0 WHERE id = ?', g.id);
        }
        await D.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('wa_report_off', '1')");
      }
      // v43: junta grupos duplicados (mesmo grupo com id da Z-API "123-group" e do bot próprio "123@g.us")
      await mergeDuplicateGroups();
      // uma vez só (v39): Prospect deixou de ter "repetido"; os antigos voltam a contar normal
      const noRep = await D.get("SELECT value FROM settings WHERE key = 'wa_no_repeat'");
      if (!noRep) {
        await D.run('UPDATE wa_profiles SET repeated = 0, repeat_note = NULL WHERE repeated = 1');
        await D.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('wa_no_repeat', '1')");
      }
    })();
    schemaReady.catch(() => { schemaReady = null; });
  }
  return schemaReady;
}

// id do grupo sem o final ("120363...-group" da Z-API e "120363...@g.us" do bot são o mesmo grupo)
const baseId = (id) => String(id || '').replace(/(-group|@g\.us)$/i, '');
async function findGroup(chatId) {
  const exact = await D.get('SELECT * FROM wa_groups WHERE chat_id = ?', chatId);
  if (exact) return exact;
  const b = baseId(chatId);
  if (!b || /^manual-/.test(b)) return null;
  return D.get('SELECT * FROM wa_groups WHERE chat_id IN (?, ?, ?) ORDER BY id LIMIT 1', b, b + '-group', b + '@g.us');
}
async function mergeDuplicateGroups() {
  const all = await D.all("SELECT id, chat_id, active FROM wa_groups WHERE chat_id NOT LIKE 'manual-%' ORDER BY id");
  const keep = new Map();
  for (const g of all) {
    const b = baseId(g.chat_id);
    const k = keep.get(b);
    if (!k) { keep.set(b, g); continue; }
    // move os perfis para o grupo mais antigo (o mesmo perfil da mesma mensagem não duplica) e apaga o repetido
    await D.run('UPDATE OR IGNORE wa_profiles SET group_id = ? WHERE group_id = ?', k.id, g.id);
    await D.run('DELETE FROM wa_profiles WHERE group_id = ?', g.id);
    if (g.active && !k.active) await D.run('UPDATE wa_groups SET active = 1 WHERE id = ?', k.id);
    await D.run('DELETE FROM wa_groups WHERE id = ?', g.id);
  }
}

// ---------------- Senha do webhook ----------------
async function webhookToken() {
  if (process.env.WHATSAPP_WEBHOOK_TOKEN) return process.env.WHATSAPP_WEBHOOK_TOKEN;
  const row = await D.get("SELECT value FROM secrets WHERE key = 'wa_webhook_token'");
  if (row && row.value) return row.value;
  const t = crypto.randomBytes(20).toString('hex');
  await D.run("INSERT OR IGNORE INTO secrets (key, value) VALUES ('wa_webhook_token', ?)", t);
  return (await D.get("SELECT value FROM secrets WHERE key = 'wa_webhook_token'")).value;
}
async function rotateToken() {
  const t = crypto.randomBytes(20).toString('hex');
  await D.run("INSERT INTO secrets (key, value) VALUES ('wa_webhook_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", t);
  return t;
}
function sameSecret(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

// ---------------- Achar perfis do Instagram no texto ----------------
const LINK_RE = /(?<![a-zA-Z0-9.-])(?:https?:\/\/)?(?:www\.|m\.)?(?:instagram\.com|instagr\.am)\/[^\s<>"')\]]+/gi;
// @perfil no começo ou depois de espaço/pontuação (não pega e-mail como maria@gmail.com)
const AT_RE = /(^|[^a-zA-Z0-9._@])@([a-zA-Z0-9._]{1,30})/g;

function extractHandles(text) {
  const out = [];
  const seen = new Set();
  const add = (p) => { if (p && !p.error && !seen.has(p.handle)) { seen.add(p.handle); out.push(p); } };
  let s = String(text || '');
  for (const m of s.match(LINK_RE) || []) add(U.parseInstagram(m.replace(/[.,;:!?]+$/, '')));
  s = s.replace(LINK_RE, ' ');
  let m;
  while ((m = AT_RE.exec(s))) {
    const h = m[2].replace(/\.+$/, '');
    if (/^\d{8,}$/.test(h)) continue; // menção de número no WhatsApp (@5511999999999)
    add(U.parseInstagram('@' + h));
  }
  return out;
}

// ---------------- Ler a mensagem da Z-API ou da Evolution API ----------------
const pick = (...v) => v.find((x) => typeof x === 'string' && x.trim()) || '';

// Formato genérico (Z-API Omni e outros): procura os campos em qualquer nível do JSON
function walk(o, fn, path = '', depth = 0) {
  if (!o || typeof o !== 'object' || depth > 8) return;
  for (const [k, v] of Object.entries(o)) {
    const p = path ? path + '.' + k : k;
    fn(k.toLowerCase().replace(/_/g, ''), v, p);
    if (v && typeof v === 'object') walk(v, fn, p, depth + 1);
  }
}
function generic(body) {
  const r = { texts: [], chatId: '', isGroup: false, fromMe: false, chatName: '', senderName: '', senderPhone: '', messageId: '', at: 0 };
  walk(body, (k, v, p) => {
    const lp = p.toLowerCase();
    if (typeof v === 'string') {
      if (/@g\.us$|-group$/.test(v) && !r.chatId) { r.chatId = v; r.isGroup = true; }
      if (['message', 'text', 'body', 'conversation', 'caption', 'content'].includes(k) && v.length < 5000) r.texts.push(v);
      if (!r.chatName && ['chatname', 'groupname', 'subject'].includes(k)) r.chatName = v;
      if (!r.chatName && k === 'name' && /(chat|group|conversation)\.name$/.test(lp)) r.chatName = v;
      if (!r.senderName && ['sendername', 'pushname', 'notifyname', 'authorname', 'contactname'].includes(k)) r.senderName = v;
      if (!r.senderName && k === 'name' && /(sender|author|contact|from|participant)\.name$/.test(lp)) r.senderName = v;
      if (!r.senderPhone && ['participantphone', 'participant', 'author', 'participantlid'].includes(k)) r.senderPhone = v;
      if (!r.senderPhone && ['phone', 'id', 'number', 'identifier'].includes(k) && /(sender|author|participant|from)\.(phone|id|number|identifier)$/.test(lp)) r.senderPhone = v;
      if (k === 'name' && /recipient\.name$/.test(lp) && v) r.recipientName = v;
      if (!r.messageId && ['messageid', 'message_id', 'wamid'].includes(k)) r.messageId = v;
      if (!r.messageId && k === 'id' && /(^|key\.|message\.)id$/.test(lp)) r.messageId = v;
      if (!r.messageId && (k === 'id' || k === 'identifier') && /^message\.(_id|identifier)$/.test(lp)) r.messageId = v;
      if (k === 'direction' && /out|sent/i.test(v)) r.fromMe = true;
      if (k === 'type' && /group/i.test(v) && /chat|conversation/.test(lp)) r.isGroup = true;
    } else if (typeof v === 'boolean') {
      if (['fromme', 'from_me', 'isfromme'].includes(k) && v) r.fromMe = true;
      if (['isgroup', 'is_group', 'isgroupmsg'].includes(k) && v) r.isGroup = true;
    } else if (typeof v === 'number') {
      if (!r.at && ['momment', 'moment', 'timestamp', 'messagetimestamp', 'time', 'createdat', 'created_at', 'sentat'].includes(k)) r.at = v;
    }
    if (!r.at && typeof v === 'string' && ['timestamp', 'createdat', 'created_at', 'sentat', 'date'].includes(k)) {
      const t = Date.parse(v); if (t) r.at = t;
    }
  });
  if (!r.chatId) {
    walk(body, (k, v) => { if (!r.chatId && typeof v === 'string' && ['chatid', 'chat_id', 'remotejid', 'phone', 'conversationid', 'groupid', 'group_id'].includes(k)) r.chatId = v; });
  }
  // Z-API Omni: em mensagem de grupo, o "destinatário" é o próprio grupo
  if (!r.chatName && r.isGroup && r.recipientName) r.chatName = r.recipientName;
  const at = r.at ? (r.at < 1e12 ? r.at * 1000 : r.at) : Date.now();
  return { isGroup: r.isGroup, fromMe: r.fromMe, chatId: r.chatId, chatName: r.chatName, senderName: r.senderName,
    senderPhone: String(r.senderPhone).split('@')[0], messageId: r.messageId, at, text: [...new Set(r.texts)].join('\n') };
}

// Procura links do Instagram em QUALQUER campo da mensagem (ex.: prévia de link que a Z-API manda num campo "url"/"link"),
// sem pegar endereço de imagem (cdninstagram.com / fbcdn).
function allInstagramText(body) {
  const out = [];
  walk(body, (k, v) => {
    if (typeof v !== 'string' || v.length > 5000) return;
    if (/thumb|image|photo|picture|avatar|icon/.test(k)) return;
    if (v.match(LINK_RE)) out.push(v);
    // título da prévia: "Nome (@perfil) • perfil do Instagram" / "Name (@user) • Instagram profile"
    else if (/\(@[a-zA-Z0-9._]{1,30}\)[^\n]{0,12}(instagram|perfil)/i.test(v)) out.push((v.match(/\(@[a-zA-Z0-9._]{1,30}\)/) || [''])[0].replace(/[()]/g, ' '));
  });
  return out.join('\n');
}

function normalize(body) {
  if (!body || typeof body !== 'object') return null;
  const ev = String(body.event || '').toLowerCase();
  // ignora eventos que não são mensagem recebida (status, entrega, leitura, conexão...)
  if (/status|\back\b|delivery|\bread\b|presence|connect|qrcode|chats?\.(update|set)|contacts|\bcall\b/.test(ev) && !/receiv|upsert|new/.test(ev)) return { skip: 'evento ignorado' };
  // Evolution API
  if (body.data && (body.data.key || (Array.isArray(body.data) && body.data[0] && body.data[0].key))) {
    if (ev && ev.replace(/_/g, '.') !== 'messages.upsert') return { skip: 'evento ignorado' };
    const d = Array.isArray(body.data) ? body.data[0] : body.data;
    const msg = d.message || {};
    const ts = Number(d.messageTimestamp);
    return {
      isGroup: /@g\.us$/.test(d.key.remoteJid || ''),
      fromMe: !!d.key.fromMe,
      chatId: d.key.remoteJid,
      chatName: '',
      senderName: pick(d.pushName),
      senderPhone: String(d.key.participant || d.participant || '').split('@')[0],
      messageId: pick(d.key.id),
      at: ts ? (ts < 1e12 ? ts * 1000 : ts) : Date.now(),
      text: [msg.conversation, msg.extendedTextMessage && msg.extendedTextMessage.text,
        msg.imageMessage && msg.imageMessage.caption, msg.videoMessage && msg.videoMessage.caption,
        msg.documentMessage && msg.documentMessage.caption].filter(Boolean).join('\n'),
    };
  }
  // Z-API clássica ("Ao receber")
  if (typeof body.phone === 'string' && (!body.type || body.type === 'ReceivedCallback')) {
    const phone = body.phone;
    const ts = Number(body.momment || body.moment);
    const g = (o, k) => (o && typeof o === 'object' ? o[k] : '');
    return {
      isGroup: body.isGroup === true || /-group$|@g\.us$/.test(phone),
      fromMe: !!body.fromMe,
      newsletter: !!body.isNewsletter || !!body.broadcast || /broadcast|newsletter/.test(phone),
      chatId: phone,
      chatName: pick(body.chatName),
      senderName: pick(body.senderName),
      senderPhone: String(body.participantPhone || body.participantLid || '').split('@')[0],
      messageId: pick(body.messageId, body.id),
      at: ts ? (ts < 1e12 ? ts * 1000 : ts) : Date.now(),
      text: [g(body.text, 'message'), g(body.image, 'caption'), g(body.video, 'caption'), g(body.document, 'caption'),
        g(body.extendedTextMessage, 'text'), g(body.hydratedTemplate, 'message')].filter((x) => typeof x === 'string' && x).join('\n'),
    };
  }
  if (body.type && /callback$/i.test(body.type)) return { skip: 'evento ignorado' };
  // Z-API Omni / outros formatos
  return generic(body);
}

// "Prospect da Larissa", "PROSPECT DA VITÓRIA", "prospect da vitória"... (sem diferença de maiúscula ou acento)
const plain = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
// grupos de relatório (ex.: "Relatório Prospect") nunca ligam sozinhos
const isReportGroup = (name) => /relatorio/.test(plain(name));
function isProspectGroup(name) {
  return /\bprospec?t/.test(plain(name)) && !isReportGroup(name);
}

let lastHitSaved = 0;
async function markHit() {
  const now = Date.now();
  if (now - lastHitSaved < 60000) return;
  lastHitSaved = now;
  await D.run("INSERT INTO settings (key, value) VALUES ('wa_last_hit', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(now));
}

/** Processa uma mensagem. Retorna { saved, ignored } para o log/testes. */
async function handleMessage(body, opts = {}) {
  await ensureSchema();
  await markHit();
  const r = await handleInner(body, opts);
  // guarda a última mensagem recebida (só o ADM vê) para conferir o formato se algo não funcionar
  try {
    const raw = JSON.stringify(body || {}).slice(0, 3000);
    await D.run("INSERT INTO settings (key, value) VALUES ('wa_last_payload', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ at: Date.now(), result: r, raw }));
    const n = normalize(body);
    if (n && n.isGroup) await D.run("INSERT INTO settings (key, value) VALUES ('wa_last_group_payload', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      JSON.stringify({ at: Date.now(), result: r, raw }));
  } catch { /* */ }
  return r;
}
// Grupos que mandaram mensagem mas não foram guardados (nome fora do padrão): guarda só o NOME e a hora,
// para o ADM ver na aba e ligar se for um grupo das meninas com nome diferente. Nada da conversa é guardado.
async function noteOtherGroup(m, reason) {
  try {
    const row = await D.get("SELECT value FROM settings WHERE key = 'wa_other_groups'");
    let list = []; try { list = row ? JSON.parse(row.value) : []; } catch { /* */ }
    const i = list.findIndex((x) => x.chat_id === m.chatId);
    const item = { chat_id: m.chatId, name: (m.chatName || '').slice(0, 80), at: Date.now(), reason, count: i >= 0 ? (list[i].count || 0) + 1 : 1 };
    if (i >= 0) list.splice(i, 1);
    list.unshift(item);
    await D.run("INSERT INTO settings (key, value) VALUES ('wa_other_groups', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify(list.slice(0, 15)));
  } catch { /* */ }
}

async function handleInner(body, opts = {}) {
  const m = normalize(body);
  if (!m) return { ignored: 'mensagem vazia' };
  if (m.skip) return { ignored: m.skip };
  if (!m.isGroup || m.newsletter) return { ignored: 'conversa privada' };
  if (m.fromMe) return { ignored: 'mensagem do próprio número' };
  if (!m.chatId) return { ignored: 'sem grupo' };

  const now = Date.now();
  // só aceita horário razoável (evita datas estranhas); senão usa a hora de agora
  const at = Math.abs(m.at - now) < 3 * 86400000 ? m.at : now;
  // v41: o grupo "Prospect da ..." aparece no painel na PRIMEIRA mensagem (mesmo sem @), não só quando chega um perfil
  let group = await findGroup(m.chatId);
  if (!group) {
    // Só os grupos "Prospect da ..." contam. Eles entram ligados sozinhos.
    // Grupo com outro nome (família, amigos...) não é guardado (só o nome fica na lista "outros grupos").
    if (m.chatName && !isProspectGroup(m.chatName)) {
      await noteOtherGroup(m, 'nome fora do padrão "Prospect da ..."');
      return { ignored: 'grupo fora do padrão "Prospect da ..."' };
    }
    // grupo criado à mão no painel com o mesmo nome: passa a ser este grupo do WhatsApp
    const manual = m.chatName ? (await D.all("SELECT * FROM wa_groups WHERE chat_id LIKE 'manual-%'")).find((g) => plain(g.name).trim() === plain(m.chatName).trim()) : null;
    if (manual) {
      await D.run('UPDATE wa_groups SET chat_id = ?, wa_name = ?, last_seen_at = ? WHERE id = ?', m.chatId, m.chatName.slice(0, 80), now, manual.id);
    } else {
      await D.run('INSERT OR IGNORE INTO wa_groups (chat_id, name, wa_name, active, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
        m.chatId, (m.chatName || 'Grupo ' + m.chatId.replace(/[-@].*$/, '').slice(-6)).slice(0, 80), m.chatName ? m.chatName.slice(0, 80) : null, m.chatName ? 1 : 0, now, now);
    }
    group = await D.get('SELECT * FROM wa_groups WHERE chat_id = ?', m.chatId);
  } else {
    const waName = m.chatName ? m.chatName.slice(0, 80) : null;
    if (waName && !group.custom_name && waName !== group.name) {
      // o nome de verdade chegou: se for "Prospect", liga sozinho (se ainda estava com nome provisório "Grupo 123...")
      const turnOn = !group.active && /^Grupo \w+$/.test(group.name) && isProspectGroup(waName);
      await D.run('UPDATE wa_groups SET name = ?, wa_name = ?, last_seen_at = ?' + (turnOn ? ', active = 1' : '') + ' WHERE id = ?', waName, waName, now, group.id);
      group = await D.get('SELECT * FROM wa_groups WHERE id = ?', group.id);
    } else await D.run('UPDATE wa_groups SET last_seen_at = ?' + (waName ? ', wa_name = ?' : '') + ' WHERE id = ?', ...(waName ? [now, waName, group.id] : [now, group.id]));
  }
  let found = extractHandles(m.text);
  if (!found.length) found = extractHandles(allInstagramText(body));
  if (!found.length) return { ignored: 'sem perfil do Instagram', group: group.name };
  if (!group.active) return { ignored: 'grupo desligado', group: group.name };

  const msgId = m.messageId || 'h' + crypto.createHash('sha1').update(`${m.chatId}|${m.senderPhone}|${m.at}|${m.text}`).digest('hex');
  const senderName = (m.senderName || m.senderPhone || 'Sem nome').slice(0, 80);
  let saved = 0, repeated = 0;
  const notify = [];
  await D.tx(async (t) => {
    for (const p of found) {
      const dupe = await t.get('SELECT 1 FROM wa_profiles WHERE message_id = ? AND handle = ?', msgId, p.handle);
      if (dupe) continue; // a mesma mensagem chegou duas vezes
      const note = null; // Prospect não marca repetido (pedido do ADM, v39)
      // OR IGNORE: se a Z-API mandar a mesma mensagem duas vezes ao mesmo tempo, a segunda é ignorada (antes dava erro 500)
      const ins = await t.run(`INSERT OR IGNORE INTO wa_profiles (group_id, handle, url, sender_name, sender_phone, message_id, created_at, repeated, repeat_note)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, group.id, p.handle, p.url, senderName, m.senderPhone || null, msgId, at, note ? 1 : 0, note);
      if (!ins.changes) continue;
      saved++; if (note) repeated++;
      notify.push({ handle: p.handle, note: note ? '(repetido)' : '' });
    }
  });
  if (notify.length) {
    // aviso no celular do ADM: título = nome do grupo, corpo = quem mandou + @ (respeita o horário de silêncio)
    require('./jobs').adminNewProfiles(senderName, notify, { title: `${group.name} enviado 📩`, body: '', url: '/admin#whatsapp', coalesce: true,
      // mensagem antiga (recuperada ao conectar) ou com mais de 10 min: entra sem aviso
      silent: !!opts.silent || now - at > 10 * 60000 }).catch(() => {});
  }
  return { saved, repeated, group: group.name };
}

// ---------------- Dados do painel ----------------
function dayRange(dayStr) {
  const mt = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dayStr || ''));
  let start;
  if (mt) start = U.localMidnightToUtc(+mt[1], +mt[2], +mt[3]);
  else start = U.dayStart(Date.now());
  const p = U.localParts(start + 12 * 3600000);
  const next = new Date(Date.UTC(p.y, p.m - 1, p.d + 1));
  const end = U.localMidnightToUtc(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate());
  const label = `${String(p.y)}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
  return { start, end, day: label };
}

const senderKey = 'COALESCE(NULLIF(w.sender_phone, \'\'), w.sender_name)';

async function overview(dayStr, origin) {
  await ensureSchema();
  const r = dayRange(dayStr);
  const groups = await D.all('SELECT id, chat_id, name, wa_name, daily_goal, active, created_at, last_seen_at FROM wa_groups ORDER BY active DESC, name COLLATE NOCASE');
  // quem mandou no dia (e quem mandou nos últimos 14 dias nos grupos ligados aparece com 0)
  const rows = await D.all(`SELECT w.group_id, ${senderKey} AS sk, MAX(w.sender_name) AS sender_name, MAX(w.sender_phone) AS sender_phone,
      SUM(CASE WHEN w.repeated = 0 THEN 1 ELSE 0 END) AS valid, SUM(w.repeated) AS repeated,
      SUM(CASE WHEN w.status = 'aprovado' THEN 1 ELSE 0 END) AS approved
    FROM wa_profiles w WHERE w.created_at >= ? AND w.created_at < ? GROUP BY w.group_id, sk`, r.start, r.end);
  const recent = await D.all(`SELECT w.group_id, ${senderKey} AS sk, MAX(w.sender_name) AS sender_name, MAX(w.sender_phone) AS sender_phone
    FROM wa_profiles w JOIN wa_groups g ON g.id = w.group_id
    WHERE g.active = 1 AND w.created_at >= ? AND w.created_at < ? GROUP BY w.group_id, sk`, r.start - 14 * 86400000, r.end);
  const byGroup = new Map(groups.map((g) => [g.id, g]));
  const board = new Map();
  for (const x of recent) board.set(`${x.group_id}|${x.sk}`, { ...x, valid: 0, repeated: 0, approved: 0 });
  for (const x of rows) board.set(`${x.group_id}|${x.sk}`, { ...x });
  const list = [...board.values()].filter((b) => byGroup.has(b.group_id)).map((b) => {
    const g = byGroup.get(b.group_id);
    return { group_id: g.id, group_name: g.name, group_active: !!g.active, sender_name: b.sender_name, sender_phone: b.sender_phone,
      valid: b.valid || 0, repeated: b.repeated || 0, approved: b.approved || 0, goal: g.daily_goal, hit: (b.valid || 0) >= g.daily_goal };
  }).sort((a, b) => (b.group_active - a.group_active) || (b.valid - a.valid) || String(a.sender_name).localeCompare(String(b.sender_name), 'pt-BR'));

  const outGroups = groups.map((g) => {
    const people = list.filter((b) => b.group_id === g.id);
    const valid = people.reduce((a, b) => a + b.valid, 0);
    const target = g.daily_goal * Math.max(1, people.length);
    return { id: g.id, name: g.name, wa_name: g.wa_name || null, manual: /^manual-/.test(g.chat_id), daily_goal: g.daily_goal, active: !!g.active, last_seen_at: g.last_seen_at,
      valid, repeated: people.reduce((a, b) => a + b.repeated, 0), people: people.length, peopleHit: people.filter((b) => b.hit).length,
      target, hit: people.length > 0 && people.every((b) => b.hit) };
  });
  const active = outGroups.filter((g) => g.active);
  const activeBoard = list.filter((b) => b.group_active);
  const lastHit = await D.get("SELECT value FROM settings WHERE key = 'wa_last_hit'");
  const lastPayload = await D.get("SELECT value FROM settings WHERE key = 'wa_last_payload'");
  let last = null; try { last = lastPayload ? JSON.parse(lastPayload.value) : null; } catch { /* */ }
  const lastGroupPayload = await D.get("SELECT value FROM settings WHERE key = 'wa_last_group_payload'");
  let lastGroup = null; try { lastGroup = lastGroupPayload ? JSON.parse(lastGroupPayload.value) : null; } catch { /* */ }
  const otherRow = await D.get("SELECT value FROM settings WHERE key = 'wa_other_groups'");
  let others = []; try { others = otherRow ? JSON.parse(otherRow.value) : []; } catch { /* */ }
  const known = new Set(groups.map((g) => g.chat_id));
  others = others.filter((o) => !known.has(o.chat_id));
  const token = await webhookToken();
  return {
    otherGroups: others,
    day: r.day,
    today: dayRange().day,
    webhook: { url: `${origin}/webhook/whatsapp?token=${token}`, fromEnv: !!process.env.WHATSAPP_WEBHOOK_TOKEN, lastHit: lastHit ? Number(lastHit.value) : null, last, lastGroup },
    stats: {
      valid: activeBoard.reduce((a, b) => a + b.valid, 0),
      repeated: activeBoard.reduce((a, b) => a + b.repeated, 0),
      approved: activeBoard.reduce((a, b) => a + b.approved, 0),
      girls: activeBoard.length, girlsHit: activeBoard.filter((b) => b.hit).length,
      groups: active.length, groupsHit: active.filter((g) => g.hit).length,
    },
    groups: outGroups,
    board: list,
  };
}

const STATUSES = ['novo', 'aprovado', 'reprovado', 'abordado'];

async function profiles({ day, group, status, repeated }) {
  await ensureSchema();
  const r = dayRange(day);
  const cond = ['w.created_at >= ?', 'w.created_at < ?'], args = [r.start, r.end];
  const gid = parseInt(group, 10);
  if (gid) { cond.push('w.group_id = ?'); args.push(gid); }
  if (STATUSES.includes(status)) { cond.push('w.status = ?'); args.push(status); }
  if (repeated === '0' || repeated === '1') { cond.push('w.repeated = ?'); args.push(Number(repeated)); }
  const items = await D.all(`SELECT w.id, w.handle, w.url, w.sender_name, w.sender_phone, w.created_at, w.status, w.repeated, w.repeat_note,
      w.reviewed_at, g.name AS group_name, g.id AS group_id, u.name AS reviewer
    FROM wa_profiles w JOIN wa_groups g ON g.id = w.group_id LEFT JOIN users u ON u.id = w.reviewed_by
    WHERE ${cond.join(' AND ')} ORDER BY w.created_at DESC LIMIT 500`, ...args);
  return { day: r.day, items };
}

async function updateGroup(id, body) {
  await ensureSchema();
  const g = await D.get('SELECT * FROM wa_groups WHERE id = ?', id);
  if (!g) return { error: 'Grupo não encontrado.', code: 404 };
  const b = body || {};
  if (b.name !== undefined) {
    const name = String(b.name).trim().slice(0, 80);
    if (!name) return { error: 'Informe o nome do grupo.' };
    await D.run('UPDATE wa_groups SET name = ?, custom_name = 1 WHERE id = ?', name, id);
  }
  if (b.daily_goal !== undefined) {
    const goal = parseInt(b.daily_goal, 10);
    if (!(goal >= 1 && goal <= 500)) return { error: 'Meta diária: entre 1 e 500.' };
    await D.run('UPDATE wa_groups SET daily_goal = ? WHERE id = ?', goal, id);
  }
  if (b.active !== undefined) await D.run('UPDATE wa_groups SET active = ? WHERE id = ?', b.active ? 1 : 0, id);
  return { ok: true };
}

/** Liga um grupo que estava na lista "outros grupos" (nome fora do padrão). */
async function adoptGroup(chatId) {
  await ensureSchema();
  const row = await D.get("SELECT value FROM settings WHERE key = 'wa_other_groups'");
  let list = []; try { list = row ? JSON.parse(row.value) : []; } catch { /* */ }
  const o = list.find((x) => x.chat_id === chatId);
  if (!o) return { error: 'Grupo não encontrado.', code: 404 };
  const now = Date.now();
  await D.run('INSERT OR IGNORE INTO wa_groups (chat_id, name, wa_name, active, created_at, last_seen_at) VALUES (?, ?, ?, 1, ?, ?)',
    o.chat_id, (o.name || 'Grupo ' + o.chat_id.replace(/[-@].*$/, '').slice(-6)).slice(0, 80), o.name || null, now, o.at || now);
  await D.run('UPDATE wa_groups SET active = 1 WHERE chat_id = ?', o.chat_id);
  return { ok: true };
}

/** Cria um grupo à mão (ex.: "Prospect da Ana") para lançar perfis que não chegaram pelo bot.
 *  Quando a primeira mensagem desse grupo chegar pelo WhatsApp com o mesmo nome, ele vira o grupo de verdade. */
async function createGroup(body) {
  await ensureSchema();
  const name = String((body || {}).name || '').trim().slice(0, 80);
  if (!name) return { error: 'Informe o nome do grupo.' };
  const dup = (await D.all('SELECT id, name FROM wa_groups')).find((g) => plain(g.name).trim() === plain(name).trim());
  if (dup) return { ok: true, id: dup.id, existed: true };
  const now = Date.now();
  const chatId = 'manual-' + crypto.randomBytes(6).toString('hex');
  await D.run('INSERT INTO wa_groups (chat_id, name, custom_name, active, created_at, last_seen_at) VALUES (?, ?, 0, 1, ?, ?)', chatId, name, now, now);
  return { ok: true, id: (await D.get('SELECT id FROM wa_groups WHERE chat_id = ?', chatId)).id };
}

/** Lança à mão os perfis que mandaram no grupo e não entraram (cola os links/@, um ou vários). */
async function addProfiles(body) {
  await ensureSchema();
  const b = body || {};
  const groupId = parseInt(b.group_id, 10);
  const g = await D.get('SELECT * FROM wa_groups WHERE id = ?', groupId);
  if (!g) return { error: 'Escolha o grupo.' };
  // aceita link, @perfil ou só o nome do perfil (um por linha, ou separados por espaço/vírgula)
  const tokens = String(b.text || '').split(/[\s,;]+/).filter(Boolean).map((t) => (/instagr/i.test(t) || t.startsWith('@') ? t : '@' + t));
  const found = extractHandles(tokens.join(' '));
  if (!found.length) return { error: 'Não achei nenhum perfil. Cole o link do Instagram ou o @.' };
  const sender = String(b.sender_name || '').trim().slice(0, 80) || 'Lançado à mão';
  let at = Date.now();
  if (b.day && /^\d{4}-\d{2}-\d{2}$/.test(b.day) && b.day !== dayRange().day) at = dayRange(b.day).start + 12 * 3600000;
  const msgId = 'manual-' + crypto.randomBytes(6).toString('hex');
  // mesma menina que já mandou pelo bot: usa o número dela, pra somar no mesmo placar
  const known = await D.get("SELECT sender_phone FROM wa_profiles WHERE group_id = ? AND sender_name = ? COLLATE NOCASE AND sender_phone IS NOT NULL AND sender_phone <> '' ORDER BY created_at DESC LIMIT 1", g.id, sender);
  const phone = known ? known.sender_phone : null;
  let saved = 0; const skipped = [];
  for (const p of found) {
    const same = await D.get('SELECT 1 FROM wa_profiles WHERE group_id = ? AND handle = ? AND created_at >= ? AND created_at < ?', g.id, p.handle, dayRange(b.day).start, dayRange(b.day).end);
    if (same) { skipped.push(p.handle); continue; }
    const ins = await D.run(`INSERT OR IGNORE INTO wa_profiles (group_id, handle, url, sender_name, sender_phone, message_id, created_at, repeated, repeat_note)
      VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL)`, g.id, p.handle, p.url, sender, phone, msgId, at);
    if (ins.changes) saved++;
  }
  return { ok: true, saved, skipped };
}

async function deleteGroup(id) {
  await ensureSchema();
  await D.run('DELETE FROM wa_profiles WHERE group_id = ?', id);
  const r = await D.run('DELETE FROM wa_groups WHERE id = ?', id);
  return r.changes ? { ok: true } : { error: 'Grupo não encontrado.', code: 404 };
}

async function setStatus(id, status, adminId) {
  await ensureSchema();
  if (!STATUSES.includes(status)) return { error: 'Status inválido.' };
  const r = await D.run('UPDATE wa_profiles SET status = ?, reviewed_at = ?, reviewed_by = ? WHERE id = ?',
    status, status === 'novo' ? null : Date.now(), status === 'novo' ? null : adminId, id);
  return r.changes ? { ok: true } : { error: 'Perfil não encontrado.', code: 404 };
}

async function deleteProfile(id) {
  await ensureSchema();
  const r = await D.run('DELETE FROM wa_profiles WHERE id = ?', id);
  return r.changes ? { ok: true } : { error: 'Perfil não encontrado.', code: 404 };
}

module.exports = {
  ensureSchema, webhookToken, rotateToken, sameSecret, extractHandles, normalize, handleMessage,
  overview, profiles, updateGroup, isProspectGroup, deleteGroup, setStatus, deleteProfile, STATUSES,
  adoptGroup, createGroup, addProfiles,
};
