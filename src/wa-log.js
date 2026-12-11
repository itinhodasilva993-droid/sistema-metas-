'use strict';
/**
 * Log de entradas dos grupos (aba "Log dos grupos", só o ADM vê).
 *
 * O bot próprio (wa-native.js) recebe do WhatsApp os avisos de grupo ("fulano adicionou ciclano",
 * "ciclano entrou usando o link de convite", "saiu", "foi removido"). Aqui eles são guardados para os
 * grupos marcados (ex.: "Influências e Marketing" e "GR ...").
 *
 * O que o WhatsApp informa:
 *  - quem ADICIONOU (o número de quem fez a ação) -> exato;
 *  - que a pessoa ENTROU PELO LINK -> mas NÃO de quem era o link (o link do grupo é um só para todos).
 * Para saber "pelo link de quem", cada pessoa acompanhada (Renato, Larissa, Anne, Camille) tem um link
 * próprio do site (/entrar/<nome>): quem abre digita o WhatsApp e é mandado para o grupo. Quando esse
 * número entra no grupo, o log mostra de quem era o link.
 */
const crypto = require('node:crypto');
const { D } = require('./db');

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS wa_log_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    group_jid TEXT NOT NULL,
    group_name TEXT,
    kind TEXT NOT NULL,
    member_jid TEXT,
    member_phone TEXT,
    author_jid TEXT,
    author_phone TEXT,
    via_person_id INTEGER,
    at INTEGER NOT NULL,
    ukey TEXT NOT NULL UNIQUE
  )`,
  'CREATE INDEX IF NOT EXISTS ix_wa_log_events_at ON wa_log_events(at)',
  `CREATE TABLE IF NOT EXISTS wa_log_people (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    phone TEXT,
    slug TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS wa_log_clicks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    person_id INTEGER NOT NULL,
    group_jid TEXT NOT NULL,
    name TEXT,
    phone TEXT NOT NULL,
    at INTEGER NOT NULL,
    joined_at INTEGER
  )`,
  'CREATE INDEX IF NOT EXISTS ix_wa_log_clicks_phone ON wa_log_clicks(phone, at)',
  'CREATE TABLE IF NOT EXISTS wa_names (phone TEXT PRIMARY KEY, name TEXT NOT NULL, at INTEGER NOT NULL)',
];
const DEFAULT_PEOPLE = ['Renato', 'Larissa', 'Anne', 'Camille'];
const KINDS = { add: 'Adicionado', link: 'Entrou pelo link', request: 'Pediu para entrar', leave: 'Saiu', remove: 'Removido' };

let schemaReady = null;
function ensureSchema() {
  if (!schemaReady) {
    schemaReady = (async () => {
      for (const s of SCHEMA) await D.run(s);
      const seeded = await D.get("SELECT value FROM settings WHERE key = 'wa_log_seeded'");
      if (!seeded) {
        for (const n of DEFAULT_PEOPLE) await D.run('INSERT OR IGNORE INTO wa_log_people (name, slug, created_at) VALUES (?, ?, ?)', n, slugify(n), Date.now());
        await D.run("INSERT OR IGNORE INTO settings (key, value) VALUES ('wa_log_seeded', '1')");
      }
    })();
    schemaReady.catch(() => { schemaReady = null; });
  }
  return schemaReady;
}

const plain = (t) => String(t || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
function slugify(name) { return plain(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'pessoa'; }
const digits = (s) => String(s || '').split('@')[0].split(':')[0].replace(/\D/g, '');
/** Número só com dígitos, com 55 na frente quando for número do Brasil digitado sem DDI. */
function cleanPhone(s) {
  let d = digits(s);
  if (d.length === 10 || d.length === 11) d = '55' + d;
  return d;
}
/** Chave para comparar números do Brasil com ou sem o 9 extra: DDD + últimos 8 dígitos. */
function phoneKey(s) {
  const d = cleanPhone(s);
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) return d.slice(2, 4) + d.slice(-8);
  return d;
}
const samePhone = (a, b) => !!a && !!b && phoneKey(a) === phoneKey(b);
const groupKey = (jid) => crypto.createHash('sha1').update(String(jid)).digest('hex').slice(0, 10);

async function setting(key, value) {
  if (value === undefined) { const r = await D.get('SELECT value FROM settings WHERE key = ?', key); return r ? r.value : null; }
  await D.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, String(value));
}

// ---------- grupos acompanhados ----------
// setting wa_log_groups = { "<jid>": { on: 1|0, link: "https://chat.whatsapp.com/..." } }
async function groupConf() { try { return JSON.parse((await setting('wa_log_groups')) || '{}') || {}; } catch { return {}; } }
async function saveGroupConf(c) { await setting('wa_log_groups', JSON.stringify(c)); }
/** Nomes que já entram ligados: "Influências e Marketing" e grupos que começam com "GR". */
function autoGroup(name) {
  const n = plain(name);
  return n.includes('influencias e marketing') || n.includes('influencia e marketing') || /^gr\b/.test(n);
}

let known = new Map(); // jid -> nome (vem do bot)
let resolver = null;   // (jid @lid) -> número, vem do bot
function setGroups(map) {
  known = new Map(map);
  // guarda o nome dos grupos acompanhados (para aparecer certo mesmo com o bot desligado)
  groupConf().then((c) => {
    let ch = false;
    for (const [j, v] of Object.entries(c)) { const n = known.get(j); if (n && v.name !== n) { v.name = n; ch = true; } }
    if (ch) return saveGroupConf(c);
  }).catch(() => {});
}
const nameFor = (jid, c) => known.get(jid) || (c && c[jid] && c[jid].name) || 'Grupo';
function setResolver(fn) { resolver = fn; }

const isOn = (c, jid, name) => (c[jid] && c[jid].on !== undefined ? !!c[jid].on : autoGroup(name || known.get(jid) || ''));
async function isTracked(jid, name) {
  const c = await groupConf();
  if (c[jid] && c[jid].on !== undefined) return !!c[jid].on;
  if (name && autoGroup(name)) { c[jid] = { ...(c[jid] || {}), on: 1, name }; await saveGroupConf(c); return true; }
  return false;
}

async function phoneOf(jid, pn) {
  if (pn && /@s\.whatsapp\.net$/.test(pn)) return digits(pn);
  if (/@s\.whatsapp\.net$/.test(String(jid || ''))) return digits(jid);
  if (resolver && jid) { try { const r = await resolver(jid); if (r) return digits(r); } catch { /* */ } }
  return null;
}

// ---------- guardar eventos ----------
async function save(ev) {
  await ensureSchema();
  const member = ev.member_phone || digits(ev.member_jid);
  const ukey = `${ev.group_jid}|${phoneKey(member) || ev.member_jid}|${Math.round(ev.at / 1000)}|${ev.kind === 'leave' || ev.kind === 'remove' ? 'out' : 'in'}`;
  let via = null;
  if ((ev.kind === 'link' || ev.kind === 'add' || ev.kind === 'request') && ev.member_phone) {
    const clicks = await D.all('SELECT id, person_id, phone FROM wa_log_clicks WHERE group_jid = ? AND at > ? AND at <= ? ORDER BY at DESC',
      ev.group_jid, ev.at - 30 * 86400000, ev.at + 60000);
    const c = clicks.find((x) => samePhone(x.phone, ev.member_phone));
    if (c) {
      via = c.person_id;
      if (ev.kind !== 'request') await D.run('UPDATE wa_log_clicks SET joined_at = COALESCE(joined_at, ?) WHERE id = ?', ev.at, c.id);
    }
  }
  const r = await D.run(`INSERT OR IGNORE INTO wa_log_events (group_jid, group_name, kind, member_jid, member_phone, author_jid, author_phone, via_person_id, at, ukey)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ev.group_jid, ev.group_name || null, ev.kind, ev.member_jid || null, ev.member_phone || null,
  ev.author_jid || null, ev.author_phone || null, via, ev.at, ukey);
  return r.changes > 0;
}

/**
 * Aviso de grupo cru do WhatsApp (<notification type="w:gp2">), recebido ao vivo pelo bot.
 * É o único jeito de saber se a pessoa entrou PELO LINK (atributo reason="invite").
 */
async function handleNotification(node, groupName) {
  try {
    if (!node || !node.attrs || node.attrs.type !== 'w:gp2') return 0;
    const jid = node.attrs.from;
    if (!jid || !/@g\.us$/.test(jid)) return 0;
    const kids = Array.isArray(node.content) ? node.content : [];
    const child = kids.find((c) => c && typeof c === 'object' && c.tag);
    if (!child) return 0;
    const tag = child.tag;
    if (!['add', 'remove', 'leave', 'created_membership_requests'].includes(tag)) return 0;
    const name = groupName || known.get(jid) || '';
    if (!(await isTracked(jid, name))) return 0;
    const at = (Number(node.attrs.t) || Math.floor(Date.now() / 1000)) * 1000;
    const authorJid = node.attrs.participant || '';
    const authorPhone = await phoneOf(authorJid, node.attrs.participant_pn);
    const parts = (Array.isArray(child.content) ? child.content : []).filter((p) => p && p.tag === 'participant').map((p) => p.attrs || {});
    if (!parts.length && tag === 'created_membership_requests') parts.push({ jid: authorJid, phone_number: node.attrs.participant_pn });
    let n = 0;
    for (const p of parts) {
      const memberJid = p.jid || '';
      const memberPhone = await phoneOf(memberJid, p.phone_number || (p.lid && /@s\.whatsapp\.net$/.test(memberJid) ? memberJid : ''));
      const self = samePhone(memberPhone, authorPhone) || (memberJid && memberJid === authorJid);
      let kind;
      if (tag === 'add') kind = (child.attrs && /invite|link/i.test(child.attrs.reason || '')) || (self && !(child.attrs && child.attrs.reason)) ? 'link' : 'add';
      else if (tag === 'created_membership_requests') kind = 'request';
      else kind = tag === 'leave' || self ? 'leave' : 'remove';
      const viaLinkRequest = tag === 'created_membership_requests' && /invite|link/i.test((child.attrs && child.attrs.request_method) || '');
      const ev = {
        group_jid: jid, group_name: name, kind, member_jid: memberJid, member_phone: memberPhone,
        // quem entrou sozinho (link) não tem "quem adicionou"
        author_jid: kind === 'link' || kind === 'leave' || viaLinkRequest || self ? null : authorJid,
        author_phone: kind === 'link' || kind === 'leave' || viaLinkRequest || self ? null : authorPhone,
        at,
      };
      if (await save(ev)) n++;
    }
    return n;
  } catch (e) { console.log('  [Log grupos] erro:', e && e.message ? e.message : e); return 0; }
}

/**
 * Mensagem de sistema do histórico (quando o bot reconecta). Não diz se foi pelo link, mas diz quem adicionou.
 * Só usada para mensagens recuperadas (as ao vivo vêm por handleNotification).
 */
async function handleStub(msg, groupName, stubTypes) {
  try {
    const t = msg.messageStubType;
    const jid = msg.key && msg.key.remoteJid;
    if (!t || !jid || !/@g\.us$/.test(jid)) return 0;
    let kind = null;
    if (t === stubTypes.GROUP_PARTICIPANT_ADD) kind = 'add';
    else if (t === stubTypes.GROUP_PARTICIPANT_INVITE) kind = 'link';
    else if (t === stubTypes.GROUP_PARTICIPANT_LEAVE) kind = 'leave';
    else if (t === stubTypes.GROUP_PARTICIPANT_REMOVE) kind = 'remove';
    if (!kind) return 0;
    const name = groupName || known.get(jid) || '';
    if (!(await isTracked(jid, name))) return 0;
    const at = (Number(msg.messageTimestamp && msg.messageTimestamp.toNumber ? msg.messageTimestamp.toNumber() : msg.messageTimestamp) || 0) * 1000 || Date.now();
    const authorJid = (msg.key && msg.key.participant) || msg.participant || '';
    const authorPhone = await phoneOf(authorJid, msg.key && msg.key.participantAlt);
    let n = 0;
    for (const raw of msg.messageStubParameters || []) {
      let p; try { p = typeof raw === 'string' && raw.startsWith('{') ? JSON.parse(raw) : { id: raw }; } catch { p = { id: raw }; }
      const memberJid = p.id || '';
      const memberPhone = await phoneOf(memberJid, p.phoneNumber);
      const self = samePhone(memberPhone, authorPhone) || memberJid === authorJid;
      let k = kind;
      if (k === 'add' && self) k = 'link';
      if (k === 'remove' && self) k = 'leave';
      if (await save({ group_jid: jid, group_name: name, kind: k, member_jid: memberJid, member_phone: memberPhone,
        author_jid: k === 'link' || k === 'leave' ? null : authorJid, author_phone: k === 'link' || k === 'leave' ? null : authorPhone, at })) n++;
    }
    return n;
  } catch (e) { console.log('  [Log grupos] erro (histórico):', e && e.message ? e.message : e); return 0; }
}

/** Guarda o nome (do perfil do WhatsApp) de quem manda mensagem, para o log mostrar nome e não só número. */
const nameSeen = new Map();
async function noteName(phone, name) {
  const p = digits(phone);
  if (!p || !name || nameSeen.get(p) === name) return;
  nameSeen.set(p, name);
  try { await ensureSchema(); await D.run('INSERT INTO wa_names (phone, name, at) VALUES (?, ?, ?) ON CONFLICT(phone) DO UPDATE SET name = excluded.name, at = excluded.at', p, String(name).slice(0, 60), Date.now()); } catch { /* */ }
}

// ---------- painel ----------
async function people() { await ensureSchema(); return D.all('SELECT id, name, phone, slug FROM wa_log_people ORDER BY id'); }

async function overview({ person, group, kind, all, days } = {}, origin = '') {
  await ensureSchema();
  const ppl = await people();
  const conf = await groupConf();
  const span = Math.min(365, Math.max(1, parseInt(days, 10) || 30));
  const since = Date.now() - span * 86400000;
  const rows = await D.all('SELECT * FROM wa_log_events WHERE at >= ? ORDER BY at DESC LIMIT 3000', since);
  const names = new Map((await D.all('SELECT phone, name FROM wa_names')).map((r) => [phoneKey(r.phone), r.name]));
  const byPhone = (ph) => ppl.find((p) => samePhone(p.phone, ph));
  const nameOf = (ph) => { if (!ph) return ''; const p = byPhone(ph); return p ? p.name : (names.get(phoneKey(ph)) || ''); };

  const events = rows.map((e) => {
    const authorP = byPhone(e.author_phone);
    const viaP = e.via_person_id ? ppl.find((p) => p.id === e.via_person_id) : null;
    const memberP = byPhone(e.member_phone);
    return {
      id: e.id, at: e.at, kind: e.kind, kindLabel: KINDS[e.kind] || e.kind,
      group: e.group_name || known.get(e.group_jid) || 'Grupo', groupJid: e.group_jid,
      member: { phone: e.member_phone, name: nameOf(e.member_phone), person: memberP ? memberP.id : null },
      author: e.author_phone || e.author_jid ? { phone: e.author_phone, name: nameOf(e.author_phone), person: authorP ? authorP.id : null } : null,
      via: viaP ? { id: viaP.id, name: viaP.name } : null,
      people: [authorP && authorP.id, viaP && viaP.id, memberP && memberP.id].filter(Boolean),
    };
  });
  let list = events;
  if (!all || all === '0') list = list.filter((e) => e.people.length);
  if (person) list = list.filter((e) => e.people.includes(parseInt(person, 10)));
  if (group) list = list.filter((e) => e.groupJid === group);
  if (kind) list = list.filter((e) => e.kind === kind);

  // placar por pessoa (no período)
  const board = ppl.map((p) => ({
    id: p.id, name: p.name, phone: p.phone, slug: p.slug,
    added: events.filter((e) => e.kind === 'add' && e.author && e.author.person === p.id).length,
    viaLink: events.filter((e) => e.via && e.via.id === p.id && e.kind !== 'request').length,
    removed: events.filter((e) => e.kind === 'remove' && e.author && e.author.person === p.id).length,
  }));

  // grupos: os que o bot conhece + os que já têm config
  const jids = new Set([...known.keys(), ...Object.keys(conf)]);
  const groups = [...jids].map((jid) => {
    const name = known.get(jid) || (conf[jid] && conf[jid].name) || (rows.find((r) => r.group_jid === jid) || {}).group_name || 'Grupo';
    const c = conf[jid] || {};
    const on = c.on !== undefined ? !!c.on : autoGroup(name);
    return { jid, name, on, link: c.link || '', key: groupKey(jid) };
  }).filter((g) => g.on || !/^prospect\b/.test(plain(g.name)))
    .sort((a, b) => (b.on - a.on) || a.name.localeCompare(b.name, 'pt-BR'));

  const clicks = await D.all('SELECT c.*, p.name AS person_name FROM wa_log_clicks c LEFT JOIN wa_log_people p ON p.id = c.person_id WHERE c.at >= ? ORDER BY c.at DESC LIMIT 200', since);
  return {
    days: span, events: list.slice(0, 500), total: list.length, board, people: ppl, groups,
    clicks: clicks.map((c) => ({ id: c.id, at: c.at, person: c.person_name, name: c.name, phone: c.phone, group: nameFor(c.group_jid, conf), joinedAt: c.joined_at })),
    origin, kinds: KINDS,
  };
}

async function setGroup(jid, body = {}) {
  if (!jid || !/@g\.us$/.test(jid)) return { error: 'Grupo inválido.' };
  const c = await groupConf();
  const cur = c[jid] || {};
  if (body.on !== undefined) cur.on = body.on ? 1 : 0;
  if (body.link !== undefined) {
    const l = String(body.link || '').trim();
    if (l && !/^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/.test(l)) return { error: 'Cole o link do grupo, no formato https://chat.whatsapp.com/...' };
    cur.link = l;
  }
  if (known.get(jid)) cur.name = known.get(jid);
  c[jid] = cur;
  await saveGroupConf(c);
  return { ok: true };
}

async function savePerson(id, body = {}) {
  await ensureSchema();
  const name = String(body.name || '').trim().slice(0, 40);
  const phoneRaw = String(body.phone || '').trim();
  const phone = phoneRaw ? cleanPhone(phoneRaw) : '';
  if (phone && (phone.length < 12 || phone.length > 15)) return { error: 'Número inválido. Use DDD + número, ex.: 19 99999-9999.' };
  if (id) {
    const p = await D.get('SELECT * FROM wa_log_people WHERE id = ?', id);
    if (!p) return { error: 'Pessoa não encontrada.', code: 404 };
    await D.run('UPDATE wa_log_people SET name = ?, phone = ? WHERE id = ?', name || p.name, phone || null, id);
    return { ok: true };
  }
  if (!name) return { error: 'Digite o nome.' };
  let slug = slugify(name); let i = 2;
  while (await D.get('SELECT 1 FROM wa_log_people WHERE slug = ?', slug)) slug = `${slugify(name)}-${i++}`;
  await D.run('INSERT INTO wa_log_people (name, phone, slug, created_at) VALUES (?, ?, ?, ?)', name, phone || null, slug, Date.now());
  return { ok: true };
}
async function deletePerson(id) { await ensureSchema(); await D.run('DELETE FROM wa_log_people WHERE id = ?', id); return { ok: true }; }

// ---------- página pública /entrar/<pessoa>/<grupo> ----------
async function invitePage(slug, key) {
  await ensureSchema();
  const p = await D.get('SELECT id, name FROM wa_log_people WHERE slug = ?', String(slug || '').toLowerCase());
  if (!p) return null;
  const conf = await groupConf();
  const jid = Object.keys(conf).find((j) => groupKey(j) === key && conf[j].link && isOn(conf, j));
  if (!jid) return null;
  return { person: p, jid, name: nameFor(jid, conf), link: conf[jid].link };
}
async function registerClick(slug, key, body = {}) {
  const pg = await invitePage(slug, key);
  if (!pg) return { error: 'Link de convite não encontrado.', code: 404 };
  const phone = cleanPhone(body.phone);
  if (phone.length < 12 || phone.length > 15) return { error: 'Digite seu WhatsApp com DDD, ex.: 19 99999-9999.' };
  const name = String(body.name || '').trim().slice(0, 60);
  const dup = await D.get('SELECT id FROM wa_log_clicks WHERE person_id = ? AND group_jid = ? AND phone = ? AND at > ?', pg.person.id, pg.jid, phone, Date.now() - 3600000);
  if (!dup) await D.run('INSERT INTO wa_log_clicks (person_id, group_jid, name, phone, at) VALUES (?, ?, ?, ?, ?)', pg.person.id, pg.jid, name || null, phone, Date.now());
  if (name) await noteName(phone, name);
  return { ok: true, link: pg.link };
}

module.exports = {
  ensureSchema, handleNotification, handleStub, noteName, setGroups, setResolver,
  overview, setGroup, savePerson, deletePerson, invitePage, registerClick,
  // para testes
  _t: { phoneKey, samePhone, cleanPhone, autoGroup, groupKey, slugify },
};
