// E-bill on WhatsApp: one template message with the bill summary and two buttons ("View E-Bill" and "Rate Us").
//   /b/<id>-<sig>  public bill page (signed, no login)      /f/<id>-<sig>  redirects to the order's signed feedback page
//   POST /api/orders/:id/whatsapp-bill  staff button on the POS (History)
// Env: WHATSAPP_TOKEN + WHATSAPP_PHONE_ID (same as the OTP), WHATSAPP_BILL_TEMPLATE (approved template name), WHATSAPP_BILL_LANG (default en).
// Template (Utility): body "{{1}}" name, "{{2}}" token, "{{3}}" amount; URL button 1 = https://<site>/b/{{1}}, URL button 2 = https://<site>/f/{{1}}.
// Settings > WhatsApp Bill + Feedback: "auto" = paid website / table-QR / kiosk orders are sent by themselves once (orders.wa_bill_at remembers it);
// "kiosk" = the kiosk does not print a bill, it sends the e-bill (kiosk.html skips the print when the customer gave a number).
const crypto = require('crypto');

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rs = (n) => '₹' + (Math.round((Number(n) || 0) * 100) / 100).toFixed(2).replace(/\.00$/, '');
const validPhone = (p) => /^[6-9]\d{9}$/.test(String(p || '').replace(/\D/g, '').slice(-10));

function register(app, { dbAllAsync, getSettingsConfig, saveSettingsConfig, feedbackInfo, stampStatusAll }) {
  dbAllAsync('ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_bill_at TIMESTAMP', []).catch(() => {});

  async function secret() {
    const cfg = await getSettingsConfig();
    if (cfg.feedback_secret) return cfg.feedback_secret;
    const s = crypto.randomBytes(24).toString('hex');
    await saveSettingsConfig({ feedback_secret: s });
    return s;
  }
  const sig = (sec, id) => crypto.createHmac('sha256', sec).update('bill:' + id).digest('hex').slice(0, 20);
  const codeFor = async (id) => id + '-' + sig(await secret(), id);
  async function idFromCode(code) {
    const m = /^(\d{1,9})-([0-9a-f]{20})$/.exec(String(code || ''));
    if (!m) return 0;
    const want = sig(await secret(), Number(m[1]));
    return want.length === m[2].length && crypto.timingSafeEqual(Buffer.from(want), Buffer.from(m[2])) ? Number(m[1]) : 0;
  }

  async function sendBill(orderId, { auto } = {}) {
    const token = process.env.WHATSAPP_TOKEN, phoneId = process.env.WHATSAPP_PHONE_ID, tpl = process.env.WHATSAPP_BILL_TEMPLATE;
    if (!token || !phoneId || !tpl) { const e = new Error('WhatsApp bill configure nahi hai (WHATSAPP_BILL_TEMPLATE)'); e.userFacing = true; throw e; }
    const o = (await dbAllAsync('SELECT id, token_no, customer_name, customer_phone, total, status, wa_bill_at FROM orders WHERE id = ?', [orderId]))[0];
    if (!o) { const e = new Error('Order nahi mila'); e.userFacing = true; throw e; }
    if (String(o.status || '').toUpperCase() === 'VOID') { const e = new Error('Cancelled order ka bill nahi bhej sakte'); e.userFacing = true; throw e; }
    if (!validPhone(o.customer_phone)) { const e = new Error('Is order me customer ka sahi 10-digit number nahi hai'); e.userFacing = true; throw e; }
    if (auto && o.wa_bill_at) return false;
    const code = await codeFor(orderId), phone = String(o.customer_phone).replace(/\D/g, '').slice(-10);
    // kiosk / counter / website guests have placeholder names ("Self Kiosk Guest", "Walk-in", "Online Guest"): greet them as "Hi there" instead of "Hi Self"
    const raw = String(o.customer_name || '').trim();
    const name = !raw || /^(self|walk[\s-]?in|online|guest|customer|kiosk|table)\b/i.test(raw) || /\bguest\b/i.test(raw) ? 'there' : raw.split(/\s+/)[0];
    const r = await fetch(`https://graph.facebook.com/v25.0/${phoneId}/messages`, {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: '91' + phone, type: 'template', template: { name: tpl, language: { code: process.env.WHATSAPP_BILL_LANG || 'en' }, components: [
        { type: 'body', parameters: [name, String(o.token_no || o.id), String(Math.round(Number(o.total) || 0))].map(t => ({ type: 'text', text: t.slice(0, 60) })) },
        { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: code }] },
        { type: 'button', sub_type: 'url', index: '1', parameters: [{ type: 'text', text: code }] }
      ] } })
    });
    if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error('WhatsApp API ' + r.status + ' ' + t.slice(0, 300)); }
    await dbAllAsync('UPDATE orders SET wa_bill_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING id', [orderId]).catch(() => {});
    return true;
  }
  // called by server.js for paid website / kiosk orders; never throws, never sends twice
  app.locals.waBillAuto = async (orderId) => {
    try {
      const wb = (await getSettingsConfig()).whatsapp_bill || {};
      if (!(wb.auto || wb.kiosk) || !process.env.WHATSAPP_BILL_TEMPLATE) return;
      const o = (await dbAllAsync('SELECT total, paid_amount, source FROM orders WHERE id = ?', [orderId]))[0];
      if (!o || !(Number(o.total) > 0) || Number(o.paid_amount) < Number(o.total)) return;
      // auto = paid website / table-QR / kiosk orders; kiosk = the kiosk sends only an e-bill (no print), so kiosk orders always get one. Counter (POS) orders are never sent by themselves.
      const src = String(o.source || '').toUpperCase();
      if (!((wb.auto && ['ONLINE', 'TABLE_QR', 'KIOSK'].includes(src)) || (wb.kiosk && src === 'KIOSK'))) return;
      if (await sendBill(orderId, { auto: true })) console.log(`[WA BILL] order #${orderId} sent`);
    } catch (e) { console.error('[WA BILL] auto send failed for #' + orderId + ':', e.message); }
  };

  app.post('/api/orders/:id/whatsapp-bill', async (req, res) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Order galat hai' });
      const sent = await sendBill(id, { auto: !!(req.body && req.body.if_not_sent) });   // if_not_sent: the POS asks again for the same order (settle after place): no second message
      res.json({ success: true, skipped: sent === false });
    } catch (e) {
      console.error('[WA BILL]', e.message);
      res.status(e.userFacing ? 400 : 500).json({ error: e.userFacing ? e.message : 'WhatsApp pe bill nahi gaya: ' + e.message });
    }
  });

  app.get('/f/:code', async (req, res) => {
    try {
      const id = await idFromCode(req.params.code);
      if (!id) return res.status(404).send('Link sahi nahi hai');
      const fb = await feedbackInfo(id);
      console.log(`[WA CLICK] Rate Us order #${id}${fb.done ? ' (feedback already given)' : ''}`);   // how many customers press the button (compare with the feedback list)
      res.redirect(fb.url);
    } catch (e) { res.status(500).send('Dobara try karein'); }
  });

  app.get('/b/:code', async (req, res) => {
    try {
      const id = await idFromCode(req.params.code);
      if (!id) return res.status(404).type('text').send('Bill ka link sahi nahi hai');
      const o = (await dbAllAsync(`SELECT id, token_no, order_type, table_no, customer_name, subtotal, discount, gst, total, payment_mode, paid_amount, status, delivery_address, customer_phone, source,
        TO_CHAR(created_at, 'DD Mon YYYY, HH12:MI AM') AS at FROM orders WHERE id = ?`, [id]))[0];
      if (!o) return res.status(404).type('text').send('Order nahi mila');
      console.log(`[WA CLICK] E-Bill order #${id}`);
      const items = await dbAllAsync("SELECT name, qty, price FROM order_items WHERE order_id = ? ORDER BY id", [id]);
      const st = (await dbAllAsync('SELECT restaurant_name, tagline, address, phone, gstin FROM settings WHERE id = 1', []))[0] || {};
      const delivery = items.filter(i => i.name === 'Delivery Charge').reduce((t, i) => t + Number(i.price) * Number(i.qty), 0);
      const rows = items.filter(i => i.name !== 'Delivery Charge').map(i => /\s\(Included\)$/i.test(i.name)
        ? `<tr class="inc"><td colspan="3">+ ${Number(i.qty) > 1 ? esc(i.qty) + '× ' : ''}${esc(String(i.name).replace(/\s\(Included\)$/i, ''))} <span>Included</span></td></tr>`
        : `<tr><td>${esc(i.name)}</td><td class="c">${esc(i.qty)}</td><td class="r">${rs(Number(i.price) * Number(i.qty))}</td></tr>`).join('');
      const mode = String(o.payment_mode || '').toUpperCase();
      const paid = Number(o.paid_amount) >= Number(o.total) && Number(o.total) > 0;
      const void_ = String(o.status || '').toUpperCase() === 'VOID';
      const modeText = void_ ? 'CANCELLED' : mode === 'RAZORPAY' ? 'Paid online' : mode === 'DUE' ? 'Due (khata)' : paid ? 'Paid' + (['CASH', 'UPI', 'CARD'].includes(mode) ? ' • ' + mode : '') : 'Payment baaki';
      const feedback = esc('/f/' + (await codeFor(id)));
      const logo = ((await getSettingsConfig()).receipt || {}).logo;
      // stamp card: same rule as the printed bill (counter orders / no phone = no stamp line)
      const card = (st, name) => {
        if (!st || !st.enabled) return '';
        const n = Math.max(1, Number(st.orders_needed) || 1), p = Math.min(n, Number(st.progress) || 0);
        const msg = st.available > 0 ? '🎁 FREE item available! Agle order par redeem karein' : (n - p) + ' stamp aur, phir FREE item';
        return `<div class="stamp"><b>${name}</b><div class="dots">${'●'.repeat(p)}${'○'.repeat(n - p)}</div><div class="sm">${p} / ${n} • ${esc(msg)}</div></div>`;
      };
      let stampHtml = '';
      const ph = String(o.customer_phone || '').replace(/\D/g, '').slice(-10);
      if (o.source && ph.length === 10 && !void_ && stampStatusAll) {
        const sa = await stampStatusAll(ph, id).catch(() => null);
        if (sa) stampHtml = sa.premium && sa.normal ? card(sa.normal, '🍽 Stamp card') + card(sa.premium, '👑 Premium stamp card') : card(sa, sa.card === 2 ? '👑 Premium stamp card' : '🍽 Stamp card');
      }
      res.set('Cache-Control', 'no-store').type('html').send(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>E-Bill #${esc(o.token_no || o.id)} - ${esc(st.restaurant_name || 'Vishal Foodiez')}</title>
<style>*{box-sizing:border-box}body{margin:0;background:#f4f4f4;font-family:system-ui,-apple-system,Segoe UI,Arial,sans-serif;color:#292929}
.card{max-width:420px;margin:14px auto;background:#fff;border-radius:16px;padding:18px;box-shadow:0 1px 6px rgba(0,0,0,.1)}
h1{margin:0;font-size:20px;text-align:center}.sub{text-align:center;color:#666;font-size:12px;margin-top:2px}
.tok{border:2px solid #292929;border-radius:10px;text-align:center;font-weight:900;font-size:26px;padding:6px;margin:12px 0}
.meta{font-size:12px;color:#555;display:flex;justify-content:space-between;gap:8px;margin:2px 0}
table{width:100%;border-collapse:collapse;margin:10px 0;font-size:14px}th{font-size:11px;color:#888;text-align:left;border-bottom:1px dashed #bbb;padding:4px 0}
td{padding:5px 0;vertical-align:top}.c{text-align:center;width:36px}.r{text-align:right;white-space:nowrap}th.c{text-align:center}th.r{text-align:right}
.inc td{padding:0 0 4px 12px;font-size:12px;color:#555}.inc span{font-size:10px;font-weight:700;color:#047857;background:#ecfdf5;border:1px solid #a7f3d0;border-radius:4px;padding:0 4px}
.tot{border-top:1px dashed #bbb;margin-top:6px;padding-top:6px}.line{display:flex;justify-content:space-between;font-size:14px;padding:2px 0}
.grand{font-size:18px;font-weight:900;border-top:2px solid #292929;margin-top:6px;padding-top:8px}.pay{text-align:center;font-weight:700;margin:12px 0 4px}
.btn{display:block;text-align:center;background:#FFBC0D;color:#292929;font-weight:800;text-decoration:none;border-radius:12px;padding:12px;margin-top:14px}
.logo{display:block;max-width:150px;max-height:80px;margin:0 auto 8px;object-fit:contain}.stamp{border:1px dashed #bbb;border-radius:10px;padding:8px;margin:8px 0;text-align:center;font-size:13px}.dots{font-size:20px;letter-spacing:3px;margin:2px 0}.sm{font-size:11px;color:#555}
.app{border:1.5px dashed #FFBC0D;background:#FFF9E5;border-radius:12px;padding:10px;margin-top:14px;text-align:center;font-size:13px}.app b{display:block;font-size:14px}.app span{display:block;color:#666;font-size:12px;margin:3px 0 8px}.badges{display:flex;justify-content:center;align-items:center;gap:8px}.badges img{height:40px;width:auto;display:block}.badges a:last-child img{height:58px;margin:-9px 0}
.void{background:#fee2e2;color:#991b1b;text-align:center;font-weight:800;border-radius:8px;padding:6px;margin-bottom:8px}</style></head><body><div class="card">
${void_ ? '<div class="void">Ye order cancel ho chuka hai</div>' : ''}
${logo ? `<img class="logo" src="${esc(logo)}" alt="">` : ''}<h1>${esc(st.restaurant_name || 'Vishal Foodiez')}</h1><div class="sub">${esc(st.tagline || '')}</div>
<div class="sub">${esc(st.address || '')}${st.phone ? ' • ' + esc(st.phone) : ''}${st.gstin ? '<br>GSTIN: ' + esc(st.gstin) : ''}</div>
<div class="tok">Token ${esc(String(o.token_no || o.id).padStart(3, '0'))}</div>
${stampHtml}
<div class="meta"><span>Order #${esc(o.id)}</span><span>${esc(o.at || '')}</span></div>
<div class="meta"><span>${esc(o.order_type || '')}${o.table_no && !/^(takeaway|delivery|WEB-)/i.test(o.table_no) ? ' • ' + esc(o.table_no) : ''}</span><span>${esc(o.customer_name || '')}</span></div>
<table><thead><tr><th>Item</th><th class="c">Qty</th><th class="r">Amount</th></tr></thead><tbody>${rows}</tbody></table>
<div class="tot"><div class="line"><span>Subtotal</span><span>${rs(o.subtotal)}</span></div>
${Number(o.discount) > 0 ? `<div class="line"><span>Discount</span><span>-${rs(o.discount)}</span></div>` : ''}
${delivery > 0 ? `<div class="line"><span>Delivery charge</span><span>${rs(delivery)}</span></div>` : ''}
<div class="line"><span>GST</span><span>${rs(o.gst)}</span></div>
<div class="line grand"><span>Total</span><span>${rs(o.total)}</span></div></div>
<div class="pay">${esc(modeText)}</div>
<a class="btn" href="${feedback}">⭐ Hamein rate karein</a>
${void_ ? '' : `<div class="app"><b>📱 Vishal Foodiez app download karein</b><span>Order ki live tracking, offers aur stamps ke alerts seedha aapke phone par</span>
<div class="badges"><a href="https://apps.apple.com/in/app/vishal-foodiez/id6822999854"><img src="/img/badge-appstore.svg" alt="App Store"></a><a href="https://play.google.com/store/apps/details?id=in.vishalfoodiez.app&pcampaignid=web_share"><img src="/img/badge-googleplay.png" alt="Google Play"></a></div></div>`}
<div class="sub" style="margin-top:12px">Dhanyavaad! Phir aaiyega 🙏</div></div></body></html>`);
    } catch (e) {
      console.error('[BILL PAGE]', e.message);
      res.status(500).type('text').send('Bill abhi nahi khul paaya. Dobara try karein.');
    }
  });
}

module.exports = { register };
