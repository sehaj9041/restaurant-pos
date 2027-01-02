// Customer engagement: coupons, loyalty points and customer feedback.
//
// Loyalty: no separate ledger. A phone's balance is derived from its orders:
//   earned   = sum of floor(total * earn_per_100 / 100) over fully paid, non-void orders of that phone
//   redeemed = sum of orders.points_redeemed (non-void orders)
// so it stays correct whichever screen (POS, table settle, due settle...) marked the order paid.
// Config lives in settings.config.loyalty = { enabled, earn_per_100, point_value, min_redeem, max_redeem_pct,
//   earn_stop_at / earn_resume_at (orders placed in that window earn no points; balances already earned stay usable), expiry_days, bonus_enabled, bonus_start, bonus_end, bonus_multiplier, bonus_days, first_order_bonus, *_since }.
// The balance is replayed order by order (simulateLoyalty): points earned are lots, redemptions use the oldest lots first, lots expire
// `expiry_days` after they were earned. Expiry / bonus-hours / first-order bonus only apply from the day they were switched on (`*_since`),
// so existing customers keep their points and old orders are never re-valued.
//
// Coupons: table `coupons` (managed on /engagement.html, owner PIN). computeDiscount() is the single place that turns
// a coupon code / points to redeem into a rupee discount; createOrderHandler calls it so the client can never fake one.
//
// Feedback: receipts carry a QR (/api/feedback/qr/:orderId) that opens /feedback.html with a signed link.
const crypto = require('crypto');
const QRCode = require('qrcode');

const DEFAULT_LOYALTY = { enabled: false, earn_per_100: 5, point_value: 0.5, min_redeem: 50, max_redeem_pct: 50,
  expiry_days: 0, expiry_since: 0, bonus_enabled: false, bonus_start: '15:00', bonus_end: '18:00', bonus_multiplier: 2, bonus_days: [], bonus_since: 0, first_order_bonus: 0, first_bonus_since: 0, earn_stop_at: 0, earn_resume_at: 0 };
const DEFAULT_STAMPS = { enabled: false, orders_needed: 5, start: '00:00', end: '23:59', all_day: true, days: [], min_order: 0, redeem_min: 0, free_items: [], since: 0 };
const DEAD_STATUS = "('VOID', 'CANCELLED', 'HOLD')";

const numOr = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
// Points are no longer given for new orders (owner stopped earning); existing balances can still be used
const earnStoppedAt = (L, ms) => L.earn_stop_at > 0 && ms >= L.earn_stop_at && !(L.earn_resume_at > 0 && ms >= L.earn_resume_at);
const toMin = (hhmm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '')); return m ? Math.min(23, +m[1]) * 60 + Math.min(59, +m[2]) : 0; };

// Is the order time (IST wall clock: hour, minute, day of week) inside the double-points window?
function inBonusWindow(L, hh, mm, dow) {
  if (!L.bonus_enabled) return false;
  if (Array.isArray(L.bonus_days) && L.bonus_days.length && !L.bonus_days.includes(dow)) return false;
  const t = hh * 60 + mm, s = toMin(L.bonus_start), e = toMin(L.bonus_end);
  if (s === e) return false;
  return s < e ? (t >= s && t < e) : (t >= s || t < e); // window may run past midnight
}

// rows: that phone's orders (not void/hold), oldest first, with created_at, hh, mm, dow, total, paid_amount, is_complimentary, points_redeemed
const EARN_SOURCES = ['KIOSK', 'ONLINE', 'TABLE_QR'];
// events (optional array) is filled with { at, type: 'earn' | 'redeem' | 'expire', pts, order_id, note } for the statement screens
function simulateLoyalty(rows, L, nowMs, events) {
  const DAY = 86400000, lots = [];
  let earned = 0, redeemed = 0, firstSeen = false;
  const expire = (at) => { if (L.expiry_days > 0) for (let i = lots.length - 1; i >= 0; i--) if (lots[i].anchor + L.expiry_days * DAY <= at) { if (events && lots[i].qty > 0) events.push({ at: lots[i].anchor + L.expiry_days * DAY, type: 'expire', pts: lots[i].qty, order_id: null, note: 'Points expire ho gaye' }); lots.splice(i, 1); } };
  for (const r of rows) {
    const at = new Date(r.created_at).getTime();
    expire(at);
    // points spent on this order come from the oldest lots; the points this order earns are added afterwards
    let red = Math.floor(numOr(r.points_redeemed));
    redeemed += red;
    if (events && red > 0) events.push({ at, type: 'redeem', pts: red, order_id: r.id, note: 'Order par redeem kiye' });
    while (red > 0 && lots.length) { const take = Math.min(red, lots[0].qty); lots[0].qty -= take; red -= take; if (lots[0].qty <= 0) lots.shift(); }
    if (earnStoppedAt(L, at)) continue; // owner stopped giving new points from this moment
    if (!EARN_SOURCES.includes(String(r.source || '').toUpperCase())) continue; // points are earned only on kiosk / website / table-QR orders, not counter (POS) orders
    const paid = numOr(r.paid_amount) >= numOr(r.total) && numOr(r.total) > 0 && !numOr(r.is_complimentary);
    if (!paid) continue;
    const base = numOr(r.total) * L.earn_per_100 / 100;
    let pts = Math.floor(base), note = 'Order par points mile';
    if (pts > 0 && at >= L.bonus_since && inBonusWindow(L, numOr(r.hh), numOr(r.mm), numOr(r.dow))) { pts = Math.floor(base * L.bonus_multiplier); note = 'Bonus ghante ka multiplier laga'; }
    if (!firstSeen) { firstSeen = true; if (L.first_order_bonus > 0 && at >= L.first_bonus_since) { pts += L.first_order_bonus; note += ' + pehle order ka bonus'; } }
    if (pts > 0) { lots.push({ anchor: Math.max(at, L.expiry_since || 0), qty: pts }); earned += pts; if (events) events.push({ at, type: 'earn', pts, order_id: r.id, note }); }
  }
  expire(nowMs);
  const balance = lots.reduce((t, l) => t + l.qty, 0);
  // points that will expire within the next 30 days (and the first date it happens)
  let expiring = null;
  if (L.expiry_days > 0) {
    const soon = lots.map(l => ({ on: l.anchor + L.expiry_days * DAY, qty: l.qty })).filter(l => l.on <= nowMs + 30 * DAY);
    if (soon.length) expiring = { points: soon.reduce((t, l) => t + l.qty, 0), on: new Date(Math.min.apply(null, soon.map(l => l.on))).toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' }) };
  }
  return { earned, redeemed, balance, expiring };
}

function register(app, { dbAllAsync, getSettingsConfig, saveSettingsConfig, discountPasswordOk, isAppRequest }) {
  dbAllAsync(`CREATE TABLE IF NOT EXISTS coupons (
    id SERIAL PRIMARY KEY,
    code TEXT UNIQUE NOT NULL,
    description TEXT DEFAULT '',
    type TEXT DEFAULT 'percent',
    value NUMERIC DEFAULT 0,
    min_order NUMERIC DEFAULT 0,
    max_discount NUMERIC DEFAULT 0,
    valid_from DATE,
    valid_till DATE,
    usage_limit INTEGER DEFAULT 0,
    once_per_customer INTEGER DEFAULT 0,
    active INTEGER DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`, []).catch(e => console.error('coupons table error:', e.message));
  dbAllAsync(`CREATE TABLE IF NOT EXISTS feedback (
    id SERIAL PRIMARY KEY,
    order_id INTEGER UNIQUE,
    token_no INTEGER,
    customer_name TEXT DEFAULT '',
    customer_phone TEXT DEFAULT '',
    rating INTEGER NOT NULL,
    comment TEXT DEFAULT '',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
  )`, []).catch(e => console.error('feedback table error:', e.message));
  dbAllAsync(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS coupon_code TEXT`, []).catch(() => {});
  dbAllAsync(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS points_redeemed INTEGER DEFAULT 0`, []).catch(() => {});
  dbAllAsync(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS stamp_redeemed INTEGER DEFAULT 0`, []).catch(() => {});
  // Kiosk orders used to be saved without a source; they are recognisable by the fixed guest name the kiosk sends
  dbAllAsync(`UPDATE orders SET source = 'KIOSK' WHERE source IS NULL AND customer_name = 'Self Kiosk Guest'`, []).catch(() => {});

  // One short-lived redeem code per phone: the customer shows it on their own phone (needs their profile token), staff types it at the POS.
  dbAllAsync(`CREATE TABLE IF NOT EXISTS loyalty_codes (
    phone TEXT PRIMARY KEY, code_hash TEXT, expires_ms BIGINT, fails INTEGER DEFAULT 0, lock_until BIGINT DEFAULT 0, created_ms BIGINT
  )`, []).catch(e => console.error('loyalty_codes table error:', e.message));

  const num = (v, d = 0) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const cleanPhone = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  const cleanCode = (c) => String(c || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 30);

  async function loyaltyConfig() {
    const cfg = await getSettingsConfig();
    const l = Object.assign({}, DEFAULT_LOYALTY, cfg.loyalty || {});
    return {
      enabled: !!l.enabled, earn_per_100: num(l.earn_per_100, 5), point_value: num(l.point_value, 0.5), min_redeem: num(l.min_redeem, 50), max_redeem_pct: num(l.max_redeem_pct, 50),
      expiry_days: Math.max(0, Math.floor(num(l.expiry_days, 0))), expiry_since: num(l.expiry_since, 0),
      bonus_enabled: !!l.bonus_enabled, bonus_start: /^\d{1,2}:\d{2}$/.test(l.bonus_start) ? l.bonus_start : '15:00', bonus_end: /^\d{1,2}:\d{2}$/.test(l.bonus_end) ? l.bonus_end : '18:00',
      bonus_multiplier: Math.min(5, Math.max(1, num(l.bonus_multiplier, 2))), bonus_days: (Array.isArray(l.bonus_days) ? l.bonus_days : []).map(Number).filter(d => d >= 0 && d <= 6), bonus_since: num(l.bonus_since, 0),
      first_order_bonus: Math.max(0, Math.floor(num(l.first_order_bonus, 0))), first_bonus_since: num(l.first_bonus_since, 0),
      earn_stop_at: num(l.earn_stop_at, 0), earn_resume_at: num(l.earn_resume_at, 0), earn_stopped: earnStoppedAt({ earn_stop_at: num(l.earn_stop_at, 0), earn_resume_at: num(l.earn_resume_at, 0) }, Date.now())
    };
  }

  // What customers may be told about the offers (no internals)
  const publicOffers = (L) => ({ expiry_days: L.expiry_days, earn_stopped: !!L.earn_stopped, first_order_bonus: L.earn_stopped ? 0 : L.first_order_bonus,
    bonus: L.bonus_enabled && !L.earn_stopped ? { start: L.bonus_start, end: L.bonus_end, multiplier: L.bonus_multiplier, days: L.bonus_days } : null });

  // ---- Stamp card: every `orders_needed` paid orders placed inside the time window earn 1 free item; the customer picks it from the owner's free-item list (menu ids) ----
  async function stampConfig(card = 1) {
    const cfg = await getSettingsConfig(), raw = (card === 2 ? cfg.stamps2 : cfg.stamps) || null; // card 2 = premium stamp card (own min bill + own free items)
    const s = Object.assign({}, DEFAULT_STAMPS, raw || {});
    return { enabled: !!s.enabled, all_day: raw && raw.all_day === undefined ? false : !!s.all_day, orders_needed: Math.max(1, Math.floor(num(s.orders_needed, 5))),
      start: /^\d{1,2}:\d{2}$/.test(s.start) ? s.start : '18:00', end: /^\d{1,2}:\d{2}$/.test(s.end) ? s.end : '23:59',
      days: (Array.isArray(s.days) ? s.days : []).map(Number).filter(d => d >= 0 && d <= 6), min_order: Math.max(0, num(s.min_order, 0)), redeem_min: Math.max(0, num(s.redeem_min, 0)),
      free_items: (Array.isArray(s.free_items) ? s.free_items : []).map(x => Math.floor(Number(x))).filter(x => x > 0).slice(0, 80), since: num(s.since, 0),
      convert: Math.max(0, Math.min(10, Math.floor(num(s.convert_factor, 0)))), until: num(s.closed_at, 0) }; // card 2 closed with "convert": each premium stamp earned before `until` counts as `convert` classic stamps
  }

  // The items the customer may pick as the free item (still on the menu and in stock). line_name is what goes on the bill.
  // A free_items entry is a menu id (item without sizes: the first active size is used) or (variation index + 1) * 1e9 + menu id (one specific size/variation of that item).
  // The entry's id is that same number, so a customer / the POS picks it exactly like a plain menu id; menu_id is the real menu id for the bill line.
  async function stampFreeItems(S) {
    if (!S.free_items.length) return [];
    const ids = [...new Set(S.free_items.map(k => k % 1e9))];
    const rows = await dbAllAsync(`SELECT id, name, price, image, food_type, variations, is_exempt, is_visible, status FROM menu WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    return S.free_items.map(key => {
      const r = rows.find(x => Number(x.id) === key % 1e9);
      if (!r || Number(r.is_visible) === 0 || r.status === 'Out of Stock' || r.status === 'unavailable') return null;
      let vars = []; try { vars = JSON.parse(r.variations || '[]') || []; } catch (e) { vars = []; }
      if (!Array.isArray(vars)) vars = [];
      const vi = Math.floor(key / 1e9) - 1;
      const v = vi >= 0 ? vars[vi] : vars.find(x => x && x.active !== false);
      if (vi >= 0 && (!v || v.active === false)) return null;
      return { id: key, menu_id: Number(r.id), name: vi >= 0 ? `${r.name} (${v.name})` : r.name, line_name: v ? `${r.name} (${v.name})` : r.name, price: v ? num(v.price) : num(r.price), image: (v && v.image) || r.image || '', food_type: r.food_type || '', is_exempt: Number(r.is_exempt) ? 1 : 0 };
    }).filter(Boolean);
  }

  // What any visitor may be told about the stamp card (no phone needed)
  async function stampPublicOne(S) { if (!S.enabled) return { enabled: false }; return { enabled: true, orders_needed: S.orders_needed, min_order: S.min_order, redeem_min: S.redeem_min, all_day: S.all_day, start: S.start, end: S.end, free_items: (await stampFreeItems(S)).map(i => ({ id: i.id, name: i.name, price: i.price, image: i.image })) }; }
  async function stampPublic() { const a = await stampPublicOne(await stampConfig(1)), b = await stampPublicOne(await stampConfig(2)); if (!b.enabled) return a; return a.enabled ? Object.assign(a, { max_order: b.min_order, premium: b }) : Object.assign(b, { card: 2 }); }

  // Stamps the owner added by hand for a phone (Loyalty tab: for gifts and for testing). cfg.stamp_bonus = { '<phone>': { '1': n, '2': n } }
  async function stampBonus(phone, card) { const b = ((await getSettingsConfig()).stamp_bonus || {})[phone]; return Math.max(0, Math.floor(numOr(b && b[card]))); }

  // Does this order earn a stamp on card S (paid in full, not complimentary, big enough, inside the card's days / time window, after the card was switched on)?
  const stampOk = (r, S) => new Date(r.created_at).getTime() >= S.since && (!S.until || new Date(r.created_at).getTime() < S.until) && !!r.source && !numOr(r.is_complimentary) && numOr(r.paid_amount) >= numOr(r.total) && numOr(r.total) > 0 && Math.max(numOr(r.total), numOr(r.subtotal)) >= S.min_order // the limit may be reached with GST (total) or by the items alone (subtotal)
    && (S.all_day ? (!S.days.length || S.days.includes(numOr(r.dow))) : inBonusWindow({ bonus_enabled: true, bonus_start: S.start, bonus_end: S.end, bonus_days: S.days }, numOr(r.hh), numOr(r.mm), numOr(r.dow)));

  // Stamps come from the orders themselves (any source, phone needed): fully paid, not complimentary (an order that took a free item still earns its own stamp).
  // assumePaidId: an order being paid right now (POS bill printed at settlement, before the payment is saved): counts as fully paid
  async function stampStatus(phone, S, excludeId = 0, card = 1, assumePaidId = 0) {
    phone = cleanPhone(phone);
    const base = { card, enabled: S.enabled, orders_needed: S.orders_needed, start: S.start, end: S.end, all_day: S.all_day, days: S.days, min_order: S.min_order, redeem_min: S.redeem_min, free_items: [], stamps: 0, progress: 0, earned: 0, used: 0, available: 0 };
    if (S.enabled) base.free_items = await stampFreeItems(S);
    if (!S.enabled || phone.length !== 10) return base;
    const rows = await dbAllAsync(`SELECT ${ledgerCols}, COALESCE(stamp_redeemed, 0) AS stamp_redeemed FROM orders WHERE RIGHT(customer_phone, 10) = ? AND id <> ? AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS}`, [phone, excludeId]);
    const P = card === 1 ? await stampConfig(2) : null; // an order big enough for the premium card counts only there, not on the normal card
    const conv = !!(P && !P.enabled && P.convert > 0 && P.until > 0); // premium closed: its stamps are folded into this card below
    let stamps = 0, used = 0;
    for (let r of rows) {
      if (assumePaidId && Number(r.id) === assumePaidId) r = Object.assign({}, r, { paid_amount: r.total });
      if (Math.floor(numOr(r.stamp_redeemed)) === card && new Date(r.created_at).getTime() >= S.since) used += 1; // redeems from before the card was (re)started belong to the old cycle // orders.stamp_redeemed holds the card number (1 regular, 2 premium) of the free item the order took
      if (P && (P.enabled || conv) && stampOk(r, P)) continue;
      if (stampOk(r, S)) stamps++;
    }
    stamps += await stampBonus(phone, card);
    if (conv) { // premium stamps still held (not yet spent on a free item) become `convert` classic stamps each
      const pb = await stampStatus(phone, Object.assign({}, P, { enabled: true }), excludeId, 2, assumePaidId);
      stamps += Math.max(0, pb.stamps - pb.used * P.orders_needed) * P.convert;
    }
    const earned = Math.floor(stamps / S.orders_needed);
    const available = Math.max(0, earned - used), rest = stamps % S.orders_needed;
    // a finished card whose free item is not taken yet shows full (5 / 5) instead of wrapping to 0 / 5
    return Object.assign(base, { stamps, progress: rest === 0 && available > 0 ? S.orders_needed : rest, earned, used, available });
  }

  // What the ordering screens read: card 1's numbers, but available / free_items / redeem_min cover whichever cards have a free item waiting; card 2's own progress is in `premium`.
  async function stampStatusAll(phone, excludeId = 0, assumePaidId = 0) {
    const S1 = await stampConfig(1), S2 = await stampConfig(2);
    const a = await stampStatus(phone, S1, excludeId, 1, assumePaidId);
    if (!S2.enabled) return a;
    const b = await stampStatus(phone, S2, excludeId, 2, assumePaidId);
    if (!S1.enabled) return b;
    const out = Object.assign({}, a, { normal: Object.assign({}, a, { max_order: S2.min_order }), premium: b }); // normal / premium = each card on its own (progress screens); top level = pickers
    const live = [a, b].filter(x => x.available > 0);
    if (live.length) {
      const seen = new Set();
      out.available = live.reduce((t, x) => t + x.available, 0);
      out.redeem_min = Math.min(...live.map(x => x.redeem_min));
      out.free_items = [].concat(...live.map(x => x.free_items)).filter(i => !seen.has(i.id) && seen.add(i.id));
    }
    return out;
  }

  const ledgerCols = `id, total, subtotal, paid_amount, is_complimentary, points_redeemed, source, created_at,
    EXTRACT(HOUR FROM created_at)::int AS hh, EXTRACT(MINUTE FROM created_at)::int AS mm, EXTRACT(DOW FROM created_at)::int AS dow`;

  async function loyaltyBalance(phone, L, excludeId = 0) {
    phone = cleanPhone(phone);
    if (!phone) return { phone: '', earned: 0, redeemed: 0, balance: 0, expiring: null };
    const rows = await dbAllAsync(`SELECT ${ledgerCols} FROM orders WHERE RIGHT(customer_phone, 10) = ? AND id <> ? AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS} ORDER BY created_at, id`, [phone, excludeId]);
    return Object.assign({ phone }, simulateLoyalty(rows, L, Date.now()));
  }

  // Date-wise statement: every earn / redeem / expiry of one phone with the running balance (newest first). Built by replaying the orders.
  async function loyaltyStatement(phone, L) {
    phone = cleanPhone(phone);
    const rows = await dbAllAsync(`SELECT ${ledgerCols}, customer_name, token_no FROM orders WHERE RIGHT(customer_phone, 10) = ? AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS} ORDER BY created_at, id`, [phone]);
    const events = [];
    const sim = simulateLoyalty(rows, L, Date.now(), events);
    const byId = new Map(rows.map(r => [r.id, r]));
    events.sort((a, b) => a.at - b.at);
    let bal = 0, expired = 0;
    const list = events.map(e => {
      bal = Math.max(0, bal + (e.type === 'earn' ? e.pts : -e.pts));
      if (e.type === 'expire') expired += e.pts;
      const o = e.order_id != null ? byId.get(e.order_id) : null;
      return { date: new Date(e.at).toISOString(), type: e.type, points: e.pts, balance: bal, order_id: e.order_id, token_no: o ? o.token_no : null, amount: o ? num(o.total) : null, note: e.note };
    }).reverse();
    const name = rows.map(r => r.customer_name).filter(n => n && n !== 'Self Kiosk Guest').pop() || '';
    return { phone, name, balance: sim.balance, earned: sim.earned, redeemed: sim.redeemed, expired, expiring: sim.expiring, events: list };
  }

  // ---- redeem codes ----
  const CODE_TTL_MS = 15 * 60 * 1000, MAX_FAILS = 5, LOCK_MS = 15 * 60 * 1000;
  const codeHash = (phone, code) => crypto.createHash('sha256').update(phone + ':' + String(code).trim()).digest('hex');
  const safeEq = (a, b) => { const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || '')); return x.length === y.length && crypto.timingSafeEqual(x, y); };

  async function profileOk(phone, token) {
    phone = cleanPhone(phone);
    if (phone.length !== 10 || !token) return false;
    const r = await dbAllAsync('SELECT token FROM customer_profiles WHERE phone = ?', [phone]);
    return !!(r[0] && safeEq(r[0].token, token));
  }

  // consume=false only checks (POS "Apply" preview); consume=true spends the code when the bill is saved
  // Kiosk: the customer asks for a WhatsApp OTP (/api/otp/send) and types it as the redeem code. A right OTP is turned into a normal redeem code
  // (same hash, 15 min life) so the preview (Apply) and the final order save both accept it, then the OTP itself is spent. Wrong tries count against the OTP.
  async function adoptOtpAsRedeemCode(phone, code) {
    const o = (await dbAllAsync('SELECT * FROM otp_codes WHERE phone = ?', [phone]))[0], now = Date.now();
    if (!o || num(o.expires_ms) < now || num(o.attempts) >= OTP_MAX_ATTEMPTS) return false;
    if (!safeEq(o.code_hash, codeHash(phone, code))) { await dbAllAsync('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ? RETURNING phone', [phone]); return false; }
    await dbAllAsync('UPDATE otp_codes SET expires_ms = 0 WHERE phone = ? RETURNING phone', [phone]);
    await dbAllAsync(`INSERT INTO loyalty_codes (phone, code_hash, expires_ms, fails, lock_until, created_ms) VALUES (?, ?, ?, 0, 0, ?)
      ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_ms = EXCLUDED.expires_ms, fails = 0, created_ms = EXCLUDED.created_ms RETURNING phone`, [phone, o.code_hash, now + CODE_TTL_MS, now]);
    return true;
  }
  async function checkRedeemCode(phone, code, consume) {
    phone = cleanPhone(phone);
    let row = (await dbAllAsync('SELECT * FROM loyalty_codes WHERE phone = ?', [phone]))[0];
    const now = Date.now();
    if (row && num(row.lock_until) > now) return { error: 'Bahut galat codes daale gaye. 15 minute baad try karein ya staff password use karein' };
    if (code && (!row || num(row.expires_ms) < now || !safeEq(row.code_hash, codeHash(phone, code))) && await adoptOtpAsRedeemCode(phone, code)) row = (await dbAllAsync('SELECT * FROM loyalty_codes WHERE phone = ?', [phone]))[0];
    if (!code || !row || num(row.expires_ms) < now) return { error: 'Customer ka redeem code chahiye. Customer apne phone par "My Points" se naya code dekh sakta hai' };
    if (!safeEq(row.code_hash, codeHash(phone, code))) {
      const fails = num(row.fails) + 1;
      await dbAllAsync('UPDATE loyalty_codes SET fails = ?, lock_until = ? WHERE phone = ? RETURNING phone', [fails >= MAX_FAILS ? 0 : fails, fails >= MAX_FAILS ? now + LOCK_MS : 0, phone]);
      return { error: 'Redeem code galat hai' };
    }
    if (consume) await dbAllAsync('DELETE FROM loyalty_codes WHERE phone = ? RETURNING phone', [phone]);
    return { ok: true };
  }

  // Returns { error } or { discount, couponDiscount, pointsDiscount, couponCode, pointsRedeemed, reason }
  // Points need the customer's redeem code (or the staff discount password as an override); `consume` spends the code (order save).
  async function computeDiscount({ subtotal, phone, coupon_code, points_redeem, exclude_order_id, points_code, staff_override, consume, stamp_redeem, items }) {
    const ex = Math.floor(num(exclude_order_id)); // an order being edited must not count its own earlier coupon / points
    subtotal = Math.max(0, num(subtotal));
    let couponDiscount = 0, couponCode = '', pointsDiscount = 0, pointsRedeemed = 0, stampItem = null, stampRedeemed = 0;
    const code = cleanCode(coupon_code);
    if (code) {
      const rows = await dbAllAsync('SELECT * FROM coupons WHERE code = ?', [code]);
      const c = rows[0];
      if (!c || !Number(c.active)) return { error: 'Coupon valid nahi hai' };
      const today = new Date().toISOString().slice(0, 10);
      if (c.valid_from && String(c.valid_from.toISOString ? c.valid_from.toISOString() : c.valid_from).slice(0, 10) > today) return { error: 'Coupon abhi shuru nahi hua' };
      if (c.valid_till && String(c.valid_till.toISOString ? c.valid_till.toISOString() : c.valid_till).slice(0, 10) < today) return { error: 'Coupon expire ho chuka hai' };
      if (num(c.min_order) > 0 && subtotal < num(c.min_order)) return { error: `Is coupon ke liye minimum order ₹${num(c.min_order)} chahiye` };
      if (num(c.usage_limit) > 0) {
        const u = await dbAllAsync(`SELECT COUNT(*) AS n FROM orders WHERE coupon_code = ? AND id <> ? AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS}`, [code, ex]);
        if (num(u[0] && u[0].n) >= num(c.usage_limit)) return { error: 'Coupon ki limit khatam ho gayi' };
      }
      if (Number(c.once_per_customer)) {
        const ph = cleanPhone(phone);
        if (!ph) return { error: 'Is coupon ke liye customer ka phone number zaroori hai' };
        const u = await dbAllAsync(`SELECT COUNT(*) AS n FROM orders WHERE coupon_code = ? AND RIGHT(customer_phone, 10) = ? AND id <> ? AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS}`, [code, ph, ex]);
        if (num(u[0] && u[0].n) > 0) return { error: 'Ye coupon is customer ne pehle hi use kar liya hai' };
      }
      couponDiscount = c.type === 'flat' ? num(c.value) : subtotal * num(c.value) / 100;
      if (c.type !== 'flat' && num(c.max_discount) > 0) couponDiscount = Math.min(couponDiscount, num(c.max_discount));
      couponDiscount = Math.min(Math.round(couponDiscount * 100) / 100, subtotal);
      couponCode = code;
    }
    const pts = Math.floor(num(points_redeem));
    let needCode = false, stampNeedCode = false;
    if (pts > 0) {
      const L = await loyaltyConfig();
      if (!L.enabled) return { error: 'Loyalty points abhi band hain' };
      if (!cleanPhone(phone)) return { error: 'Points redeem karne ke liye customer ka phone zaroori hai' };
      if (pts < L.min_redeem) return { error: `Kam se kam ${L.min_redeem} points redeem karne honge` };
      // Points this very order already holds (it is being edited) need no new code; only extra points do
      const held = ex ? num(((await dbAllAsync('SELECT points_redeemed FROM orders WHERE id = ? AND RIGHT(customer_phone, 10) = ?', [ex, cleanPhone(phone)]))[0] || {}).points_redeemed) : 0;
      needCode = pts > held && !staff_override;
      if (needCode) { const c = await checkRedeemCode(phone, points_code, false); if (c.error) return c; }
      const bal = await loyaltyBalance(phone, L, ex);
      if (pts > bal.balance) return { error: `Customer ke paas sirf ${bal.balance} points hain` };
      const room = Math.max(0, (subtotal - couponDiscount) * L.max_redeem_pct / 100);
      pointsDiscount = Math.round(pts * L.point_value * 100) / 100;
      if (pointsDiscount > room + 0.001) return { error: `Ek bill par max ${L.max_redeem_pct}% tak hi points redeem ho sakte hain (₹${Math.floor(room)})` };
      pointsRedeemed = pts;
    }
    if (stamp_redeem) {
      const S1 = await stampConfig(1), S2 = await stampConfig(2);
      if (!S1.enabled && !S2.enabled) return { error: 'Stamp offer abhi band hai' };
      if (cleanPhone(phone).length !== 10) return { error: 'Free item ke liye customer ka phone zaroori hai' };
      stampNeedCode = !staff_override && !needCode;
      if (stampNeedCode) { const c = await checkRedeemCode(phone, points_code, false); if (c.error) return c; }
      // stamp_redeem = menu id of the free item the customer picked from the list. The bill (without the free item) must reach the owner's minimum.
      if (typeof stamp_redeem === 'boolean') return { error: 'Page refresh karke dobara try karein' };
      const want = Math.floor(num(stamp_redeem));
      const food = (Array.isArray(items) ? items : []).filter(i => i && i.name !== 'Delivery Charge' && !i.stamp_free).reduce((t, i) => t + num(i.price) * Math.max(1, num(i.qty, 1)), 0);
      let firstErr = '';
      for (const [S, card] of [[S1, 1], [S2, 2]]) {
        if (!S.enabled) continue;
        const it = (await stampFreeItems(S)).find(x => x.id === want);
        if (!it) continue;
        const st = await stampStatus(phone, S, ex, card);
        if (st.available < 1) { firstErr = firstErr || `Free item abhi nahi bana: ${st.progress}/${S.orders_needed} orders hue hain`; continue; }
        if (!(food > 0)) return { error: 'Free item ke saath kam se kam ek aur item order karein' };
        if (S.redeem_min > 0 && Math.round(food * 1.05) < S.redeem_min) { firstErr = firstErr || `Free item ke liye bill (free item ke alawa) kam se kam ₹${S.redeem_min} ka hona chahiye. Abhi ₹${Math.round(food)} hai`; continue; }
        stampItem = it; stampRedeemed = card; // stored in orders.stamp_redeemed: which card's free item this order took
        break;
      }
      if (!stampItem) return { error: firstErr || 'Ye item free item list me nahi hai ya abhi available nahi hai' };
    }
    if ((needCode || stampNeedCode) && consume) { const c = await checkRedeemCode(phone, points_code, true); if (c.error) return c; }
    const parts = [];
    if (couponCode) parts.push('Coupon ' + couponCode);
    if (pointsRedeemed) parts.push(pointsRedeemed + ' pts');
    if (stampRedeemed) parts.push('Free item: ' + stampItem.name);
    return { discount: Math.min(subtotal, couponDiscount + pointsDiscount), couponDiscount, pointsDiscount, stampRedeemed, stampItem, couponCode, pointsRedeemed, reason: parts.join(' + ') };
  }

  // ---- public / POS routes ----
  app.post('/api/coupons/validate', async (req, res) => {
    try {
      const body = req.body || {};
      const r = await computeDiscount({ ...body, staff_override: discountPasswordOk(body.auth_password), consume: false });
      if (r.error) return res.status(400).json({ error: r.error });
      res.json(r);
    } catch (e) { console.error('coupon validate:', e.message); res.status(500).json({ error: 'Coupon check nahi ho paaya' }); }
  });

  // Public: what the restaurant offers (shown as a banner on the ordering pages)
  app.get('/api/loyalty-info', async (req, res) => {
    try { const L = await loyaltyConfig(); res.json(Object.assign({ enabled: L.enabled, earn_per_100: L.earn_per_100, point_value: L.point_value, stamp_enabled: (await stampConfig(1)).enabled || (await stampConfig(2)).enabled, stamp: await stampPublic() }, publicOffers(L))); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.post('/api/loyalty/my', async (req, res) => {
    try {
      const { phone, token } = req.body || {};
      if (!(await profileOk(phone, token))) return res.status(401).json({ error: 'Profile verify nahi hui' });
      const L = await loyaltyConfig();
      const b = await loyaltyBalance(phone, L);
      res.json(Object.assign({ enabled: L.enabled, balance: b.balance, earned: b.earned, redeemed: b.redeemed, expiring: b.expiring, point_value: L.point_value, min_redeem: L.min_redeem, max_redeem_pct: L.max_redeem_pct, earn_per_100: L.earn_per_100 }, publicOffers(L), { stamp: await stampStatusAll(phone) }));
    } catch (e) { res.status(500).json({ error: 'Load nahi hua' }); }
  });

  // ---- WhatsApp OTP: proves the customer owns the phone, then hands back the profile token (creates the profile if needed) ----
  dbAllAsync(`CREATE TABLE IF NOT EXISTS otp_codes (phone TEXT PRIMARY KEY, code_hash TEXT, expires_ms BIGINT, attempts INTEGER DEFAULT 0, last_sent_ms BIGINT DEFAULT 0, sent_log TEXT DEFAULT '')`, [])
    .catch(e => console.error('otp_codes table error:', e.message));
  const OTP_TTL_MS = 5 * 60 * 1000, OTP_RESEND_MS = 60 * 1000, OTP_MAX_ATTEMPTS = 5, OTP_PER_HOUR = 5, OTP_DAILY_CAP = Number(process.env.OTP_DAILY_CAP) || 300;
  const otpDay = { day: '', n: 0 };

  async function sendWhatsAppOtp(phone, code) {
    const token = process.env.WHATSAPP_TOKEN, phoneId = process.env.WHATSAPP_PHONE_ID, tpl = process.env.WHATSAPP_OTP_TEMPLATE;
    if (!token || !phoneId || !tpl) throw new Error('WhatsApp OTP configure nahi hai');
    const r = await fetch(`https://graph.facebook.com/v25.0/${phoneId}/messages`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + phone, type: 'template', template: { name: tpl, language: { code: process.env.WHATSAPP_OTP_LANG || 'en' },
        components: [{ type: 'body', parameters: [{ type: 'text', text: code }] }, { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] }] } })
    });
    if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('WhatsApp API ' + r.status + ' ' + t.slice(0, 300)); }
  }

  app.post('/api/otp/send', async (req, res) => {
    try {
      const ph = cleanPhone(req.body && req.body.phone);
      if (ph.length !== 10) return res.status(400).json({ error: 'Phone number sahi nahi hai' });
      const now = Date.now(), today = new Date(now).toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
      if (otpDay.day !== today) { otpDay.day = today; otpDay.n = 0; }
      if (otpDay.n >= OTP_DAILY_CAP) return res.status(429).json({ error: 'Aaj ke OTP ki limit poori ho gayi. Kal try karein' });
      const row = (await dbAllAsync('SELECT * FROM otp_codes WHERE phone = ?', [ph]))[0];
      if (row && now - num(row.last_sent_ms) < OTP_RESEND_MS) return res.status(429).json({ error: 'Thodi der baad dobara try karein', wait: Math.ceil((OTP_RESEND_MS - (now - num(row.last_sent_ms))) / 1000) });
      const log = String((row && row.sent_log) || '').split(',').map(Number).filter(t => t && now - t < 3600 * 1000);
      if (log.length >= OTP_PER_HOUR) return res.status(429).json({ error: 'Bahut baar OTP manga. Ek ghante baad try karein' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      log.push(now);
      await dbAllAsync(`INSERT INTO otp_codes (phone, code_hash, expires_ms, attempts, last_sent_ms, sent_log) VALUES (?, ?, ?, 0, ?, ?)
        ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_ms = EXCLUDED.expires_ms, attempts = 0, last_sent_ms = EXCLUDED.last_sent_ms, sent_log = EXCLUDED.sent_log RETURNING phone`,
        [ph, codeHash(ph, code), now + OTP_TTL_MS, now, log.join(',')]);
      try { await sendWhatsAppOtp(ph, code); } catch (e) {
        console.error('otp send:', e.message);
        await dbAllAsync('UPDATE otp_codes SET last_sent_ms = 0, expires_ms = 0 WHERE phone = ? RETURNING phone', [ph]);
        return res.status(502).json({ error: 'OTP nahi bhej paaye. Thodi der baad try karein' });
      }
      otpDay.n += 1;
      res.json({ success: true, expires_in: Math.floor(OTP_TTL_MS / 1000), resend_in: Math.floor(OTP_RESEND_MS / 1000) });
    } catch (e) { console.error('otp send:', e.message); res.status(500).json({ error: 'OTP nahi bhej paaye' }); }
  });

  app.post('/api/otp/verify', async (req, res) => {
    try {
      const ph = cleanPhone(req.body && req.body.phone), code = String((req.body && req.body.code) || '').replace(/\D/g, '');
      if (ph.length !== 10 || code.length !== 6) return res.status(400).json({ error: 'OTP 6 digit ka hota hai' });
      const row = (await dbAllAsync('SELECT * FROM otp_codes WHERE phone = ?', [ph]))[0], now = Date.now();
      if (!row || num(row.expires_ms) < now || num(row.attempts) >= OTP_MAX_ATTEMPTS) return res.status(400).json({ error: 'OTP expire ho gaya. Naya OTP mangwayein' });
      if (!safeEq(row.code_hash, codeHash(ph, code))) {
        await dbAllAsync('UPDATE otp_codes SET attempts = attempts + 1 WHERE phone = ? RETURNING phone', [ph]);
        return res.status(401).json({ error: 'OTP galat hai' });
      }
      await dbAllAsync('UPDATE otp_codes SET expires_ms = 0 WHERE phone = ? RETURNING phone', [ph]);
      await dbAllAsync('INSERT INTO customer_profiles (phone, name, token) VALUES (?, ?, ?) ON CONFLICT (phone) DO NOTHING', [ph, '', crypto.randomBytes(16).toString('hex')]);
      const r = (await dbAllAsync('SELECT token, name FROM customer_profiles WHERE phone = ?', [ph]))[0];
      res.json({ success: true, phone: ph, token: r.token, name: r.name || '' });
    } catch (e) { console.error('otp verify:', e.message); res.status(500).json({ error: 'Verify nahi hua' }); }
  });

  const codeAsks = new Map();
  app.post('/api/loyalty/code', async (req, res) => {
    try {
      const { phone, token } = req.body || {};
      if (!(await profileOk(phone, token))) return res.status(401).json({ error: 'Profile verify nahi hui' });
      const ph = cleanPhone(phone), now = Date.now();
      const asks = (codeAsks.get(ph) || []).filter(t => now - t < 10 * 60 * 1000);
      if (asks.length >= 6) return res.status(429).json({ error: 'Bahut baar code manga. Thodi der baad try karein.' });
      asks.push(now); codeAsks.set(ph, asks);
      const L = await loyaltyConfig();
      if (!L.enabled && !(await stampConfig(1)).enabled && !(await stampConfig(2)).enabled) return res.status(400).json({ error: 'Loyalty points abhi band hain' });
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      await dbAllAsync(`INSERT INTO loyalty_codes (phone, code_hash, expires_ms, fails, lock_until, created_ms) VALUES (?, ?, ?, 0, 0, ?)
        ON CONFLICT (phone) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_ms = EXCLUDED.expires_ms, fails = 0, created_ms = EXCLUDED.created_ms RETURNING phone`,
        [ph, codeHash(ph, code), now + CODE_TTL_MS, now]);
      res.json({ code, expires_in: Math.floor(CODE_TTL_MS / 1000) });
    } catch (e) { console.error('loyalty code:', e.message); res.status(500).json({ error: 'Code nahi ban paaya' }); }
  });

  app.get('/api/loyalty/:phone', async (req, res) => {
    try {
      const L = await loyaltyConfig();
      const b = await loyaltyBalance(req.params.phone, L);
      res.json(Object.assign({ enabled: L.enabled, point_value: L.point_value, min_redeem: L.min_redeem, max_redeem_pct: L.max_redeem_pct, earn_per_100: L.earn_per_100 }, publicOffers(L), b));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // customer's own statement (profile token proves the phone is theirs)
  app.post('/api/loyalty/statement', async (req, res) => {
    try {
      const { phone, token } = req.body || {};
      if (!(await profileOk(phone, token))) return res.status(401).json({ error: 'Profile verify nahi hui' });
      const L = await loyaltyConfig();
      if (!L.enabled) return res.json({ enabled: false, events: [] });
      const s = await loyaltyStatement(phone, L);
      res.json(Object.assign({ enabled: true, point_value: L.point_value }, s));
    } catch (e) { res.status(500).json({ error: 'Load nahi hua' }); }
  });

  // ---- owner routes (guarded by /coupon-admin and /loyalty-admin in OWNER_RULES) ----
  app.get('/api/loyalty-admin/statement/:phone', async (req, res) => {
    try {
      const phone = cleanPhone(req.params.phone);
      if (phone.length !== 10) return res.status(400).json({ error: '10 digit ka phone number daalein' });
      const L = await loyaltyConfig();
      res.json(Object.assign({ enabled: L.enabled, point_value: L.point_value }, await loyaltyStatement(phone, L)));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/coupon-admin', async (req, res) => {
    try {
      const rows = await dbAllAsync(`SELECT c.*, (SELECT COUNT(*) FROM orders o WHERE o.coupon_code = c.code AND UPPER(COALESCE(o.status, '')) NOT IN ${DEAD_STATUS}) AS used
        FROM coupons c ORDER BY c.active DESC, c.id DESC`, []);
      res.json(rows);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  const couponFields = (b) => {
    const type = b.type === 'flat' ? 'flat' : 'percent';
    const value = Math.max(0, num(b.value));
    if (!(value > 0)) return { error: 'Discount value daalein' };
    if (type === 'percent' && value > 100) return { error: 'Percent 100 se zyada nahi ho sakta' };
    return { vals: [String(b.description || '').slice(0, 120), type, value, Math.max(0, num(b.min_order)), Math.max(0, num(b.max_discount)),
      b.valid_from || null, b.valid_till || null, Math.max(0, Math.floor(num(b.usage_limit))), b.once_per_customer ? 1 : 0, b.active === false || b.active === 0 ? 0 : 1] };
  };

  app.post('/api/coupon-admin', async (req, res) => {
    const code = cleanCode(req.body.code);
    if (code.length < 3) return res.status(400).json({ error: 'Coupon code kam se kam 3 akshar ka ho (A-Z, 0-9)' });
    const f = couponFields(req.body);
    if (f.error) return res.status(400).json({ error: f.error });
    try {
      await dbAllAsync(`INSERT INTO coupons (code, description, type, value, min_order, max_discount, valid_from, valid_till, usage_limit, once_per_customer, active)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`, [code].concat(f.vals));
      res.json({ success: true });
    } catch (e) { res.status(/duplicate|unique/i.test(e.message) ? 409 : 500).json({ error: /duplicate|unique/i.test(e.message) ? 'Ye coupon code pehle se hai' : e.message }); }
  });

  app.put('/api/coupon-admin/:id', async (req, res) => {
    const f = couponFields(req.body);
    if (f.error) return res.status(400).json({ error: f.error });
    try {
      await dbAllAsync(`UPDATE coupons SET description = ?, type = ?, value = ?, min_order = ?, max_discount = ?, valid_from = ?, valid_till = ?, usage_limit = ?, once_per_customer = ?, active = ? WHERE id = ? RETURNING id`,
        f.vals.concat([req.params.id]));
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.delete('/api/coupon-admin/:id', async (req, res) => {
    try { await dbAllAsync('DELETE FROM coupons WHERE id = ? RETURNING id', [req.params.id]); res.json({ success: true }); }
    catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Where the customer stands AFTER this order (the order counts as paid: COD / pay-at-counter orders are paid a little later, the stamp is already theirs),
  // and which card this order earns its stamp on (0 = none: counter order, below the minimum, outside the card's days / time, complimentary...).
  async function stampAfterOrder(orderId, phone) {
    const o = (await dbAllAsync(`SELECT ${ledgerCols}, customer_phone FROM orders WHERE id = ?`, [orderId]))[0];
    if (!o || !o.source || cleanPhone(o.customer_phone).length !== 10 || (phone && cleanPhone(o.customer_phone) !== cleanPhone(phone))) return null;
    const S1 = await stampConfig(1), S2 = await stampConfig(2), paid = Object.assign({}, o, { paid_amount: o.total });
    const earnedCard = S2.enabled && stampOk(paid, S2) ? 2 : (S1.enabled && stampOk(paid, S1) ? 1 : 0);
    const st = await stampStatusAll(cleanPhone(o.customer_phone), 0, orderId);
    return { enabled: !!st.enabled || !!(st.premium && st.premium.enabled), earned_card: earnedCard, order_total: Math.max(numOr(o.total), numOr(o.subtotal)), stamp: st };
  }

  // Stamp card for the bill of one order (POS print): the phone, source and value come from the order itself, so the POS needs to know nothing.
  // Counter (POS) orders earn no stamps, so they get no stamp line. paying=1: the order is being paid right now, count it as paid.
  app.get('/api/orders/:id/stamp-bill', async (req, res) => {
    const id = Number(req.params.id) || 0;
    try {
      const o = (await dbAllAsync('SELECT source, customer_phone, total, subtotal FROM orders WHERE id = ?', [id]))[0];
      const ph = o ? cleanPhone(o.customer_phone) : '';
      if (!o || !o.source || ph.length !== 10) { console.log(`[STAMP-BILL] order #${id}: no stamp line (${!o ? 'order not found' : !o.source ? 'counter order' : 'no phone'})`); return res.json({ enabled: false }); }
      const st = await stampStatusAll(ph, 0, req.query.paying ? id : 0);
      const after = await stampAfterOrder(id, ph); // earned_card: which card this order's stamp goes to (kiosk done screen)
      res.json(Object.assign({}, st, { order_total: Math.max(numOr(o.total), numOr(o.subtotal)), earned_card: after ? after.earned_card : 0 }));
    } catch (e) { console.error('[STAMP-BILL]', e.message); res.json({ enabled: false }); }
  });
  // Website / table QR "you earned a stamp" popup right after ordering: needs the customer's profile token, and the order must be theirs and recent
  app.post('/api/stamps/after-order', async (req, res) => {
    try {
      const { phone, token } = req.body || {}, id = Number(req.body && req.body.order_id) || 0;
      if (!id || !(await profileOk(phone, token))) return res.status(401).json({ error: 'Profile verify nahi hui' });
      const rec = (await dbAllAsync("SELECT 1 AS ok FROM orders WHERE id = ? AND created_at > NOW() - INTERVAL '12 hours'", [id]))[0];
      if (!rec) return res.json({ enabled: false });
      res.json((await stampAfterOrder(id, phone)) || { enabled: false });
    } catch (e) { console.error('[STAMP-AFTER]', e.message); res.json({ enabled: false }); }
  });
  // ---- Website offers: "Buy N, get M of the same item FREE", only for website orders (Delivery / Takeaway) and website Dine-In ----
  // Rules live in settings (cfg.web_offers). The free line is added by the server in createOrderHandler, a client can never send one.
  const normOffer = (o) => {
    const id = Math.floor(num(o && o.item_id)); if (!(id > 0)) return null;
    return { item_id: id, buy: Math.min(10, Math.max(1, Math.floor(num(o.buy, 1)))), free: Math.min(10, Math.max(1, Math.floor(num(o.free, 1)))),
      max_free: Math.min(50, Math.max(0, Math.floor(num(o.max_free, 2)))), active: !(o.active === false || o.active === 0 || o.active === '0'),
      once_per_day: o.once_per_day === true || o.once_per_day === 1 || o.once_per_day === '1',
      once_ever: o.once_ever === true || o.once_ever === 1 || o.once_ever === '1',
      app_only: o.app_only === true || o.app_only === 1 || o.app_only === '1' }; // app_only: only orders placed from our Android / iOS app (judged by the app's user agent) // once_ever: a customer (phone) gets the free item(s) only once in their life // once_per_day: a customer (phone) gets the free item(s) only once a day, over all orders
  };
  // isApp: true / false = the request comes from our app / from a browser (app_only offers are hidden from browsers); undefined (admin) = no filtering
  async function webOffersTitle() { return String((await getSettingsConfig()).web_offers_title || '').trim().slice(0, 40) || '🎁 Website Offers'; }
  async function webOfferRules(onlyActive, isApp) {
    const raw = (await getSettingsConfig()).web_offers;
    let list = (Array.isArray(raw) ? raw : []).map(normOffer).filter(Boolean).slice(0, 20);
    if (isApp === false) list = list.filter(r => !r.app_only);
    return onlyActive ? list.filter(r => r.active) : list;
  }
  // how many free units a rule gives for `paidQty` paid ones (shared by the order validation and the auto-fill below)
  const webOfferCount = (r, paidQty, usedToday) => {
    let n = Math.floor(num(paidQty) / r.buy) * r.free; if (r.max_free > 0) n = Math.min(n, r.max_free);
    if (r.once_per_day || r.once_ever) n = Math.min(n, Math.max(0, r.free - num(usedToday))); // once a day / once ever: what this phone already got (today / ever, any order) is used up
    return Math.max(0, n);
  };
  // free units of each once-a-day offer this phone already got today: { item_id: n } (orders that are not cancelled / unpaid-online)
  async function webOfferUsedToday(phone, rules) {
    const out = {}, ph = cleanPhone(phone);
    const once = (rules || []).filter(r => r.once_per_day || r.once_ever);
    if (!once.length || ph.length !== 10) return out;
    const names = await dbAllAsync(`SELECT id, name FROM menu WHERE id IN (${once.map(() => '?').join(',')})`, once.map(r => r.item_id));
    for (const r of once) {
      const m = names.find(x => Number(x.id) === r.item_id); if (!m) continue;
      const row = (await dbAllAsync(`SELECT COALESCE(SUM(oi.qty), 0)::int AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id
        WHERE RIGHT(o.customer_phone, 10) = ? ${r.once_ever ? '' : 'AND o.created_at::date = CURRENT_DATE'} AND UPPER(COALESCE(o.status, '')) NOT IN ('VOID', 'CANCELLED', 'HOLD')
          AND oi.name LIKE '% (FREE)' AND LEFT(oi.name, CHAR_LENGTH(?::text)) = ?::text`, [ph, m.name, m.name]))[0]; // characters counted by the DB, not JS (an emoji in the item name is 2 JS units but 1 DB character: the old JS length never matched, so such an offer was never "used")
      out[r.item_id] = (row && row.n) || 0;
    }
    return out;
  }
  async function applyWebOffers(items, phone, isApp) {
    const rules = await webOfferRules(true, isApp);
    if (!rules.length || !Array.isArray(items)) return items;
    const usedMap = await webOfferUsedToday(phone, rules);
    let out = items;
    for (const r of rules) {
      const lines = items.filter(i => i && i.name !== 'Delivery Charge' && !i.stamp_free && !i.offer_free && Number(i.id || i.menu_id) === r.item_id && num(i.price) > 0);
      const qty = lines.reduce((t, i) => t + Math.max(0, Math.floor(num(i.qty))), 0);
      // free units the customer already set up with add-ons (validated in validateOnlineItems) count too: only the rest are added here as plain free units
      const have = items.filter(i => i && i.offer_free && Number(i.id) === r.item_id).reduce((t, i) => t + Math.max(0, Math.floor(num(i.qty))), 0);
      const n = webOfferCount(r, qty, usedMap[r.item_id]) - have;
      if (n < 1) continue;
      // The free ones are the same item / size, but never with the customer's add-ons: take a plain line when there is one, otherwise the biggest line without its add-on part
      const plain = lines.filter(i => !(Array.isArray(i.addons) && i.addons.length));
      const base = (plain.length ? plain : lines).slice().sort((a, b) => num(b.qty) - num(a.qty))[0];
      let baseName = String(base.name);
      if (Array.isArray(base.addons) && base.addons.length) { const suffix = ` (${base.addons.map(x => x.name).join(', ')})`; if (baseName.endsWith(suffix)) baseName = baseName.slice(0, -suffix.length); }
      out = out.concat([{ id: r.item_id, name: baseName + ' (FREE)', qty: n, price: 0, notes: '', is_exempt: base.is_exempt, addons: [], offer_free: true }]);
    }
    return out;
  }
  app.get('/api/web-offers', async (req, res) => { // public: the website shows the badge and the free line from this
    try {
      const rules = await webOfferRules(true, isAppRequest ? isAppRequest(req) : undefined);
      if (!rules.length) return res.json([]);
      const rows = await dbAllAsync(`SELECT id, name FROM menu WHERE id IN (${rules.map(() => '?').join(',')})`, rules.map(r => r.item_id));
      const banner_title = await webOffersTitle(); // the heading of the website / table QR offers banner (owner can rename it)
      res.json(rules.map(r => { const m = rows.find(x => Number(x.id) === r.item_id); return m ? Object.assign({ name: m.name, banner_title }, r) : null; }).filter(Boolean));
    } catch (e) { res.json([]); }
  });
  // public: the offers that only work inside our app (shown by the website landing page to make visitors install the app)
  app.get('/api/app-offers', async (req, res) => {
    try {
      const rules = (await webOfferRules(true)).filter(r => r.app_only);
      if (!rules.length) return res.json([]);
      const rows = await dbAllAsync(`SELECT id, name FROM menu WHERE id IN (${rules.map(() => '?').join(',')})`, rules.map(r => r.item_id));
      res.json(rules.map(r => { const m = rows.find(x => Number(x.id) === r.item_id); return m ? { name: m.name, buy: r.buy, free: r.free } : null; }).filter(Boolean));
    } catch (e) { res.json([]); }
  });
  // For a customer who has not logged in (yet): the number typed at checkout. Only a count per once-only offer comes back, and it is rate limited per IP.
  // The cart uses it so it never promises a free item the server will not add (the server enforces the limit on the order itself either way).
  const offerCheckHits = new Map();
  app.post('/api/web-offers/check', async (req, res) => {
    try {
      const ip = req.ip || 'x', now = Date.now(), list = (offerCheckHits.get(ip) || []).filter(x => now - x < 60000);
      if (list.length >= 30) return res.json({});
      list.push(now); offerCheckHits.set(ip, list); if (offerCheckHits.size > 5000) offerCheckHits.clear();
      const phone = cleanPhone(req.body && req.body.phone);
      if (phone.length !== 10) return res.json({});
      res.json(await webOfferUsedToday(phone, await webOfferRules(true, isAppRequest ? isAppRequest(req) : undefined)));
    } catch (e) { res.json({}); }
  });
  // What the server WILL add as free units for this cart and phone: the very same applyWebOffers the order itself runs. The website cart shows exactly this, so it can never
  // promise a free item that the order then does not get (offer already used, app-only offer, limits...). { item_id: free units }
  app.post('/api/web-offers/preview', async (req, res) => {
    try {
      const ip = req.ip || 'x', now = Date.now(), list = (offerCheckHits.get(ip) || []).filter(x => now - x < 60000);
      if (list.length >= 60) return res.json({});
      list.push(now); offerCheckHits.set(ip, list);
      const phone = cleanPhone(req.body && req.body.phone), src = Array.isArray(req.body && req.body.items) ? req.body.items.slice(0, 40) : [];
      if (phone.length !== 10 || !src.length) return res.json({});
      const items = src.map(i => ({ id: Math.floor(num(i && i.id)), name: String((i && i.name) || 'item'), price: 1, qty: Math.max(0, Math.floor(num(i && i.qty))) })).filter(i => i.id > 0 && i.qty > 0);
      const out = await applyWebOffers(items, phone, isAppRequest ? isAppRequest(req) : undefined), free = {};
      out.filter(i => i.offer_free).forEach(i => { free[i.id] = (free[i.id] || 0) + Math.floor(num(i.qty)); });
      res.json(free);
    } catch (e) { res.json({}); }
  });
  // For a logged-in customer: how much of each once-a-day offer they already used today (the website shows "aaj ka offer use ho chuka")
  app.post('/api/web-offers/mine', async (req, res) => {
    try {
      const { phone, token } = req.body || {};
      if (!(await profileOk(phone, token))) return res.json({});
      res.json(await webOfferUsedToday(phone, await webOfferRules(true, isAppRequest ? isAppRequest(req) : undefined)));
    } catch (e) { res.json({}); }
  });
  app.get('/api/loyalty-admin/web-offers-title', async (req, res) => { try { res.json({ title: await webOffersTitle() }); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.get('/api/loyalty-admin/web-offers', async (req, res) => { try { res.json(await webOfferRules(false)); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.put('/api/loyalty-admin/web-offers', async (req, res) => {
    try {
      const list = (Array.isArray(req.body && req.body.offers) ? req.body.offers : []).map(normOffer).filter(Boolean).slice(0, 20);
      const ids = [...new Set(list.map(r => r.item_id))];
      const have = ids.length ? (await dbAllAsync(`SELECT id FROM menu WHERE id IN (${ids.map(() => '?').join(',')})`, ids)).map(r => Number(r.id)) : [];
      const clean = list.filter(r => have.includes(r.item_id));
      const patch = { web_offers: clean };
      if (typeof (req.body && req.body.title) === 'string') patch.web_offers_title = req.body.title.trim().slice(0, 40); // empty = back to the default heading
      await saveSettingsConfig(patch);
      res.json({ success: true, offers: clean, title: await webOffersTitle() });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.get('/api/stamps/:phone', async (req, res) => {
    try {
      const bill = Number(req.query.bill) || 0; // asked for a bill print: counter (POS) orders earn no stamps, so no stamp line is printed on their bill
      if (bill) { const r = (await dbAllAsync('SELECT source FROM orders WHERE id = ?', [bill]))[0]; if (!r || !r.source) return res.json({ enabled: false }); }
      res.json(await stampStatusAll(req.params.phone, 0, Number(req.query.paying) || 0));
    }
    catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/loyalty-admin/stamps', async (req, res) => { try { res.json(await stampConfig(Number(req.query.card) === 2 ? 2 : 1)); } catch (e) { res.status(500).json({ error: e.message }); } });
  app.put('/api/loyalty-admin/stamps', async (req, res) => {
    const b = req.body || {}, card = Number(b.card) === 2 ? 2 : 1;
    const n = Math.floor(numOr(b.orders_needed, 0));
    if (n < 1 || n > 50) return res.status(400).json({ error: 'Kitne orders par free item: 1 se 50 ke beech daalein' });
    const allDay = !!b.all_day;
    if (!allDay && (!/^\d{1,2}:\d{2}$/.test(String(b.start || '')) || !/^\d{1,2}:\d{2}$/.test(String(b.end || '')))) return res.status(400).json({ error: 'Start aur end time daalein (ya Poora din chunein)' });
    if (!allDay && toMin(b.start) === toMin(b.end)) return res.status(400).json({ error: 'Start aur end time alag hone chahiye (poora din chahiye to "Poora din" tick karein)' });
    try {
      const prev = await stampConfig(card);
      const days = (Array.isArray(b.days) ? b.days : []).map(Number).filter(d => d >= 0 && d <= 6).sort();
      const freeItems = (Array.isArray(b.free_items) ? b.free_items : []).map(x => Math.floor(Number(x))).filter(x => x > 0).slice(0, 80);
      if (b.enabled && !freeItems.length) return res.status(400).json({ error: 'Free item list me kam se kam ek item chunein' });
      const s = { enabled: !!b.enabled, orders_needed: n, all_day: allDay, start: allDay ? '00:00' : String(b.start), end: allDay ? '23:59' : String(b.end), days, min_order: Math.max(0, numOr(b.min_order, 0)), redeem_min: Math.max(0, numOr(b.redeem_min, 0)), free_items: freeItems,
        since: prev.since || (b.enabled ? Date.now() : 0) };
      if (card === 2 && !b.enabled && prev.convert > 0 && prev.until > 0) { s.convert_factor = prev.convert; s.closed_at = prev.until; } // saving a closed card keeps its conversion; switching it on again ends it // stamps count only from the day the offer was first switched on; off/on keeps it so customers keep their stamps
      await saveSettingsConfig(card === 2 ? { stamps2: s } : { stamps: s });
      res.json({ success: true, config: s });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  // Close the premium card for good: orders from now on earn classic stamps only, and every premium stamp a customer still holds becomes `factor` (default 2) classic stamps
  app.post('/api/loyalty-admin/stamps-close-premium', async (req, res) => {
    try {
      const factor = Math.max(1, Math.min(10, Math.floor(numOr((req.body || {}).factor, 2))));
      const prev = await stampConfig(2);
      if (!prev.enabled && !prev.since) return res.status(400).json({ error: 'Premium card kabhi chalu hi nahi hua' });
      const s = { enabled: false, orders_needed: prev.orders_needed, all_day: prev.all_day, start: prev.start, end: prev.end, days: prev.days, min_order: prev.min_order, redeem_min: prev.redeem_min, free_items: prev.free_items,
        since: prev.since, convert_factor: factor, closed_at: prev.until || Date.now() };
      await saveSettingsConfig({ stamps2: s });
      res.json({ success: true, config: s });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/loyalty-admin/config', async (req, res) => res.json(await loyaltyConfig()));
  app.put('/api/loyalty-admin/config', async (req, res) => {
    const b = req.body || {};
    const isNum = (v) => v !== '' && v != null && Number.isFinite(Number(v));
    if (!isNum(b.earn_per_100) || Number(b.earn_per_100) <= 0) return res.status(400).json({ error: 'Earn points per ₹100 0 se zyada rakhein. 0 karne se customers ke purane points bhi zero ho jaate hain. Naye points rokne ke liye "Naye points dena band karein" tick karein.' });
    if (!isNum(b.point_value) || Number(b.point_value) < 0) return res.status(400).json({ error: '1 point ki value sahi daalein' });
    if (!isNum(b.min_redeem) || Number(b.min_redeem) < 0) return res.status(400).json({ error: 'Min points to redeem daalein (0 ya zyada)' });
    if (!isNum(b.max_redeem_pct) || Number(b.max_redeem_pct) < 1 || Number(b.max_redeem_pct) > 100) return res.status(400).json({ error: 'Max % of bill 1 se 100 ke beech daalein (khali chhodne par points use nahi ho paate)' });
    const days = Math.max(0, Math.floor(numOr(b.expiry_days, 0)));
    const bonusOn = !!b.bonus_enabled;
    if (bonusOn) {
      if (!/^\d{1,2}:\d{2}$/.test(String(b.bonus_start || '')) || !/^\d{1,2}:\d{2}$/.test(String(b.bonus_end || ''))) return res.status(400).json({ error: 'Double points ka start aur end time daalein' });
      if (toMin(b.bonus_start) === toMin(b.bonus_end)) return res.status(400).json({ error: 'Double points ka start aur end time alag hona chahiye' });
      if (!(numOr(b.bonus_multiplier) >= 1.5 && numOr(b.bonus_multiplier) <= 5)) return res.status(400).json({ error: 'Multiplier 1.5 se 5 ke beech rakhein' });
    }
    try {
      const prev = await loyaltyConfig(), now = Date.now();
      const bonusDays = (Array.isArray(b.bonus_days) ? b.bonus_days : []).map(Number).filter(d => d >= 0 && d <= 6).sort();
      const bonusChanged = bonusOn && (!prev.bonus_enabled || prev.bonus_start !== b.bonus_start || prev.bonus_end !== b.bonus_end || prev.bonus_multiplier !== numOr(b.bonus_multiplier) || JSON.stringify(prev.bonus_days) !== JSON.stringify(bonusDays));
      const firstBonus = Math.max(0, Math.floor(numOr(b.first_order_bonus, 0)));
      const l = {
        enabled: !!b.enabled, earn_per_100: num(b.earn_per_100), point_value: num(b.point_value), min_redeem: Math.floor(num(b.min_redeem)), max_redeem_pct: Math.min(100, num(b.max_redeem_pct)),
        expiry_days: days, expiry_since: days > 0 ? (prev.expiry_days > 0 && prev.expiry_since ? prev.expiry_since : now) : prev.expiry_since,
        bonus_enabled: bonusOn, bonus_start: bonusOn ? String(b.bonus_start) : prev.bonus_start, bonus_end: bonusOn ? String(b.bonus_end) : prev.bonus_end,
        bonus_multiplier: bonusOn ? numOr(b.bonus_multiplier, 2) : prev.bonus_multiplier, bonus_days: bonusOn ? bonusDays : prev.bonus_days, bonus_since: bonusChanged ? now : prev.bonus_since,
        first_order_bonus: firstBonus, first_bonus_since: firstBonus > 0 ? (prev.first_order_bonus > 0 && prev.first_bonus_since ? prev.first_bonus_since : now) : prev.first_bonus_since,
        // stop earning: orders from now on give no points. Un-ticking resumes earning from that moment (the stopped period stays without points)
        earn_stop_at: b.earn_stopped ? (prev.earn_stop_at || now) : prev.earn_stop_at,
        earn_resume_at: b.earn_stopped ? 0 : (prev.earn_stopped ? now : prev.earn_resume_at)
      };
      await saveSettingsConfig({ loyalty: l });
      res.json({ success: true, config: l });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  app.get('/api/loyalty-admin/top', async (req, res) => {
    try {
      const L = await loyaltyConfig();
      const top = await dbAllAsync(`SELECT RIGHT(customer_phone, 10) AS phone, MAX(customer_name) AS name, COUNT(*) AS orders, COALESCE(SUM(total), 0) AS spent
        FROM orders WHERE customer_phone ~ '[0-9]{10}' AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS}
        GROUP BY RIGHT(customer_phone, 10) ORDER BY spent DESC LIMIT 50`, []);
      const orders = top.length ? await dbAllAsync(`SELECT RIGHT(customer_phone, 10) AS phone, ${ledgerCols} FROM orders
        WHERE RIGHT(customer_phone, 10) = ANY(?::text[]) AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS} ORDER BY created_at, id`, [top.map(t => t.phone)]) : [];
      const byPhone = new Map();
      orders.forEach(o => { (byPhone.get(o.phone) || byPhone.set(o.phone, []).get(o.phone)).push(o); });
      res.json(top.map(r => {
        const s = simulateLoyalty(byPhone.get(r.phone) || [], L, Date.now());
        return { phone: r.phone, name: r.name || '', orders: num(r.orders), spent: num(r.spent), points: s.balance, expiring: s.expiring };
      }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Owner adds / removes hand-given stamps for one phone on one card (stamps = how many bonus stamps that phone has there; 0 removes them)
  app.put('/api/loyalty-admin/stamp-bonus', async (req, res) => {
    try {
      const b = req.body || {}, phone = cleanPhone(b.phone), card = Number(b.card) === 2 ? '2' : '1', n = Math.floor(numOr(b.stamps, -1));
      if (phone.length !== 10) return res.status(400).json({ error: '10 digit phone daalein' });
      if (n < 0 || n > 100) return res.status(400).json({ error: 'Stamps 0 se 100 ke beech daalein' });
      const all = Object.assign({}, (await getSettingsConfig()).stamp_bonus || {});
      const mine = Object.assign({}, all[phone] || {}, { [card]: n });
      if (!Number(mine['1']) && !Number(mine['2'])) delete all[phone]; else all[phone] = mine;
      await saveSettingsConfig({ stamp_bonus: all });
      res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Stamp cards: per customer stamps / free items used on each card, plus when each free item was taken
  app.get('/api/loyalty-admin/stamps-report', async (req, res) => {
    try {
      const Ss = [await stampConfig(1), await stampConfig(2)];
      const rows = await dbAllAsync(`SELECT RIGHT(customer_phone, 10) AS phone, customer_name, ${ledgerCols}, COALESCE(stamp_redeemed, 0) AS stamp_redeemed FROM orders
        WHERE customer_phone ~ '[0-9]{10}' AND UPPER(COALESCE(status, '')) NOT IN ${DEAD_STATUS} ORDER BY created_at, id`, []);
      const by = new Map(), convP = !Ss[1].enabled && Ss[1].convert > 0 && Ss[1].until > 0;
      for (const r of rows) {
        const c = by.get(r.phone) || by.set(r.phone, { phone: r.phone, name: '', stamps: [0, 0], used: [0, 0], last_used: null }).get(r.phone);
        if (r.customer_name) c.name = r.customer_name;
        const red = Math.floor(numOr(r.stamp_redeemed));
        if (red > 0) { c.used[red === 2 ? 1 : 0]++; c.last_used = r.created_at; } // the order that took a free item still earns its own stamp
        if ((Ss[1].enabled || convP) && stampOk(r, Ss[1])) { if (convP) c.pre = (c.pre || 0) + 1; else c.stamps[1]++; }
        else if ((Ss[0].enabled || Ss[0].since) && stampOk(r, Ss[0])) c.stamps[0]++;
      }
      const bonus = (await getSettingsConfig()).stamp_bonus || {};
      for (const ph of Object.keys(bonus)) {
        const c = by.get(ph) || by.set(ph, { phone: ph, name: '', stamps: [0, 0], used: [0, 0], last_used: null }).get(ph);
        c.stamps[0] += Math.max(0, Math.floor(numOr(bonus[ph]['1']))); c.stamps[1] += Math.max(0, Math.floor(numOr(bonus[ph]['2'])));
      }
      if (convP) for (const c of by.values()) { // closed premium card: stamps still held count as classic stamps
        c.stamps[0] += Math.max(0, c.stamps[1] + (c.pre || 0) - c.used[1] * Ss[1].orders_needed) * Ss[1].convert; c.stamps[1] = 0; c.used[1] = 0;
      }
      const redeemed = await dbAllAsync(`SELECT o.id, o.stamp_redeemed AS card, RIGHT(o.customer_phone, 10) AS phone, o.customer_name, o.created_at,
        (SELECT STRING_AGG(oi.name, ', ') FROM order_items oi WHERE oi.order_id = o.id AND oi.name LIKE '%(FREE)') AS item
        FROM orders o WHERE COALESCE(o.stamp_redeemed, 0) > 0 AND UPPER(COALESCE(o.status, '')) NOT IN ${DEAD_STATUS} ORDER BY o.id DESC LIMIT 100`, []);
      const card = (c, i) => { const earned = Math.floor(c.stamps[i] / Ss[i].orders_needed); return { stamps: c.stamps[i], progress: c.stamps[i] % Ss[i].orders_needed, earned, used: c.used[i], available: Math.max(0, earned - c.used[i]) }; };
      const customers = [...by.values()].map(c => ({ phone: c.phone, name: c.name, last_used: c.last_used, c1: card(c, 0), c2: card(c, 1) }))
        .filter(c => c.c1.stamps > 0 || c.c2.stamps > 0 || c.c1.used > 0 || c.c2.used > 0).sort((x, y) => (y.c1.stamps + y.c2.stamps) - (x.c1.stamps + x.c2.stamps)).slice(0, 200);
      res.json({ cards: Ss.map(S => ({ enabled: S.enabled, orders_needed: S.orders_needed, min_order: S.min_order })), customers, redeemed });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // ---- feedback ----
  async function feedbackSecret() {
    const cfg = await getSettingsConfig();
    if (cfg.feedback_secret) return cfg.feedback_secret;
    const s = crypto.randomBytes(24).toString('hex');
    await saveSettingsConfig({ feedback_secret: s });
    return s;
  }
  const sign = (secret, id) => crypto.createHmac('sha256', secret).update('fb:' + id).digest('hex').slice(0, 20);
  const baseUrl = (req) => (req.get('x-forwarded-proto') || req.protocol) + '://' + req.get('host');

  // Signed feedback link for an order (website tracking page shows it once the order is done)
  async function feedbackInfo(id) {
    const f = await dbAllAsync('SELECT 1 FROM feedback WHERE order_id = ?', [id]);
    return { url: `/feedback.html?o=${id}&t=${sign(await feedbackSecret(), id)}`, done: !!f.length };
  }

  // QR for the token display TV / table stands: opens the feedback page without an order (anyone can leave feedback, then rate on Google)
  app.get('/api/feedback/qr-general', async (req, res) => {
    try {
      const png = await QRCode.toBuffer(`${baseUrl(req)}/feedback.html?g=1`, { width: 220, margin: 1 });
      res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(png);
    } catch (e) { res.status(500).end(); }
  });
  app.get('/api/feedback/general', async (req, res) => {
    try {
      const s = await getSettingsConfig();
      res.json({ restaurant: (await dbAllAsync('SELECT restaurant_name FROM settings WHERE id = 1', []))[0]?.restaurant_name || '', google_review_url: String(s.google_review_url || '') });
    } catch (e) { res.status(500).json({ error: 'Kuch galat hua' }); }
  });
  // no signed link for these, so cap how many one device can send (5 per hour)
  const generalFb = new Map();
  const generalFbOk = (req) => {
    const ip = (req.get('x-forwarded-for') || '').split(',').map(x => x.trim()).filter(Boolean).pop() || req.socket.remoteAddress || '?';
    const now = Date.now(), list = (generalFb.get(ip) || []).filter(t => now - t < 3600000);
    if (list.length >= 5) { generalFb.set(ip, list); return false; }
    list.push(now); generalFb.set(ip, list);
    if (generalFb.size > 5000) generalFb.clear();
    return true;
  };

  app.get('/api/feedback/qr/:orderId', async (req, res) => {
    const id = Number(req.params.orderId);
    if (!Number.isInteger(id) || id <= 0) return res.status(400).end();
    try {
      const url = `${baseUrl(req)}/feedback.html?o=${id}&t=${sign(await feedbackSecret(), id)}`;
      const png = await QRCode.toBuffer(url, { width: 220, margin: 1 });
      res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=86400').send(png);
    } catch (e) { res.status(500).end(); }
  });

  // Bill QR #2: one QR for both apps. /app sends Android phones to the Play Store link and iPhones to the App Store link
  // (Settings > Receipt > App Links); anything else (or a missing link) goes to app_url, then the website order page.
  const okLink = (v) => (/^https?:\/\//i.test(String(v || '').trim()) ? String(v).trim() : '');
  // Android: a plain https://play.google.com link often opens the Play Store *website* (QR scanners / in-app browsers).
  // The native market:// (via an intent:// URL for Chrome) opens the Play Store app; the https link is the fallback if the app does not take over.
  const playId = (u) => { try { const x = new URL(u); return /(^|\.)play\.google\.com$/i.test(x.hostname) ? (x.searchParams.get('id') || '') : ''; } catch (e) { return ''; } };
  app.get('/app', async (req, res) => {
    try {
      const r = (await getSettingsConfig()).receipt || {};
      const ua = String(req.get('user-agent') || '');
      const android = okLink(r.app_android_url), ios = okLink(r.app_ios_url), other = okLink(r.app_url) || '/order.html';
      res.set('Cache-Control', 'no-store');
      const isIos = /iphone|ipad|ipod/i.test(ua), isAndroid = /android/i.test(ua);
      if (isIos) return res.redirect(302, ios || other);
      if (isAndroid && !playId(android)) return res.redirect(302, android || other);
      // Android with a Play Store link, or a user-agent that does not say what the phone is: a small page decides in the browser
      const J = (v) => JSON.stringify(v).replace(/</g, '\\u003c');
      const pid = playId(android);
      res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Vishal Foodiez</title>
<body style="font-family:sans-serif;text-align:center;padding:40px"><p id="m">Opening...</p><p><a id="b" style="display:none;background:#4f46e5;color:#fff;padding:14px 22px;border-radius:12px;text-decoration:none;font-weight:bold">Open Play Store</a></p><script>
var a=${J(android)},i=${J(ios)},o=${J(other)},pid=${J(pid)},n=navigator,ua=n.userAgent||'',pl=(n.userAgentData&&n.userAgentData.platform)||n.platform||'',t=n.maxTouchPoints||0;
var isA=/android/i.test(ua)||/android/i.test(pl)||(/linux/i.test(pl)&&t>0);
var isI=!isA&&(/iphone|ipad|ipod/i.test(ua)||/iphone|ipad/i.test(pl)||(/mac/i.test(pl)&&t>1));
if(isI) location.replace(i||o);
else if(isA&&pid){
  var intent='intent://details?id='+pid+'#Intent;scheme=market;package=com.android.vending;S.browser_fallback_url='+encodeURIComponent(a)+';end';
  var btn=document.getElementById('b'); btn.href=intent; btn.style.display='inline-block';
  location.href=intent;
  setTimeout(function(){ if(!document.hidden) location.replace(a); },2500);
}
else location.replace(isA?(a||o):o);
</script><noscript><meta http-equiv="refresh" content="0;url=${other.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"></noscript>`);
    } catch (e) { res.redirect(302, '/order.html'); }
  });
  app.get('/api/app/qr', async (req, res) => {
    try {
      const png = await QRCode.toBuffer(`${baseUrl(req)}/app`, { width: 220, margin: 1 });
      res.set('Content-Type', 'image/png').set('Cache-Control', 'public, max-age=300').send(png);
    } catch (e) { res.status(500).end(); }
  });

  // feedback.html asks which order this link is for (token no. + whether it was already answered)
  app.get('/api/feedback/order/:id', async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || !safeEq(req.query.t, sign(await feedbackSecret(), id))) return res.status(403).json({ error: 'Link sahi nahi hai' });
    try {
      const o = await dbAllAsync('SELECT token_no, customer_name FROM orders WHERE id = ?', [id]);
      if (!o[0]) return res.status(404).json({ error: 'Order nahi mila' });
      const f = await dbAllAsync('SELECT rating FROM feedback WHERE order_id = ?', [id]);
      const s = await getSettingsConfig();
      res.json({ token_no: o[0].token_no, name: o[0].customer_name || '', done: !!f[0], restaurant: (await dbAllAsync('SELECT restaurant_name FROM settings WHERE id = 1', []))[0]?.restaurant_name || '', google_review_url: String(s.google_review_url || '') });
    } catch (e) { res.status(500).json({ error: 'Kuch galat hua' }); }
  });

  app.post('/api/feedback', async (req, res) => {
    if (req.body.general) {   // feedback without an order (token display QR)
      const r = Math.floor(num(req.body.rating));
      if (r < 1 || r > 5) return res.status(400).json({ error: 'Rating 1 se 5 ke beech chunein' });
      if (!generalFbOk(req)) return res.status(429).json({ error: 'Bahut zyada feedback bheje gaye. Thodi der baad try karein' });
      try {
        await dbAllAsync(`INSERT INTO feedback (order_id, token_no, customer_name, customer_phone, rating, comment) VALUES (NULL, NULL, ?, '', ?, ?) RETURNING id`,
          [String(req.body.name || '').trim().slice(0, 60), r, String(req.body.comment || '').trim().slice(0, 500)]);
        return res.json({ success: true });
      } catch (e) { console.error('feedback save:', e.message); return res.status(500).json({ error: 'Feedback save nahi hua' }); }
    }
    const id = Number(req.body.order_id);
    const rating = Math.floor(num(req.body.rating));
    if (!Number.isInteger(id) || !safeEq(req.body.t, sign(await feedbackSecret(), id))) return res.status(403).json({ error: 'Link sahi nahi hai' });
    if (rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating 1 se 5 ke beech chunein' });
    try {
      const o = await dbAllAsync('SELECT token_no, customer_name, customer_phone FROM orders WHERE id = ?', [id]);
      if (!o[0]) return res.status(404).json({ error: 'Order nahi mila' });
      const ins = await dbAllAsync(`INSERT INTO feedback (order_id, token_no, customer_name, customer_phone, rating, comment) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (order_id) DO NOTHING RETURNING id`, [id, o[0].token_no, o[0].customer_name || '', o[0].customer_phone || '', rating, String(req.body.comment || '').trim().slice(0, 500)]);
      if (!ins.length) return res.status(409).json({ error: 'Is order ka feedback pehle hi mil chuka hai. Shukriya!' });
      res.json({ success: true });
    } catch (e) { console.error('feedback save:', e.message); res.status(500).json({ error: 'Feedback save nahi hua' }); }
  });

  app.get('/api/feedback-admin', async (req, res) => {
    try {
      const days = Math.min(365, Math.max(1, Math.floor(num(req.query.days, 30))));
      const rows = await dbAllAsync(`SELECT f.id, f.order_id, f.token_no, f.customer_name, f.customer_phone, f.rating, f.comment, f.created_at
        FROM feedback f WHERE f.created_at >= CURRENT_TIMESTAMP - (? || ' days')::interval ORDER BY f.created_at DESC LIMIT 300`, [String(days)]);
      const dist = [0, 0, 0, 0, 0];
      let sum = 0;
      rows.forEach(r => { dist[r.rating - 1]++; sum += r.rating; });
      res.json({ count: rows.length, average: rows.length ? sum / rows.length : 0, distribution: dist, items: rows });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // The order behind a review (owner screen): what was ordered, how it was paid and how long the kitchen took
  app.get('/api/feedback-admin/order/:orderId', async (req, res) => {
    try {
      const id = Math.floor(num(req.params.orderId));
      if (!(id > 0)) return res.status(400).json({ error: 'Order galat hai' });
      const o = (await dbAllAsync(`SELECT id, token_no, order_type, table_no, source, via_app, status, customer_name, customer_phone, delivery_address, payment_mode, split_details,
          subtotal, discount, discount_reason, gst, total, paid_amount, TO_CHAR(created_at, 'DD Mon YYYY, HH12:MI AM') AS created,
          ROUND(EXTRACT(EPOCH FROM (accepted_at - created_at)) / 60) AS accept_min, ROUND(EXTRACT(EPOCH FROM (ready_at - COALESCE(accepted_at, created_at))) / 60) AS kitchen_min
        FROM orders WHERE id = ?`, [id]))[0];
      if (!o) return res.status(404).json({ error: 'Order nahi mila (purana ho sakta hai)' });
      const items = await dbAllAsync('SELECT name, qty, price, user_note FROM order_items WHERE order_id = ? ORDER BY id', [id]);
      const orders = (await dbAllAsync("SELECT COUNT(*)::int AS n FROM orders WHERE customer_phone = ? AND customer_phone <> '' AND UPPER(status) NOT IN ('VOID', 'MERGED', 'HOLD')", [o.customer_phone || '']))[0];
      res.json(Object.assign({}, o, { items, customer_orders: orders ? orders.n : 0 }));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.put('/api/feedback-admin/google-url', async (req, res) => {
    const url = String(req.body.url || '').trim();
    if (url && !/^https:\/\//i.test(url)) return res.status(400).json({ error: 'Link https:// se shuru hona chahiye' });
    await saveSettingsConfig({ google_review_url: url });
    res.json({ success: true });
  });
  app.get('/api/feedback-admin/google-url', async (req, res) => res.json({ url: String((await getSettingsConfig()).google_review_url || '') }));

  // PUT /api/orders/:id (POS edit / settle): validate a newly applied coupon / points, rewrite the discount from the DB,
  // remember it on the order and let the discount-password check pass (needsAuth looks at req.promoApproved).
  async function applyPromoToOrderEdit(req, res, next) {
    const b = req.body || {};
    if (Number(b.points_redeem) > 0) return res.status(400).json({ error: 'Points sirf kiosk, website ya table QR se redeem ho sakte hain' });
    const hasPromoFields = !!(b.coupon_code || Number(b.points_redeem) > 0);
    if (b.is_complimentary || !hasPromoFields) {
      // A saved coupon / points redemption only stays while the discount is still the one it created; removing or replacing it releases the points / coupon.
      try {
        const id = Math.floor(num(req.params.id));
        const cur = (await dbAllAsync('SELECT coupon_code, points_redeemed, discount_reason FROM orders WHERE id = ?', [id]))[0];
        const had = cur && (cur.coupon_code || num(cur.points_redeemed) > 0);
        if (had && (b.is_complimentary || num(b.discount) <= 0 || String(b.discount_reason || '').trim() !== String(cur.discount_reason || '').trim())) {
          await dbAllAsync('UPDATE orders SET coupon_code = NULL, points_redeemed = 0 WHERE id = ? RETURNING id', [id]);
        }
      } catch (e) { console.error('Promo (release) error:', e.message); }
      return next();
    }
    try {
      const id = Math.floor(num(req.params.id));
      const promo = await computeDiscount({ subtotal: b.subtotal, phone: b.customer_phone, coupon_code: b.coupon_code, points_redeem: b.points_redeem, exclude_order_id: id,
        points_code: b.points_code, staff_override: discountPasswordOk(b.auth_password), consume: true });
      if (promo.error) return res.status(400).json({ error: promo.error });
      await dbAllAsync('UPDATE orders SET coupon_code = ?, points_redeemed = ? WHERE id = ? RETURNING id', [promo.couponCode || null, promo.pointsRedeemed || 0, id]);
      b.discount = promo.discount; b.discount_reason = promo.reason;
      req.promoApproved = true;
      next();
    } catch (e) { console.error('Promo (edit) error:', e.message); res.status(500).json({ error: 'Coupon / points check nahi ho paaya' }); }
  }

  return { computeDiscount, applyPromoToOrderEdit, feedbackInfo, stampStatusAll, applyWebOffers, webOfferRules, webOfferCount, webOfferUsedToday };
}

module.exports = { register, simulateLoyalty };
