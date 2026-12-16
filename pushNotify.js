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

function register(app, { dbAllAsync, profileTokenOk, shapeTrackOrder, stampStatus, getSettingsConfig, saveSettingsConfig }) {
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

  // One FCM call per <=500 tokens; tokens Firebase says are dead are deleted
  async function pushTokens(tokens, msg, data) {
    let ok = 0, fail = 0;
    for (let k = 0; k < tokens.length; k += 500) {
      const part = tokens.slice(k, k + 500);
      const r = await admin.messaging().sendEachForMulticast({
        tokens: part, notification: { title: msg.title, body: msg.body }, data: data || {},
        apns: { payload: { aps: { sound: 'default' } } },
        android: { priority: 'high', notification: { channelId: 'orders', sound: 'default' } }
      });
      ok += r.successCount; fail += r.failureCount;
      const dead = [];
      r.responses.forEach((x, i) => { if (!x.success && /registration-token-not-registered|invalid-registration-token|invalid-argument/.test((x.error && x.error.code) || '')) dead.push(part[i]); });
      for (const t of dead) await dbAllAsync('DELETE FROM push_tokens WHERE token = ? RETURNING token', [t]).catch(() => {});
    }
    return { ok, fail };
  }

  async function send(phone, msg, orderId) {
    const rows = await dbAllAsync('SELECT token FROM push_tokens WHERE phone = ?', [phone]);
    if (!rows.length) return;
    const r = await pushTokens(rows.map(x => x.token), msg, { order_id: String(orderId) });
    console.log(`[PUSH] order #${orderId} "${msg.title}": ${r.ok} ok, ${r.fail} fail`);
  }

  // ---------- Promotional pushes (daily offer, personal nudges, owner's manual send) ----------
  // Config lives in settings config as push_promo. At most one promo per phone per ~12 h (push_log); personal nudges also have a per-phone cooldown.
  dbAllAsync(`CREATE TABLE IF NOT EXISTS push_log (phone TEXT NOT NULL, kind TEXT NOT NULL, sent_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)`, [])
    .then(() => dbAllAsync('CREATE INDEX IF NOT EXISTS push_log_phone ON push_log (phone, sent_at)', []))
    .catch(e => console.error('push_log table error:', e.message));
  dbAllAsync(`CREATE TABLE IF NOT EXISTS push_runs (kind TEXT PRIMARY KEY, run_date TEXT, result TEXT)`, []).catch(e => console.error('push_runs table error:', e.message));

  const TIME_RE = /^([01]?\d|2[0-3]):[0-5]\d$/;
  const mins = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
  const cleanTime = (v, d) => (TIME_RE.test(String(v || '')) ? String(v) : d);
  const cleanInt = (v, lo, hi, d) => { v = Math.floor(Number(v)); return isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
  async function promoConfig() {
    const c = ((await getSettingsConfig()).push_promo) || {}, d = c.daily || {}, p = c.personal || {};
    return {
      daily: { enabled: !!d.enabled, time: cleanTime(d.time, '18:00'), days: (Array.isArray(d.days) ? d.days : []).map(Number).filter(x => x >= 0 && x <= 6),
        title: String(d.title || 'Aaj kuch tasty ho jaye? 😋').slice(0, 60), body: String(d.body || 'Vishal Foodiez se apna favourite order karein.').slice(0, 200) },
      personal: { enabled: !!p.enabled, time: cleanTime(p.time, '17:30'), inactive_days: cleanInt(p.inactive_days, 1, 90, 7), cooldown_days: cleanInt(p.cooldown_days, 1, 30, 3) }
    };
  }
  async function tokenMap() {
    const map = {};
    (await dbAllAsync('SELECT phone, token FROM push_tokens', [])).forEach(r => { (map[r.phone] = map[r.phone] || []).push(r.token); });
    return map;
  }
  const logSent = (phone, kind) => dbAllAsync('INSERT INTO push_log (phone, kind) VALUES (?, ?) RETURNING phone', [phone, kind]).catch(() => {});
  async function recentPhones(kinds, intervalSql, param) {
    const rows = await dbAllAsync(`SELECT DISTINCT phone FROM push_log WHERE ${kinds ? 'kind IN (' + kinds.map(() => '?').join(',') + ') AND ' : ''}sent_at > NOW() - ${intervalSql}`, (kinds || []).concat(param == null ? [] : [param]));
    return new Set(rows.map(r => r.phone));
  }

  // The same message to every registered phone (skips phones that already got a promo in the last 12 h)
  async function sendBroadcast(msg, kind, onlyPhone) {
    const map = await tokenMap(), skip = onlyPhone ? new Set() : await recentPhones(null, "INTERVAL '12 hours'");
    const phones = Object.keys(map).filter(ph => (!onlyPhone || ph === onlyPhone) && !skip.has(ph));
    const tokens = phones.reduce((a, ph) => a.concat(map[ph]), []);
    if (!tokens.length) return { phones: 0, ok: 0, fail: 0 };
    const r = await pushTokens(tokens, msg, { type: 'promo' });
    for (const ph of phones) await logSent(ph, kind);
    return { phones: phones.length, ok: r.ok, fail: r.fail };
  }

  // Personal nudges: FREE item waiting > only 1 stamp left > not ordered for N days. Only people who ordered in the last 120 days; one nudge per cooldown. dry = just count.
  async function runPersonal(P, dry) {
    const map = await tokenMap(), phones = Object.keys(map), out = { free_item: 0, one_left: 0, inactive: 0, sent: 0, fail: 0 };
    if (!phones.length) return out;
    const last = {};
    (await dbAllAsync(`SELECT pt.phone, EXTRACT(EPOCH FROM (NOW() - MAX(o.created_at))) / 86400 AS days FROM (SELECT DISTINCT phone FROM push_tokens) pt
      JOIN orders o ON RIGHT(o.customer_phone, 10) = pt.phone AND UPPER(COALESCE(o.status, '')) NOT IN ('VOID', 'CANCELLED', 'HOLD') GROUP BY pt.phone`, [])).forEach(r => { last[r.phone] = Number(r.days); });
    const cool = await recentPhones(['personal'], "INTERVAL '1 day' * ?", P.cooldown_days), today = await recentPhones(null, "INTERVAL '12 hours'");
    for (const ph of phones) {
      if (cool.has(ph) || today.has(ph) || !(ph in last) || last[ph] > 120) continue;
      let st = null; try { st = stampStatus ? await stampStatus(ph) : null; } catch (e) { st = null; }
      const n = st ? Number(st.orders_needed) || 0 : 0;
      let msg = null, key = '';
      if (st && st.enabled && st.available > 0) { key = 'free_item'; msg = { title: 'Aapka FREE item wait kar raha hai 🎁', body: 'Aaj order karein aur apna FREE item chunein.' }; }
      else if (st && st.enabled && n >= 2 && st.progress !== undefined && n - st.progress === 1) { key = 'one_left'; msg = { title: 'Bas 1 order aur! 🔥', body: `Aapke ${st.progress}/${n} stamps hain. Agla order = FREE item.` }; }
      else if (last[ph] >= P.inactive_days) { key = 'inactive'; msg = { title: 'Aapko miss kar rahe hain 😊', body: 'Kaafi din ho gaye! Aaj apna favourite order karein. ' + stampLine(st) }; }
      if (!msg) continue;
      out[key]++;
      if (dry) continue;
      try { const r = await pushTokens(map[ph], msg, { type: 'promo' }); out.sent += r.ok; out.fail += r.fail; await logSent(ph, 'personal'); }
      catch (e) { console.error('[PUSH] personal:', e.message); }
    }
    return out;
  }

  async function claimRun(kind, d) {
    const r = await dbAllAsync(`INSERT INTO push_runs (kind, run_date) VALUES (?, ?) ON CONFLICT (kind) DO UPDATE SET run_date = excluded.run_date, result = NULL WHERE push_runs.run_date <> excluded.run_date RETURNING kind`, [kind, d]);
    return r.length > 0;
  }
  // The promo tick runs every minute: it must not touch the database (Neon sleeps after 5 idle minutes) unless a send is actually due.
  // So the settings are cached in memory (dropped when the owner saves them) and the clock is read in JS, not with a query.
  let promoCache = null;
  const localClock = () => {
    const now = new Date(), tz = { timeZone: 'Asia/Kolkata' };
    const dow = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].indexOf(now.toLocaleDateString('en-US', Object.assign({ weekday: 'short' }, tz)).toLowerCase().slice(0, 3));
    return { hm: now.toLocaleTimeString('en-GB', Object.assign({ hour: '2-digit', minute: '2-digit', hour12: false }, tz)), dow, d: now.toLocaleDateString('sv-SE', tz) };
  };
  async function promoTick() {
    if (!admin) return;
    try {
      const c = promoCache || (promoCache = await promoConfig());
      if (!c.daily.enabled && !c.personal.enabled) return;
      const { hm, dow, d } = localClock(), now = mins(hm);
      for (const kind of ['personal', 'daily']) { // personal first: those phones are then skipped by the daily broadcast
        const k = c[kind]; if (!k.enabled) continue;
        if (kind === 'daily' && k.days.length && !k.days.includes(dow)) continue;
        const at = mins(k.time); if (now < at || now > at + 120) continue; // a late restart must not send in the middle of the night
        if (!(await claimRun(kind, d))) continue;
        const r = kind === 'daily' ? await sendBroadcast({ title: k.title, body: k.body }, 'daily') : await runPersonal(k, false);
        console.log(`[PUSH] promo ${kind}:`, JSON.stringify(r));
        await dbAllAsync('UPDATE push_runs SET result = ? WHERE kind = ? RETURNING kind', [JSON.stringify(r), kind]).catch(() => {});
      }
    } catch (e) { console.error('[PUSH] promo tick:', e.message); }
  }
  setInterval(promoTick, 60000).unref();

  // Owner panel (guarded by the /loyalty-admin owner rule)
  app.get('/api/loyalty-admin/push', async (req, res) => {
    try {
      const t = (await dbAllAsync("SELECT COUNT(DISTINCT phone)::int AS phones, COUNT(*)::int AS tokens, COUNT(*) FILTER (WHERE platform = 'android')::int AS android, COUNT(*) FILTER (WHERE platform <> 'android')::int AS ios FROM push_tokens", []))[0];
      res.json({ firebase: !!admin, devices: t, config: await promoConfig(), runs: await dbAllAsync('SELECT kind, run_date, result FROM push_runs', []) });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.put('/api/loyalty-admin/push', async (req, res) => {
    try {
      const b = req.body || {}, d = b.daily || {}, p = b.personal || {}, cur = await promoConfig();
      const title = String(d.title || '').trim().slice(0, 60), body = String(d.body || '').trim().slice(0, 200);
      if (d.enabled && (!title || !body)) return res.status(400).json({ error: 'Daily message ka title aur text dono daalein' });
      const cfg = {
        daily: { enabled: !!d.enabled, time: cleanTime(d.time, cur.daily.time), days: (Array.isArray(d.days) ? d.days : []).map(Number).filter(x => x >= 0 && x <= 6), title: title || cur.daily.title, body: body || cur.daily.body },
        personal: { enabled: !!p.enabled, time: cleanTime(p.time, cur.personal.time), inactive_days: cleanInt(p.inactive_days, 1, 90, 7), cooldown_days: cleanInt(p.cooldown_days, 1, 30, 3) }
      };
      await saveSettingsConfig({ push_promo: cfg });
      promoCache = null;
      res.json({ success: true, config: cfg });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/loyalty-admin/push/preview', async (req, res) => {
    try { res.json(await runPersonal((await promoConfig()).personal, true)); } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Send now: to every device, or only to one phone (test)
  app.post('/api/loyalty-admin/push/send', async (req, res) => {
    try {
      if (!admin) return res.status(400).json({ error: 'Firebase set nahi hai (FIREBASE_SERVICE_ACCOUNT)' });
      const title = String(req.body.title || '').trim().slice(0, 60), body = String(req.body.body || '').trim().slice(0, 200);
      const phone = String(req.body.phone || '').replace(/\D/g, '').slice(-10);
      if (!title || !body) return res.status(400).json({ error: 'Title aur message daalein' });
      if (req.body.phone && phone.length !== 10) return res.status(400).json({ error: '10 digit phone daalein' });
      const r = await sendBroadcast({ title, body }, 'manual', phone || '');
      if (!r.phones) return res.status(400).json({ error: phone ? 'Is number par app registered nahi hai' : 'Koi device registered nahi hai' });
      res.json(Object.assign({ success: true }, r));
    } catch (e) { console.error('[PUSH] manual send:', e.message); res.status(500).json({ error: e.message }); }
  });

  if (!admin) { console.log('[PUSH] FIREBASE_SERVICE_ACCOUNT set nahi hai: push notifications band (tokens save hote rahenge).'); return; }

  // The order poller only runs while there is something to watch. With nothing to watch it stops (no database queries, so Neon can sleep) and any write request
  // to the API (server.js calls app.locals.pushWake) starts it again a moment later; it also takes one look shortly after a restart.
  let busy = false, timer = null, idle = false;
  function schedule(n) {
    clearTimeout(timer); timer = null;
    if (n === 0) { idle = true; return; }
    idle = false;
    timer = setTimeout(tick, POLL_MS); timer.unref();
  }
  app.locals.pushWake = () => { if (idle && !timer) { idle = false; timer = setTimeout(tick, 1500); timer.unref(); } };
  async function tick() {
    if (busy) return;
    busy = true;
    let n = -1;   // -1 = the check failed: keep trying
    try {
      const orders = await dbAllAsync(`
        SELECT o.id, o.order_type, o.status, o.delivered_at, o.rider_name, o.token_no, RIGHT(o.customer_phone, 10) AS ph, EXTRACT(EPOCH FROM (NOW() - o.created_at)) AS age_s, s.key AS prev_key, COALESCE(s.rank, -1) AS prev_rank
        FROM orders o LEFT JOIN push_order_state s ON s.order_id = o.id
        WHERE o.source IN ('ONLINE', 'TABLE_QR') AND o.created_at > NOW() - INTERVAL '1 day'
          AND UPPER(COALESCE(o.status, '')) <> 'HOLD' AND COALESCE(o.cancel_reason, '') <> 'ONLINE_PAY_ABANDONED'
          AND RIGHT(o.customer_phone, 10) IN (SELECT phone FROM push_tokens)
          AND (s.key IS NULL OR s.key NOT IN ('done', 'rejected'))`, []);
      n = orders.length;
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
    schedule(n);
  }
  timer = setTimeout(tick, 5000); timer.unref();
  console.log('[PUSH] Firebase push chalu hai.');
}

module.exports = { register };
