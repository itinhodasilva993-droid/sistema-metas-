'use strict';
/**
 * Bot de WhatsApp PRÓPRIO (grátis), no lugar da Z-API.
 *
 * Usa o Baileys (o mesmo motor da Evolution API) dentro do próprio site:
 *  - o ADM lê um QR code na aba Prospects com o WhatsApp do número que está nos grupos;
 *  - a sessão fica guardada no banco (tabela wa_auth), então reiniciar o Render não desconecta;
 *  - cada mensagem de grupo vira o mesmo formato que a Z-API mandava e passa pelo mesmo código (whatsapp.js),
 *    então as regras continuam iguais: grupo "Prospect da ..." aparece sozinho, link com prévia conta etc.
 *
 * Só lê mensagens. Nunca envia nada pelo número.
 */
const { D } = require('./db');
const WA = require('./whatsapp');
const LOG = require('./wa-log');

let B = null;          // módulo do Baileys (é ESM, carregado com import())
let sock = null;
let state = { status: 'off', qr: null, qrAt: 0, me: null, error: null, since: Date.now() };
let starting = false;
let retryTimer = null;
let retries = 0;
const subjects = new Map(); // jid do grupo -> nome

const log = (...a) => console.log('  [WhatsApp]', ...a);

async function ensureSchema() {
  await D.run('CREATE TABLE IF NOT EXISTS wa_auth (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
}
async function setting(key, value) {
  if (value === undefined) { const r = await D.get('SELECT value FROM settings WHERE key = ?', key); return r ? r.value : null; }
  await D.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}

// ---------- sessão guardada no banco ----------
async function dbAuthState() {
  const { initAuthCreds, BufferJSON, proto } = B;
  const read = async (k) => {
    const r = await D.get('SELECT value FROM wa_auth WHERE key = ?', k);
    return r ? JSON.parse(r.value, BufferJSON.reviver) : null;
  };
  const write = (t, k, v) => t.run('INSERT INTO wa_auth (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(v, BufferJSON.replacer));
  const creds = (await read('creds')) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const out = {};
          for (const id of ids) {
            let v = await read(`${type}-${id}`);
            if (v && type === 'app-state-sync-key') v = proto.Message.AppStateSyncKeyData.fromObject(v);
            out[id] = v;
          }
          return out;
        },
        set: async (data) => {
          await D.tx(async (t) => {
            for (const type of Object.keys(data)) {
              for (const id of Object.keys(data[type])) {
                const v = data[type][id];
                if (v) await write(t, `${type}-${id}`, v);
                else await t.run('DELETE FROM wa_auth WHERE key = ?', `${type}-${id}`);
              }
            }
          });
        },
      },
    },
    saveCreds: async () => { await D.tx(async (t) => write(t, 'creds', creds)); },
  };
}
async function clearAuth() { await D.run('DELETE FROM wa_auth'); }

// ---------- mensagem do Baileys -> formato da Z-API ----------
function toPayload(msg, subject) {
  const m = B.normalizeMessageContent(msg.message) || {};
  const ext = m.extendedTextMessage || {};
  const texts = [m.conversation, ext.text, m.imageMessage && m.imageMessage.caption, m.videoMessage && m.videoMessage.caption,
    m.documentMessage && m.documentMessage.caption].filter((x) => typeof x === 'string' && x);
  const k = msg.key || {};
  // número de quem mandou (no WhatsApp novo pode vir um "@lid"; o número de verdade vem em participantAlt)
  const who = [k.participantAlt, k.participantPn, k.participant, msg.participant].find((x) => typeof x === 'string' && /@s\.whatsapp\.net$/.test(x))
    || k.participant || msg.participant || '';
  const ts = Number(msg.messageTimestamp && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : msg.messageTimestamp) || 0;
  return {
    type: 'ReceivedCallback',
    phone: k.remoteJid,
    isGroup: true,
    fromMe: !!k.fromMe,
    chatName: subject || '',
    senderName: msg.pushName || '',
    participantPhone: String(who).split('@')[0].split(':')[0],
    messageId: k.id,
    momment: ts ? ts * 1000 : Date.now(),
    text: { message: texts.join('\n') },
    // prévia de link (ex.: "Nome (@perfil) • perfil do Instagram" + instagram.com/...): whatsapp.js procura aqui também
    linkPreview: { url: ext.matchedText || ext.canonicalUrl || '', title: ext.title || '', description: ext.description || '' },
  };
}

async function subjectOf(jid) {
  if (subjects.has(jid)) return subjects.get(jid);
  try {
    const md = await sock.groupMetadata(jid);
    subjects.set(jid, md.subject || '');
    return md.subject || '';
  } catch { return ''; }
}

async function handle(msg, maxAgeMs) {
  try {
    const jid = msg.key && msg.key.remoteJid;
    if (!jid || !B.isJidGroup(jid)) return;
    // aviso de sistema (entrou/saiu) recuperado do histórico -> Log dos grupos (os ao vivo vêm pelo aviso cru)
    if (msg.messageStubType && maxAgeMs) { await LOG.handleStub(msg, await subjectOf(jid), B.WAMessageStubType); return; }
    if (!msg.message || msg.key.fromMe) return;
    if (msg.pushName) {
      const k = msg.key || {};
      const ph = [k.participantAlt, k.participantPn, k.participant].find((x) => typeof x === 'string' && /@s\.whatsapp\.net$/.test(x));
      if (ph) LOG.noteName(ph, msg.pushName);
    }
    const ts = Number(msg.messageTimestamp && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : msg.messageTimestamp) || 0;
    if (maxAgeMs && ts && Date.now() - ts * 1000 > maxAgeMs) return;
    // só avisa no celular mensagem nova de verdade; as recuperadas ao conectar entram caladas
    const r = await WA.handleMessage(toPayload(msg, await subjectOf(jid)), { silent: !!maxAgeMs });
    if (r && r.saved) log(`${r.saved} perfil(is) de "${r.group}"`);
  } catch (e) { log('erro ao ler mensagem:', e && e.message ? e.message : e); }
}

// ---------- conexão ----------
function scheduleRetry(ms) {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => { connect().catch(() => {}); }, ms);
  retryTimer.unref && retryTimer.unref();
}

async function connect() {
  if (starting) return;
  starting = true;
  try {
    if (!B) B = await import('@whiskeysockets/baileys');
    await ensureSchema();
    if (sock) { try { sock.ev.removeAllListeners(); sock.end(undefined); } catch { /* */ } sock = null; }
    const { state: auth, saveCreds } = await dbAuthState();
    let version;
    try { ({ version } = await B.fetchLatestBaileysVersion()); } catch { /* usa a versão que vem no pacote */ }
    const pino = require('pino');
    state = { ...state, status: auth.creds.registered ? 'connecting' : 'qr_wait', error: null, since: Date.now() };
    sock = B.default({
      auth: { creds: auth.creds, keys: B.makeCacheableSignalKeyStore(auth.keys, pino({ level: 'silent' })) },
      ...(version ? { version } : {}),
      logger: pino({ level: 'silent' }),
      browser: B.Browsers.ubuntu('Metas GR'),
      markOnlineOnConnect: false,   // não aparece "online" no seu WhatsApp
      syncFullHistory: false,
      generateHighQualityLinkPreview: false,
    });
    const s = sock;
    s.ev.on('creds.update', () => { saveCreds().catch((e) => log('erro ao salvar sessão:', e.message)); });
    s.ev.on('connection.update', async (u) => {
      if (s !== sock) return;
      if (u.qr) {
        const QR = require('qrcode');
        state = { ...state, status: 'qr', qr: await QR.toDataURL(u.qr, { margin: 1, width: 320 }), qrAt: Date.now() };
      }
      if (u.connection === 'open') {
        retries = 0;
        const me = s.user ? { id: String(s.user.id || '').split(':')[0].split('@')[0], name: s.user.name || s.user.verifiedName || '' } : null;
        state = { ...state, status: 'open', qr: null, me, error: null, since: Date.now() };
        await setting('wa_native_on', '1');
        log('conectado como', me && me.id);
        try { const all = await s.groupFetchAllParticipating(); for (const g of Object.values(all)) subjects.set(g.id, g.subject || ''); } catch { /* */ }
        LOG.setGroups(subjects);
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output ? u.lastDisconnect.error.output.statusCode : 0;
        const R = B.DisconnectReason;
        if (code === R.loggedOut || code === 401) {
          // desconectaram este aparelho no celular: apaga a sessão e espera um QR novo
          await clearAuth();
          await setting('wa_native_on', '0');
          state = { ...state, status: 'logged_out', qr: null, me: null, error: 'O aparelho foi desconectado no celular. Leia o QR de novo.' };
          log('desconectado no celular (sessão apagada)');
          return;
        }
        if (state.status === 'qr' && Date.now() - state.qrAt > 50000 && !auth.creds.registered) {
          // ninguém leu o QR a tempo: para de gerar (o ADM clica em Conectar de novo)
          state = { ...state, status: 'off', qr: null, error: 'O QR code expirou. Clique em Conectar de novo.' };
          return;
        }
        retries++;
        const wait = code === R.restartRequired ? 500 : code === R.connectionReplaced ? 30000 : Math.min(60000, 2000 * retries);
        state = { ...state, status: auth.creds.registered ? 'reconnecting' : state.status, error: code ? `caiu (código ${code}), reconectando...` : null };
        scheduleRetry(wait);
      }
    });
    s.ev.on('messages.upsert', async ({ messages, type }) => {
      // "notify" = mensagem nova; "append" = mensagens que chegaram enquanto estava desligado (pega até 2 dias)
      for (const msg of messages || []) await handle(msg, type === 'notify' ? 0 : 2 * 86400000);
    });
    s.ev.on('messaging-history.set', async ({ messages }) => {
      // ao conectar, o WhatsApp manda as mensagens recentes: recupera links dos últimos 2 dias que não entraram
      for (const msg of messages || []) await handle(msg, 2 * 86400000);
    });
    s.ev.on('groups.update', (list) => { for (const g of list || []) if (g.id && g.subject) subjects.set(g.id, g.subject); LOG.setGroups(subjects); });
    s.ev.on('groups.upsert', (list) => { for (const g of list || []) if (g.id) subjects.set(g.id, g.subject || ''); LOG.setGroups(subjects); });
    // Log dos grupos: aviso cru do WhatsApp (só ele diz se a pessoa entrou PELO LINK)
    LOG.setResolver(async (lid) => {
      try { return /@lid$/.test(lid) && s.signalRepository && s.signalRepository.lidMapping ? await s.signalRepository.lidMapping.getPNForLID(lid) : null; } catch { return null; }
    });
    s.ws.on('CB:notification', async (node) => {
      if (s !== sock || !node || !node.attrs || node.attrs.type !== 'w:gp2') return;
      const n = await LOG.handleNotification(node, await subjectOf(node.attrs.from));
      if (n) log(`log do grupo: ${n} entrada/saída registrada`);
    });
  } catch (e) {
    state = { ...state, status: 'error', error: e && e.message ? e.message : String(e) };
    log('erro ao conectar:', state.error);
    retries++;
    scheduleRetry(Math.min(120000, 5000 * retries));
  } finally { starting = false; }
}

/** Liga sozinho quando o site sobe, se já tinha sessão salva. */
async function start() {
  try {
    await ensureSchema();
    const has = await D.get("SELECT 1 FROM wa_auth WHERE key = 'creds'");
    if (has && (await setting('wa_native_on')) === '1') { log('reconectando sessão salva...'); connect(); }
  } catch (e) { log('não iniciou:', e.message); }
}

/** Botão "Conectar WhatsApp" (mostra o QR code). */
async function begin() {
  retries = 0;
  if (state.status === 'open') return status();
  await connect();
  return status();
}

/** Botão "Desconectar": sai do WhatsApp e apaga a sessão. */
async function logout() {
  clearTimeout(retryTimer);
  const s = sock; sock = null;
  try { if (s) { s.ev.removeAllListeners(); await s.logout(); } } catch { /* */ }
  try { if (s) s.end(undefined); } catch { /* */ }
  await ensureSchema();
  await clearAuth();
  await setting('wa_native_on', '0');
  state = { status: 'off', qr: null, qrAt: 0, me: null, error: null, since: Date.now() };
  return status();
}

function status() {
  return { status: state.status, qr: state.status === 'qr' ? state.qr : null, me: state.me, error: state.error, since: state.since };
}

// para testes: converte uma mensagem do Baileys no formato que o whatsapp.js entende
async function payloadFor(msg, subject) { if (!B) B = await import('@whiskeysockets/baileys'); return toPayload(msg, subject); }

/** Lista de grupos em que o número está (para a aba Log dos grupos). */
async function groups() {
  if (sock && state.status === 'open') {
    try { const all = await sock.groupFetchAllParticipating(); for (const g of Object.values(all)) subjects.set(g.id, g.subject || ''); LOG.setGroups(subjects); } catch { /* */ }
  }
  return [...subjects.entries()].map(([id, name]) => ({ id, name }));
}

module.exports = { start, begin, logout, status, payloadFor, groups };
