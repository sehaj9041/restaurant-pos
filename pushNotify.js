// Customer push notifications for website orders (iOS app, via Firebase Cloud Messaging).
// The app registers its FCM token with the customer's phone (/api/push/register, same profile token as the website login).
// A small poller then watches the website orders of those phones and pushes when the track-page step moves forward
// (accepted, ready, out for delivery, delivered, cancelled). Needs env FIREBASE_SERVICE_ACCOUNT (service-account JSON, plain or base64);
// without it everything stays off and the register endpoint just stores tokens.
const POLL_MS = 7000;

function loadAdmin() {
  let raw = String(process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  try {
    if (raw[0] !== '{') raw = Buffer.from(raw, 'base64').toString('utf8');
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    initializeApp({ credential: cert(JSON.parse(raw)) });
    return { messaging: () => getMessaging() };
  } catch (e) { console.error('[PUSH] Firebase init fail:', e.message); return null; }
}

// step rank used to push only forward moves (a recall from the KDS must not re-notify)
function stageOf(shaped) {
  const isDel = /delivery/i.test(shaped.order_type || '');
  if (shaped.state === 'rejected') return { key: 'rejected', rank: 9 };
  if (shaped.state === 'done') return { key: 'done', rank: isDel ? 4 : 2 };
  return { key: 'a' + shaped.step, rank: shaped.step };
}

function messageFor(o, shaped, st) {
  const isDel = /delivery/i.test(o.order_type || '');
  const tk = o.token_no ? `Token #${o.token_no}: ` : '';
  if (st.key === 'rejected') return { title: 'Order cancel ho gaya ❌', body: tk + 'Zyada jaankari ke liye restaurant se sampark karein.' };
  if (st.key === 'a1') return { title: 'Order accept ho gaya ✅', body: tk + 'Aapka khana ban raha hai.' };
  if (st.key === 'a3') return { title: 'Out for delivery 🛵', body: tk + (o.rider_name ? o.rider_name + ' aapka order le kar aa raha hai.' : 'Rider aapka order le kar aa raha hai.') };
  if (st.key === 'done' && isDel) return { title: 'Order deliver ho gaya 🎉', body: tk + 'Khana enjoy karein! Rate karna na bhulein.' };
  if (st.key === 'a2' || st.key === 'done') return { title: 'Order ready hai 🍽', body: tk + (isDel ? 'Rider jaldi hi nikalne wala hai.' : (/takeaway|pickup/i.test(o.order_type || '') ? 'Pickup ke liye taiyaar hai.' : 'Counter se apna order collect karein.')) };
  return null;
}

// Stamp card line added to the "delivered / ready" push: where the customer stands now
function stampLine(d) {
  if (!d || !d.enabled) return '';
  const n = Number(d.orders_needed) || 0;
  if (d.available > 0) return '🎁 Aapka FREE item ready hai! Agle order me chuniye.';
  if (!n || d.progress === undefined) return '';
  const left = n - d.progress;
  return left === 1 ? `🔥 Aapke ${d.progress}/${n} stamps hain. Bas 1 order aur → FREE item!` : `🎟 Aapke ${d.progress}/${n} stamps hain. ${left} order aur → FREE item.`;
}

function register(app, { dbAllAsync, profileTokenOk, shapeTrackOrder, stampStatus }) {
  dbAllAsync(`CREATE TABLE IF NOT EXISTS push_tokens (token TEXT PRIMARY KEY, phone TEXT NOT NULL, platform TEXT DEFAULT 'ios', updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`, [])
    .then(() => dbAllAsync('CREATE INDEX IF NOT EXISTS push_tokens_phone ON push_tokens (phone)', []))
    .catch(e => console.error('push_tokens table error:', e.message));
  dbAllAsync(`CREATE TABLE IF NOT EXISTS push_order_state (order_id INTEGER PRIMARY KEY, key TEXT, rank INTEGER DEFAULT 0)`, [])
    .catch(e => console.error('push_order_state table error:', e.message));

  app.post('/api/push/register', async (req, res) => {
    try {
      const phone = String(req.body.phone || '').replace(/\D/g, '').slice(-10);
      const token = String(req.body.token || '').trim();
      console.log(`[PUSH] register try: phone ${phone.length === 10 ? '***' + phone.slice(-4) : 'len ' + phone.length}, fcm len ${token.length}, profile token len ${String(req.body.profile_token || '').length}`);
      if (phone.length !== 10 || token.length < 20 || token.length > 400) return res.status(400).json({ error: 'phone/token sahi nahi' });
      if (!(await profileTokenOk(phone, req.body.profile_token))) { console.log('[PUSH] register rejected: profile token match nahi hua'); return res.status(401).json({ error: 'verify nahi hua' }); }
      await dbAllAsync(`INSERT INTO push_tokens (token, phone, platform, updated_at) VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT (token) DO UPDATE SET phone = excluded.phone, platform = excluded.platform, updated_at = CURRENT_TIMESTAMP RETURNING token`, [token, phone, req.body.platform === 'android' ? 'android' : 'ios']);
      console.log('[PUSH] token registered for ***' + phone.slice(-4));
      res.json({ ok: true });
    } catch (e) { console.error('[PUSH] register:', e.message); res.status(500).json({ error: 'register nahi hua' }); }
  });

  // Logout / number change in the app
  app.post('/api/push/unregister', async (req, res) => {
    try { await dbAllAsync('DELETE FROM push_tokens WHERE token = ? RETURNING token', [String(req.body.token || '')]); } catch (e) { /* best effort */ }
    res.json({ ok: true });
  });

  const admin = loadAdmin();
  if (!admin) { console.log('[PUSH] FIREBASE_SERVICE_ACCOUNT set nahi hai: push notifications band (tokens save hote rahenge).'); return; }

  async function send(phone, msg, orderId) {
    const rows = await dbAllAsync('SELECT token FROM push_tokens WHERE phone = ?', [phone]);
    if (!rows.length) return;
    const tokens = rows.map(r => r.token);
    const r = await admin.messaging().sendEachForMulticast({
      tokens, notification: { title: msg.title, body: msg.body }, data: { order_id: String(orderId) },
      apns: { payload: { aps: { sound: 'default' } } },
      android: { priority: 'high', notification: { channelId: 'orders', sound: 'default' } }
    });
    console.log(`[PUSH] order #${orderId} "${msg.title}": ${r.successCount} ok, ${r.failureCount} fail` + r.responses.filter(x => !x.success).map(x => ' ' + ((x.error && x.error.code) || '')).join(''));
    const dead = [];
    r.responses.forEach((x, i) => { if (!x.success && /registration-token-not-registered|invalid-registration-token|invalid-argument/.test((x.error && x.error.code) || '')) dead.push(tokens[i]); });
    for (const t of dead) await dbAllAsync('DELETE FROM push_tokens WHERE token = ? RETURNING token', [t]).catch(() => {});
  }

  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const orders = await dbAllAsync(`
        SELECT o.id, o.order_type, o.status, o.delivered_at, o.rider_name, o.token_no, RIGHT(o.customer_phone, 10) AS ph, EXTRACT(EPOCH FROM (NOW() - o.created_at)) AS age_s, s.key AS prev_key, COALESCE(s.rank, -1) AS prev_rank
        FROM orders o LEFT JOIN push_order_state s ON s.order_id = o.id
        WHERE o.source IN ('ONLINE', 'TABLE_QR') AND o.created_at > NOW() - INTERVAL '1 day'
          AND UPPER(COALESCE(o.status, '')) <> 'HOLD' AND COALESCE(o.cancel_reason, '') <> 'ONLINE_PAY_ABANDONED'
          AND RIGHT(o.customer_phone, 10) IN (SELECT phone FROM push_tokens)
          AND (s.key IS NULL OR s.key NOT IN ('done', 'rejected'))`, []);
      for (const o of orders) {
        const shaped = shapeTrackOrder(o, []);
        const st = stageOf(shaped);
        if (o.prev_key === st.key) continue;
        const first = o.prev_key == null;
        await dbAllAsync(`INSERT INTO push_order_state (order_id, key, rank) VALUES (?, ?, ?) ON CONFLICT (order_id) DO UPDATE SET key = excluded.key, rank = excluded.rank RETURNING order_id`, [o.id, st.key, st.rank]);
        if (st.rank <= Number(o.prev_rank)) continue; // went back (KDS recall): no push
        if (first && st.key === 'a0') continue;        // just placed, the customer is looking at it
        if (first && Number(o.age_s) > 1800) continue;  // old order seen for the first time (e.g. token just registered): remember it, do not replay old updates
        console.log(`[PUSH] order #${o.id} -> ${st.key}`);
        const msg = messageFor(o, shaped, st);
        if (msg && st.key === 'done' && stampStatus) { try { const sl = stampLine(await stampStatus(o.ph)); if (sl) msg.body += ' ' + sl; } catch (e) { /* stamp line is a bonus: never block the push */ } }
        if (msg) await send(o.ph, msg, o.id).catch(e => console.error('[PUSH] send:', e.message));
      }
    } catch (e) { console.error('[PUSH] poll:', e.message); }
    busy = false;
  }
  setInterval(tick, POLL_MS).unref();
  console.log('[PUSH] Firebase push chalu hai.');
}

module.exports = { register };
