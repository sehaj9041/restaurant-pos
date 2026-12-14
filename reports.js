// Owner reports: day-end/payment wise, order type, item, category, hourly, GST, discount/complimentary, due, void, customers, kitchen time.
// GET /api/reports/v2/:name?startDate=YYYY-MM-DD&endDate=YYYY-MM-DD  (owner PIN is enforced by the /api/reports guard in server.js)
//
// A "sale" = order that was billed (COMPLETED / DISPATCHED / DUE_PENDING) and has at least one item.
// This leaves out running (unbilled) orders, VOID/MERGED orders and empty shell rows.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const num = (n) => Number(n) || 0;

// Normalised payment bucket for an order (DUE / COMPLIMENTARY win over the raw payment_mode)
const PM = `CASE WHEN UPPER(o.status) = 'DUE_PENDING' OR UPPER(COALESCE(o.payment_mode, '')) = 'DUE' THEN 'DUE'
  WHEN COALESCE(o.is_complimentary, 0) = 1 OR UPPER(COALESCE(o.payment_mode, '')) = 'COMPLIMENTARY' THEN 'COMPLIMENTARY'
  WHEN UPPER(COALESCE(o.payment_mode, '')) IN ('CASH', 'UPI', 'CARD', 'SPLIT') THEN UPPER(o.payment_mode)
  ELSE COALESCE(NULLIF(UPPER(o.payment_mode), ''), 'UNKNOWN') END`;
const TYPE = `CASE WHEN LOWER(o.order_type) LIKE '%dine%' THEN 'Dine-In'
  WHEN LOWER(o.order_type) LIKE '%takeaway%' OR LOWER(o.order_type) LIKE '%pickup%' THEN 'Takeaway'
  WHEN LOWER(o.order_type) LIKE '%deliver%' THEN 'Delivery'
  WHEN LOWER(o.order_type) LIKE '%kiosk%' THEN 'Kiosk'
  ELSE COALESCE(NULLIF(o.order_type, ''), 'Other') END`;
const HAS_ITEMS = 'EXISTS (SELECT 1 FROM order_items x WHERE x.order_id = o.id)';
const SALE_WHERE = `UPPER(o.status) IN ('COMPLETED', 'DISPATCHED', 'DUE_PENDING') AND ${HAS_ITEMS}`;
const IN_RANGE = 'o.created_at::date BETWEEN ?::date AND ?::date';
// due_amt = what is really still owed on the order (a split like Cash 50 + DUE 43 is a DUE order with 50 already paid); paid >= total (table settle) counts as fully due, same as the Due report
const DUE_AMT_S = `(CASE WHEN o.total - COALESCE(o.paid_amount, 0) > 0 THEN o.total - COALESCE(o.paid_amount, 0) ELSE o.total END)`;
// sale CTE: every report below reads FROM s
// Cash / UPI / Card part of a split (or of a "Cash + DUE" order), read from the saved split_details so each amount lands in its own mode
const SPLIT_PART = (m) => `COALESCE((SELECT SUM(GREATEST(0, (e->>'amount')::numeric)) FROM jsonb_array_elements(CASE WHEN LEFT(COALESCE(o.split_details, ''), 1) = '[' THEN o.split_details::jsonb ELSE '[]'::jsonb END) e WHERE UPPER(e->>'mode') = '${m}'), 0)`;
const SALES = `WITH s AS (SELECT o.*, ${PM} AS pm, ${TYPE} AS otype, ${DUE_AMT_S} AS due_amt, ${SPLIT_PART('CASH')} AS cash_amt, ${SPLIT_PART('UPI')} AS upi_amt, ${SPLIT_PART('CARD')} AS card_amt FROM orders o WHERE ${IN_RANGE} AND ${SALE_WHERE})`;
// per-mode money of one order: CASH/UPI/CARD orders = total; SPLIT and DUE orders = their saved parts; "split" = part of a split with no saved breakup
const MODE_SUM = (m) => `SUM(CASE WHEN pm = '${m}' THEN total WHEN pm IN ('SPLIT', 'DUE') THEN ${m.toLowerCase()}_amt ELSE 0 END)`;
const SPLIT_LEFT = `GREATEST(0, (CASE WHEN pm = 'SPLIT' THEN total WHEN pm = 'DUE' THEN total - due_amt ELSE 0 END) - cash_amt - upi_amt - card_amt)`;
const BASE_ITEM = "split_part(oi.name, ' (', 1)"; // strip add-on text "(...)" so one dish = one row

function register(app, { dbAllAsync }) {
  const q = (sql, p) => dbAllAsync(sql, p || []);
  const reports = {};

  reports.dayend = async (a, b) => {
    const days = await q(`${SALES} SELECT TO_CHAR(created_at::date, 'YYYY-MM-DD') AS d, COUNT(*) AS orders, SUM(subtotal) AS subtotal, SUM(discount) AS discount, SUM(gst) AS gst, SUM(total) AS total,
      ${MODE_SUM('CASH')} AS cash, ${MODE_SUM('UPI')} AS upi, ${MODE_SUM('CARD')} AS card,
      SUM(${SPLIT_LEFT}) AS split, SUM(CASE WHEN pm = 'DUE' THEN due_amt ELSE 0 END) AS due
      FROM s GROUP BY 1 ORDER BY 1 DESC`, [a, b]);
    // payment mode list: each saved part of a split / Cash + DUE order is counted under its own mode
    const per = await q(`${SALES} SELECT pm, total, due_amt, cash_amt, upi_amt, card_amt, ${SPLIT_LEFT} AS left_amt FROM s`, [a, b]);
    const modeMap = {};
    const add = (mode, amt) => { if (amt <= 0) return; const x = modeMap[mode] || (modeMap[mode] = { mode, orders: 0, total: 0 }); x.orders++; x.total += amt; };
    per.forEach(o => {
      if (o.pm === 'SPLIT' || o.pm === 'DUE') {
        add('CASH', num(o.cash_amt)); add('UPI', num(o.upi_amt)); add('CARD', num(o.card_amt)); add('SPLIT', num(o.left_amt));
        if (o.pm === 'DUE') add('DUE', num(o.due_amt));
      } else add(o.pm, num(o.total));
    });
    const modes = Object.keys(modeMap).map(k => modeMap[k]).sort((x, y) => y.total - x.total);
    // Money that came through the online gateways (a part of the UPI / Card sales above), by the day it was paid (IST)
    const gw = await q(`SELECT 'Razorpay' AS gateway, COUNT(*) AS payments, COALESCE(SUM(amount), 0) AS total FROM razorpay_payments
        WHERE status = 'PAID' AND (to_timestamp(created_ms / 1000.0) AT TIME ZONE 'Asia/Kolkata')::date BETWEEN ?::date AND ?::date
      UNION ALL
      SELECT 'Paytm QR', COUNT(*), COALESCE(SUM(amount), 0) FROM upi_payments
        WHERE status = 'PAID' AND (to_timestamp(COALESCE(NULLIF(paid_ms, 0), created_ms) / 1000.0) AT TIME ZONE 'Asia/Kolkata')::date BETWEEN ?::date AND ?::date`, [a, b, a, b]).catch(() => []);
    const exp = await q(`SELECT COALESCE(SUM(amount), 0) AS total, COALESCE(SUM(CASE WHEN UPPER(payment_mode) = 'CASH' THEN amount ELSE 0 END), 0) AS cash
      FROM expenses WHERE created_at::date BETWEEN ?::date AND ?::date`, [a, b]);
    const rows = days.map(d => ({ ...d, orders: num(d.orders), subtotal: r2(d.subtotal), discount: r2(d.discount), gst: r2(d.gst), total: r2(d.total),
      cash: r2(d.cash), upi: r2(d.upi), card: r2(d.card), split: r2(d.split), due: r2(d.due) }));
    const sum = (k) => r2(rows.reduce((t, r) => t + r[k], 0));
    return { rows, totals: { orders: sum('orders'), subtotal: sum('subtotal'), discount: sum('discount'), gst: sum('gst'), total: sum('total'), cash: sum('cash'), upi: sum('upi'), card: sum('card'), split: sum('split'), due: sum('due') },
      modes: modes.map(m => ({ mode: m.mode, orders: num(m.orders), total: r2(m.total) })), gateways: gw.map(g => ({ gateway: g.gateway, payments: num(g.payments), total: r2(g.total) })), expenses: { total: r2(exp[0].total), cash: r2(exp[0].cash) } };
  };

  reports.ordertype = async (a, b) => {
    const rows = await q(`${SALES} SELECT otype AS type, COUNT(*) AS orders, SUM(subtotal) AS subtotal, SUM(discount) AS discount, SUM(gst) AS gst, SUM(total) AS total FROM s GROUP BY otype ORDER BY SUM(total) DESC`, [a, b]);
    const all = rows.reduce((t, r) => t + num(r.total), 0);
    // where the order came from: website dine-in orders sit on a virtual WEB-<phone> table; via_app = placed from our Android / iOS app
    const src = await q(`${SALES} SELECT (CASE WHEN COALESCE(via_app, 0) = 1 THEN 'App' WHEN source = 'ONLINE' OR table_no ~ '^WEB-[0-9]{10}$' THEN 'Website' WHEN source = 'TABLE_QR' THEN 'Table QR' WHEN source = 'KIOSK' THEN 'Kiosk' ELSE 'Counter' END) AS src, COUNT(*) AS orders, SUM(total) AS total FROM s GROUP BY 1 ORDER BY SUM(total) DESC`, [a, b]).catch(() => []);
    return { sources: src.map(r => ({ src: r.src, orders: num(r.orders), total: r2(r.total), avg: r2(num(r.total) / Math.max(1, num(r.orders))), share: all ? r2(num(r.total) * 100 / all) : 0 })),
      rows: rows.map(r => ({ type: r.type, orders: num(r.orders), subtotal: r2(r.subtotal), discount: r2(r.discount), gst: r2(r.gst), total: r2(r.total),
      avg: r2(num(r.total) / Math.max(1, num(r.orders))), share: all ? r2(num(r.total) * 100 / all) : 0 })) };
  };

  reports.items = async (a, b) => {
    const rows = await q(`${SALES} SELECT ${BASE_ITEM} AS item, MAX(m.category) AS category, SUM(oi.qty) AS qty, SUM(oi.price * oi.qty) AS gross, COUNT(DISTINCT oi.order_id) AS orders
      FROM order_items oi JOIN s ON s.id = oi.order_id LEFT JOIN menu m ON m.name = ${BASE_ITEM}
      WHERE oi.name <> 'Delivery Charge' GROUP BY 1 ORDER BY SUM(oi.price * oi.qty) DESC`, [a, b]);
    const all = rows.reduce((t, r) => t + num(r.gross), 0);

    // Variation (size) wise. An order line is "<menu name> (<size>) (<add-ons>)", e.g. "Burger(Meal) (Pepsi(large), Golden Fries(medium))".
    //  - direct sale: the first bracket counts as the size only when it is one of that menu item's own sizes (so add-ons are never mistaken for a size)
    //  - sold inside a meal / as an add-on: every add-on that is a menu item (as "Pepsi(large)" = Pepsi + size Large, or a plain item name) counts once per unit of the line
    const lines = await q(`${SALES} SELECT oi.order_id, oi.name, oi.qty, oi.price FROM order_items oi JOIN s ON s.id = oi.order_id WHERE oi.name <> 'Delivery Charge'`, [a, b]);
    const menu = await q("SELECT name, category, variations FROM menu");
    const norm = x => String(x || '').replace(/[ ​]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const items = menu.map(m => {
      let v = []; try { v = JSON.parse(m.variations || '[]'); } catch (e) { v = []; }
      v = (Array.isArray(v) ? v : []).map(x => String(x && x.name || '').trim()).filter(Boolean);
      return { name: String(m.name), key: norm(m.name), category: m.category, sizes: new Map(v.map(n => [norm(n), n])) };
    });
    const byKey = new Map(items.map(m => [m.key, m]));
    const longestFirst = items.slice().sort((x, y) => y.key.length - x.key.length);   // "Pizza Large" before "Pizza"
    // top-level "( ... )" groups of the text after the menu name, and the comma separated parts of a group
    const groupsOf = (t) => { const out = []; let d = 0, st = -1; for (let k = 0; k < t.length; k++) { const c = t[k]; if (c === '(') { if (d === 0) st = k + 1; d++; } else if (c === ')' && d > 0) { d--; if (d === 0) out.push(t.slice(st, k)); } } return out; };
    const partsOf = (g) => { const out = []; let d = 0, cur = ''; for (const c of g) { if (c === '(') d++; else if (c === ')') d--; if (c === ',' && d === 0) { out.push(cur.trim()); cur = ''; } else cur += c; } out.push(cur.trim()); return out.filter(Boolean); };
    const direct = new Map(), meal = new Map(), mealByItem = new Map();
    const slot = (map, m, size) => { const k = m.name + '\u0001' + size; if (!map.has(k)) map.set(k, { m, size, qty: 0, gross: 0, orders: new Set() }); return map.get(k); };
    lines.forEach(l => {
      const full = norm(l.name), qty = num(l.qty);
      const m = longestFirst.find(x => full === x.key || full.startsWith(x.key + ' ('));
      if (!m) return;
      const groups = groupsOf(full.slice(m.key.length));
      let addonGroups = groups;
      if (m.sizes.size) {
        const first = groups.length ? groups[0].trim() : '';
        const size = m.sizes.has(first) ? m.sizes.get(first) : '(size not noted)';
        const e = slot(direct, m, size); e.qty += qty; e.gross += num(l.price) * qty; e.orders.add(l.order_id);
        if (m.sizes.has(first)) addonGroups = groups.slice(1);
      }
      addonGroups.forEach(g => partsOf(g).forEach(part => {
        let c = null, size = '';
        if (byKey.has(part)) { c = byKey.get(part); size = c.sizes.size ? '(size not noted)' : ''; }
        else { const mm = /^(.*?)\s*\(([^()]*)\)$/.exec(part); if (mm && byKey.has(mm[1].trim())) { const cc = byKey.get(mm[1].trim()); if (cc.sizes.has(mm[2].trim())) { c = cc; size = cc.sizes.get(mm[2].trim()); } } }
        if (!c) return;
        if (c.sizes.size) { const e = slot(meal, c, size); e.qty += qty; e.orders.add(l.order_id); }
        mealByItem.set(c.name, (mealByItem.get(c.name) || 0) + qty);
      }));
    });
    const keys = new Set([...direct.keys(), ...meal.keys()]);
    const perItem = new Map();
    keys.forEach(k => { const d = direct.get(k), ml = meal.get(k), m = (d || ml).m; perItem.set(m.name, (perItem.get(m.name) || 0) + (d ? d.qty : 0) + (ml ? ml.qty : 0)); });
    const variations = [...keys].map(k => {
      const d = direct.get(k), ml = meal.get(k), m = (d || ml).m, size = (d || ml).size, tot = (d ? d.qty : 0) + (ml ? ml.qty : 0);
      const ords = new Set([...(d ? d.orders : []), ...(ml ? ml.orders : [])]);
      return { item: m.name, category: m.category || 'Uncategorised', variation: size, qty: tot, direct_qty: d ? d.qty : 0, meal_qty: ml ? ml.qty : 0, orders: ords.size, gross: r2(d ? d.gross : 0), share: perItem.get(m.name) ? r2(tot * 100 / perItem.get(m.name)) : 0 };
    }).sort((x, y) => (perItem.get(y.item) - perItem.get(x.item)) || x.item.localeCompare(y.item) || (y.qty - x.qty));
    // dishes that were only sold inside meals / as add-ons still get a row in the item table
    const have = new Set(rows.map(r => r.item));
    const mainRows = rows.map(r => ({ item: r.item, category: r.category || 'Uncategorised', qty: num(r.qty), orders: num(r.orders), gross: r2(r.gross), share: all ? r2(num(r.gross) * 100 / all) : 0, meal_qty: mealByItem.get(r.item) || 0 }));
    mealByItem.forEach((q2, name) => { if (!have.has(name)) { const m = byKey.get(norm(name)); mainRows.push({ item: name, category: (m && m.category) || 'Uncategorised', qty: 0, orders: 0, gross: 0, share: 0, meal_qty: q2 }); } });
    return { rows: mainRows, variations };
  };

  // Veg / Non-Veg / Egg split: each order line is matched to the menu's food_type by item name (size / add-on text in the name is ignored)
  reports.foodmix = async (a, b) => {
    const lines = await q(`${SALES} SELECT oi.name, SUM(oi.qty) AS qty, SUM(oi.price * oi.qty) AS gross
      FROM order_items oi JOIN s ON s.id = oi.order_id WHERE oi.name <> 'Delivery Charge' GROUP BY 1`, [a, b]);
    const menu = await q("SELECT name, food_type FROM menu WHERE COALESCE(food_type, '') <> ''");
    const norm = x => String(x || '').replace(/[\u00a0\u200b]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
    const map = {}; menu.forEach(m => { map[norm(m.name)] = m.food_type; });
    const keys = Object.keys(map).sort((x, y) => y.length - x.length);
    const typeOf = (raw) => {
      let n = norm(raw), t = map[n];
      while (!t && /\s*\([^()]*\)$/.test(n)) { n = n.replace(/\s*\([^()]*\)$/, '').trim(); t = map[n]; }   // "Burger (Large) (Dip)" -> "Burger"
      if (!t) { const full = norm(raw); const hit = keys.find(k => full.indexOf(k) === 0 && /^\s*[(\-–:,]/.test(full.slice(k.length))); if (hit) t = map[hit]; }
      return ['veg', 'nonveg', 'egg'].includes(t) ? t : 'unset';
    };
    const B = { veg: { label: 'Veg', qty: 0, gross: 0 }, nonveg: { label: 'Non-Veg', qty: 0, gross: 0 }, egg: { label: 'Egg', qty: 0, gross: 0 }, unset: { label: 'Type set nahi', qty: 0, gross: 0 } };
    const unset = {};
    lines.forEach(l => {
      const t = typeOf(l.name); B[t].qty += num(l.qty); B[t].gross += num(l.gross);
      if (t === 'unset') { const k = String(l.name).replace(/\s*\([^()]*\)$/g, '').trim(); unset[k] = (unset[k] || 0) + num(l.gross); }
    });
    const totG = Object.values(B).reduce((s, x) => s + x.gross, 0), totQ = Object.values(B).reduce((s, x) => s + x.qty, 0);
    return {
      rows: ['veg', 'nonveg', 'egg', 'unset'].map(k => ({ type: k, label: B[k].label, qty: B[k].qty, gross: r2(B[k].gross), share: totG ? r2(B[k].gross * 100 / totG) : 0, qty_share: totQ ? r2(B[k].qty * 100 / totQ) : 0 })),
      unset: Object.keys(unset).sort((x, y) => unset[y] - unset[x]).slice(0, 10)
    };
  };

  reports.categories = async (a, b) => {
    const rows = await q(`${SALES} SELECT COALESCE(m.category, 'Uncategorised') AS category, SUM(oi.qty) AS qty, SUM(oi.price * oi.qty) AS gross, COUNT(DISTINCT ${BASE_ITEM}) AS dishes
      FROM order_items oi JOIN s ON s.id = oi.order_id LEFT JOIN menu m ON m.name = ${BASE_ITEM}
      WHERE oi.name <> 'Delivery Charge' GROUP BY 1 ORDER BY SUM(oi.price * oi.qty) DESC`, [a, b]);
    const all = rows.reduce((t, r) => t + num(r.gross), 0);
    return { rows: rows.map(r => ({ category: r.category, qty: num(r.qty), dishes: num(r.dishes), gross: r2(r.gross), share: all ? r2(num(r.gross) * 100 / all) : 0 })) };
  };

  reports.hourly = async (a, b) => {
    const got = await q(`${SALES} SELECT EXTRACT(HOUR FROM created_at)::int AS h, COUNT(*) AS orders, SUM(total) AS total FROM s GROUP BY 1`, [a, b]);
    const rows = [];
    for (let h = 0; h < 24; h++) {
      const g = got.find(x => x.h === h);
      const label = (h % 12 || 12) + ':00 ' + (h < 12 ? 'AM' : 'PM');
      rows.push({ hour: h, label, orders: g ? num(g.orders) : 0, total: g ? r2(g.total) : 0, avg: g ? r2(num(g.total) / Math.max(1, num(g.orders))) : 0 });
    }
    return { rows: rows.filter(r => r.orders > 0) };
  };

  reports.gst = async (a, b) => {
    const days = await q(`${SALES} SELECT TO_CHAR(created_at::date, 'YYYY-MM-DD') AS d, COUNT(*) AS orders, SUM(subtotal) AS subtotal, SUM(discount) AS discount, SUM(gst) AS gst, SUM(total) AS total FROM s GROUP BY 1 ORDER BY 1 DESC`, [a, b]);
    const rows = days.map(d => { const net = num(d.subtotal) - num(d.discount); return { d: d.d, orders: num(d.orders), net: r2(net), cgst: r2(num(d.gst) / 2), sgst: r2(num(d.gst) / 2), gst: r2(d.gst), total: r2(d.total) }; });
    const sum = (k) => r2(rows.reduce((t, r) => t + r[k], 0));
    return { rows, totals: { orders: sum('orders'), net: sum('net'), cgst: sum('cgst'), sgst: sum('sgst'), gst: sum('gst'), total: sum('total') } };
  };

  reports.discounts = async (a, b) => {
    const rows = await q(`${SALES} SELECT id, token_no, TO_CHAR(created_at, 'DD Mon HH12:MI AM') AS at, otype AS type, table_no, customer_name, customer_phone, subtotal, discount,
      COALESCE(discount_reason, '') AS reason, COALESCE(coupon_code, '') AS coupon, COALESCE(points_redeemed, 0) AS points, COALESCE(is_complimentary, 0) AS comp, total
      FROM s WHERE COALESCE(discount, 0) > 0 OR COALESCE(is_complimentary, 0) = 1 ORDER BY id DESC`, [a, b]);
    const list = rows.map(r => ({ ...r, subtotal: r2(r.subtotal), discount: r2(r.discount), total: r2(r.total), comp: num(r.comp) === 1, points: num(r.points) }));
    const comp = list.filter(r => r.comp), disc = list.filter(r => !r.comp);
    return { rows: list, totals: { discount_orders: disc.length, discount_amount: r2(disc.reduce((t, r) => t + r.discount, 0)),
      comp_orders: comp.length, comp_value: r2(comp.reduce((t, r) => t + r.discount, 0)), coupon_orders: list.filter(r => r.coupon).length } };
  };

  // Outstanding khata as of now (not limited to the date range) + due given in the selected range
  reports.due = async (a, b) => {
    const DUE_WHERE = `UPPER(o.status) NOT IN ('COMPLETED', 'DISPATCHED', 'VOID', 'MERGED') AND (UPPER(COALESCE(o.payment_mode, '')) = 'DUE' OR UPPER(o.status) = 'DUE_PENDING'
      OR (UPPER(COALESCE(o.payment_mode, '')) LIKE '%PARTIAL%' AND o.total - COALESCE(o.paid_amount, 0) > 0))`;
    const DUE_AMT = `(CASE WHEN o.total - COALESCE(o.paid_amount, 0) > 0 THEN o.total - COALESCE(o.paid_amount, 0) ELSE o.total END)`;
    const orders = await q(`SELECT o.id, o.token_no, TO_CHAR(o.created_at, 'DD Mon HH12:MI AM') AS at, o.customer_name, o.customer_phone, o.total, ${DUE_AMT} AS due,
      GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - o.created_at)) / 86400))::int AS age_days FROM orders o WHERE ${DUE_WHERE} ORDER BY o.id DESC`);
    const byCust = new Map();
    for (const o of orders) {
      const key = String(o.customer_phone || '').trim() || 'WALK-IN';
      const c = byCust.get(key) || { phone: key, name: '', orders: 0, due: 0, oldest: 0 };
      c.name = c.name || o.customer_name || ''; c.orders++; c.due += num(o.due); c.oldest = Math.max(c.oldest, num(o.age_days));
      byCust.set(key, c);
    }
    const given = await q(`${SALES} SELECT COUNT(*) AS orders, COALESCE(SUM(due_amt), 0) AS total FROM s WHERE pm = 'DUE'`, [a, b]);
    return { customers: [...byCust.values()].map(c => ({ ...c, due: r2(c.due) })).sort((x, y) => y.due - x.due),
      orders: orders.map(o => ({ ...o, total: r2(o.total), due: r2(o.due), age_days: num(o.age_days) })),
      outstanding: r2(orders.reduce((t, o) => t + num(o.due), 0)), given_in_range: { orders: num(given[0].orders), total: r2(given[0].total) } };
  };

  reports.voids = async (a, b) => {
    const rows = await q(`SELECT o.id, o.token_no, TO_CHAR(o.created_at, 'DD Mon HH12:MI AM') AS at, ${TYPE} AS type, o.table_no, o.customer_name, o.customer_phone, o.total,
      (SELECT STRING_AGG(x.name || ' x' || x.qty, ', ' ORDER BY x.id) FROM order_items x WHERE x.order_id = o.id AND x.name <> 'Delivery Charge') AS items
      FROM orders o WHERE ${IN_RANGE} AND UPPER(o.status) = 'VOID' ORDER BY o.id DESC`, [a, b]);
    return { rows: rows.map(r => ({ ...r, total: r2(r.total), items: r.items || '' })), totals: { orders: rows.length, value: r2(rows.reduce((t, r) => t + num(r.total), 0)) } };
  };

  // Payment modes corrected from POS > History > Payment (today's orders only); every change is kept in payment_changes
  reports.paychanges = async (a, b) => {
    const rows = await q(`SELECT c.id, c.order_id, o.token_no, o.total, TO_CHAR(o.created_at, 'DD Mon HH12:MI AM') AS order_at, TO_CHAR(c.changed_at, 'DD Mon HH12:MI AM') AS at,
      c.old_mode, c.new_mode, c.old_split, c.new_split FROM payment_changes c LEFT JOIN orders o ON o.id = c.order_id
      WHERE c.changed_at::date BETWEEN ?::date AND ?::date ORDER BY c.id DESC`, [a, b]);
    return { rows: rows.map(r => ({ ...r, total: r2(r.total), old_split: r.old_split || '', new_split: r.new_split || '' })), totals: { changes: rows.length, value: r2(rows.reduce((t, r) => t + num(r.total), 0)) } };
  };

  reports.customers = async (a, b) => {
    const PH = "RIGHT(REGEXP_REPLACE(COALESCE(s.customer_phone, ''), '[^0-9]', '', 'g'), 10)";
    const rows = await q(`${SALES} SELECT ${PH} AS phone, MAX(NULLIF(s.customer_name, '')) AS name, COUNT(*) AS orders, SUM(s.total) AS spent, MIN(s.created_at) AS first_at, MAX(s.created_at) AS last_at,
      COUNT(NULLIF(s.coupon_code, '')) AS coupons, COALESCE(SUM(s.points_redeemed), 0) AS points
      FROM s WHERE LENGTH(${PH}) = 10 GROUP BY ${PH} ORDER BY SUM(s.total) DESC LIMIT 300`, [a, b]);
    // orders each customer placed before the selected range (=> returning customer)
    const prior = rows.length ? await q(`SELECT RIGHT(REGEXP_REPLACE(COALESCE(p.customer_phone, ''), '[^0-9]', '', 'g'), 10) AS phone, COUNT(*) AS n FROM orders p
      WHERE p.created_at::date < ?::date AND UPPER(p.status) IN ('COMPLETED', 'DISPATCHED', 'DUE_PENDING')
        AND RIGHT(REGEXP_REPLACE(COALESCE(p.customer_phone, ''), '[^0-9]', '', 'g'), 10) = ANY(?::text[]) GROUP BY 1`, [a, rows.map(r => r.phone)]) : [];
    const priorBy = new Map(prior.map(p => [p.phone, num(p.n)]));
    rows.forEach(r => { r.prior = priorBy.get(r.phone) || 0; });
    const anon = await q(`${SALES} SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS total FROM s WHERE LENGTH(RIGHT(REGEXP_REPLACE(COALESCE(customer_phone, ''), '[^0-9]', '', 'g'), 10)) < 10`, [a, b]);
    const list = rows.map(r => ({ phone: r.phone, name: r.name || '', orders: num(r.orders), spent: r2(r.spent), avg: r2(num(r.spent) / Math.max(1, num(r.orders))),
      first_at: r.first_at, last_at: r.last_at, coupons: num(r.coupons), points: num(r.points), repeat: num(r.orders) > 1 || num(r.prior) > 0 }));
    const rep = list.filter(c => c.repeat);
    return { rows: list, totals: { customers: list.length, repeat: rep.length, new_customers: list.length - rep.length, repeat_spend: r2(rep.reduce((t, c) => t + c.spent, 0)),
      total_spend: r2(list.reduce((t, c) => t + c.spent, 0)), no_phone_orders: num(anon[0].orders), no_phone_spend: r2(anon[0].total) } };
  };

  // Kitchen time = accepted (or placed) -> marked ready on KDS
  reports.kitchen = async (a, b) => {
    const BASE = `FROM orders o WHERE ${IN_RANGE} AND UPPER(o.status) NOT IN ('VOID', 'MERGED') AND o.ready_at IS NOT NULL AND o.ready_at >= COALESCE(o.accepted_at, o.created_at)`;
    const MIN = 'EXTRACT(EPOCH FROM (o.ready_at - COALESCE(o.accepted_at, o.created_at))) / 60';
    const sum = (await q(`SELECT COUNT(*) AS n, AVG(${MIN}) AS avg, PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY ${MIN}) AS median, MAX(${MIN}) AS max,
      COUNT(CASE WHEN ${MIN} > 10 THEN 1 END) AS slow ${BASE}`, [a, b]))[0];
    const byType = await q(`SELECT ${TYPE} AS type, COUNT(*) AS n, AVG(${MIN}) AS avg, MAX(${MIN}) AS max ${BASE} GROUP BY 1 ORDER BY 2 DESC`, [a, b]);
    const byDay = await q(`SELECT TO_CHAR(o.created_at::date, 'YYYY-MM-DD') AS d, COUNT(*) AS n, AVG(${MIN}) AS avg, MAX(${MIN}) AS max ${BASE} GROUP BY 1 ORDER BY 1 DESC`, [a, b]);
    const slowest = await q(`SELECT o.id, o.token_no, TO_CHAR(o.created_at, 'DD Mon HH12:MI AM') AS at, ${TYPE} AS type, o.table_no, ${MIN} AS minutes,
      (SELECT STRING_AGG(x.name || ' x' || x.qty, ', ' ORDER BY x.id) FROM order_items x WHERE x.order_id = o.id AND x.name <> 'Delivery Charge') AS items ${BASE} ORDER BY ${MIN} DESC LIMIT 20`, [a, b]);
    const n = num(sum.n);
    return { summary: { orders: n, avg: r2(sum.avg), median: r2(sum.median), max: r2(sum.max), slow: num(sum.slow), slow_pct: n ? r2(num(sum.slow) * 100 / n) : 0 },
      byType: byType.map(r => ({ type: r.type, orders: num(r.n), avg: r2(r.avg), max: r2(r.max) })), byDay: byDay.map(r => ({ d: r.d, orders: num(r.n), avg: r2(r.avg), max: r2(r.max) })),
      slowest: slowest.map(r => ({ ...r, minutes: r2(r.minutes), items: r.items || '' })) };
  };

  app.get('/api/reports/v2/:name', async (req, res) => {
    const fn = reports[req.params.name];
    if (!fn) return res.status(404).json({ error: 'Report nahi mili' });
    const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
    const a = DATE_RE.test(req.query.startDate || '') ? req.query.startDate : today;
    const b = DATE_RE.test(req.query.endDate || '') ? req.query.endDate : today;
    if (a > b) return res.status(400).json({ error: 'From date, To date se pehle honi chahiye' });
    try { res.json(await fn(a, b)); }
    catch (e) { console.error(`[REPORT ${req.params.name}]`, e.message); res.status(500).json({ error: 'Report load nahi hui: ' + e.message }); }
  });
}

module.exports = { register };
