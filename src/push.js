/* Notificações push (Web Push) para o ADM.
   As chaves VAPID são criadas sozinhas na primeira vez e guardadas no banco
   (ou podem vir das variáveis VAPID_PUBLIC_KEY e VAPID_PRIVATE_KEY). */
const webpush = require('web-push');
const { D } = require('./db');

let keysPromise = null;
function keys() {
  if (!keysPromise) {
    keysPromise = (async () => {
      let pub = process.env.VAPID_PUBLIC_KEY, priv = process.env.VAPID_PRIVATE_KEY;
      if (!pub || !priv) {
        let row = await D.get("SELECT value FROM secrets WHERE key = 'vapid'");
        if (!row) {
          const k = webpush.generateVAPIDKeys();
          await D.run("INSERT OR IGNORE INTO secrets (key, value) VALUES ('vapid', ?)", JSON.stringify({ pub: k.publicKey, priv: k.privateKey }));
          row = await D.get("SELECT value FROM secrets WHERE key = 'vapid'");
        }
        ({ pub, priv } = JSON.parse(row.value));
      }
      const subject = process.env.VAPID_SUBJECT || process.env.RENDER_EXTERNAL_URL || 'https://sistema-metas.onrender.com';
      webpush.setVapidDetails(subject, pub, priv);
      return pub;
    })();
    keysPromise.catch(() => { keysPromise = null; });
  }
  return keysPromise;
}

async function publicKey() { return keys(); }

async function subscribe(userId, sub, ua) {
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || sub.endpoint.length > 1000) throw new Error('Inscrição inválida.');
  const k = sub.keys || {};
  if (typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) throw new Error('Inscrição inválida.');
  await D.run(`INSERT INTO push_subs (endpoint, user_id, p256dh, auth, ua, created_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(endpoint) DO UPDATE SET user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, ua = excluded.ua`,
  sub.endpoint, userId, k.p256dh, k.auth, String(ua || '').slice(0, 200), Date.now());
}

async function unsubscribe(userId, endpoint) {
  await D.run('DELETE FROM push_subs WHERE endpoint = ? AND user_id = ?', String(endpoint || ''), userId);
}

async function countFor(userId) {
  const r = await D.get('SELECT COUNT(*) AS c FROM push_subs WHERE user_id = ?', userId);
  return Number(r.c);
}

async function sendTo(subs, payload) {
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(payload), { TTL: 6 * 3600, urgency: 'high' });
    } catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) await D.run('DELETE FROM push_subs WHERE endpoint = ?', s.endpoint);
      else console.error('  Falha ao enviar notificação:', e.statusCode || '', e.body || e.message);
    }
  }));
  return subs.length;
}

// Envia para os aparelhos de uma pessoa. Nunca derruba quem chamou.
async function notifyUser(userId, payload) {
  try {
    await keys();
    return await sendTo(await D.all('SELECT p.* FROM push_subs p JOIN users u ON u.id = p.user_id WHERE p.user_id = ? AND u.active = 1', userId), payload);
  } catch (e) { console.error('  Falha nas notificações:', e.message); return 0; }
}

// Envia para todos os aparelhos dos ADMs. Nunca derruba quem chamou.
async function notifyAdmins(payload) {
  try {
    await keys();
    const subs = await D.all(`SELECT p.* FROM push_subs p JOIN users u ON u.id = p.user_id WHERE u.role = 'admin' AND u.active = 1`);
    return await sendTo(subs, payload);
  } catch (e) { console.error('  Falha nas notificações:', e.message); return 0; }
}

module.exports = { publicKey, subscribe, unsubscribe, countFor, notifyAdmins, notifyUser };
