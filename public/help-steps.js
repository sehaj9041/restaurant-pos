// Help bot: "what do I do now?" for every step after the cart (checkout, number / OTP, offers, payment, done), on order.html, table-order.html and kiosk.html.
// It reads which screen is open and explains it in a few words; the page's own buttons still do the work (OTP, address, payment, placing the order).
(function () {
  var HB = window.HelpBot, HO = window.HelpOrder; if (!HB || !HO) return;
  var G = HB.G, esc = HB.esc;
  var KIOSK = HO.KIOSK, TABLE = HO.TABLE;
  var vis = function (id) { var el = document.getElementById(id); return !!el && !el.classList.contains('hidden'); };
  var chip = function (label, fn) { return { label: label, fn: fn }; };
  var catChips = function () { return HO.cats().map(function (c) { return chip(c, function () { HO.showCat(c); }); }); };
  var cartChips = function () { return [chip('✅ Checkout karein', HO.checkout), chip('📋 Menu dekho', HO.showCats)]; };

  // which screen is the customer on? -> { key, text, chips }
  function current() {
    var n = HO.cartQty(), cartLine = n + ' item' + (n === 1 ? '' : 's') + ' • ' + HO.cartTotalText().split('• ')[1];
    var menuStep = n ? { key: 'menu-cart', text: 'Aapke cart me <b>' + esc(cartLine) + '</b> hai. Aur kuch chahiye to batayein, ya pura ho gaya to <b>Checkout</b> karein.', chips: cartChips() }
                     : { key: 'menu-empty', text: 'Menu se item chuniye (item par tap karein) ya mujhe bolein, jaise <i>"2 aloo tikki burger"</i>.', chips: catChips() };
    if (KIOSK) {
      if (vis('idleScreensaver') || vis('modeSelectionScreen')) return HO.landing();
      if (vis('tokenSuccessModal')) return { key: 'done', text: '✅ Order ho gaya! Apna <b>token aur receipt</b> le lein, aur jab token number bulaya jaye counter se order le jayein.' };
      if (vis('upiQrModal')) return { key: 'upi', text: 'Apne phone ke <b>kisi bhi UPI app</b> se ye QR scan karke pay karein. Payment hote hi order apne aap place ho jayega. Mat hatiye jab tak ho na jaye.' };
      if (vis('paymentModal')) return { key: 'payment', text: 'Payment ka tarika chuniye:<br>• <b>Pay online here</b>: QR scan karke UPI se abhi pay karein.<br>• <b>Pay at Counter</b>: cash ya card se counter par pay karein.<br>Badalna ho to <b>Back</b> dabayein.' };
      if (vis('pointsModal')) return { key: 'points', text: '⭐ Loyalty points use karne hain? App me <b>Profile → Show redeem code</b> se 6-digit code lekar yahan daalein aur <b>Apply</b> dabayein. Nahi use karna to <b>Skip</b>.' };
      if (vis('stampShortModal')) return { key: 'stamp', text: '🎁 Aapka bill stamp ke liye thoda kam hai. <b>Order More</b> se kuch aur add karein taaki stamp mile, ya <b>Skip</b> karke aage badhein.' };
      if (vis('phoneModal')) return { key: 'phone', text: 'Apna <b>mobile number</b> daalkar <b>Next</b> dabayein.' + (G('kioskEbill') ? ' Aapka bill isi number par WhatsApp se aayega.' : ' Isse stamp card aur loyalty points ka fayda milta hai.') };
      if (vis('trayReviewModal')) return { key: 'tray', text: 'Apna order check karein. <b>+ / −</b> se quantity badlein, <b>Order More</b> se aur add karein, aur sab theek ho to <b>Complete Order</b> dabayein.' };
      return menuStep;
    }
    if (TABLE) {
      if (vis('orderPage')) return { key: 'placed', text: '✅ Order place ho gaya! Status <b>Ready</b> hone par apna <b>token number</b> batakar counter se order le jayein. <b>View bill & pay</b> se payment bhi kar sakte hain. Page khula rakhein, status apne aap update hoga.', chips: ['Order status'] };
      if (vis('sheetBack')) return document.getElementById('placeBtn')
        ? { key: 'place', text: 'Apna <b>naam aur phone</b> daalein (status aur bill isi par aata hai), phir <b>🚀 Place Order</b> dabayein. GST final bill me judega, aur payment order ke baad milta hai.', chips: ['OTP nahi aaya', 'Stamp card', 'Coupon / offer'] }
        : { key: 'sheet', text: 'Ye screen poori karein (size ya add-ons chunkar <b>Add</b> dabayein). Phir cart se order place hoga.' };
      return menuStep;
    }
    // website
    if (vis('trackPage')) return { key: 'track', text: 'Order ka status yahan <b>har 5 second</b> me apne aap update hota hai. Is page ko khula rakhein.', chips: ['Order status'] };
    if (vis('successPage')) return { key: 'success', text: '✅ Order place ho gaya! <b>Track Order</b> dabake status dekhein. Restaurant accept karega to turant dikhega.', chips: ['Order status'] };
    if (vis('addressPage')) return { key: 'address', text: 'Is screen par:<br>1. <b>Takeaway ya Delivery</b> chuniye.<br>2. Delivery ho to <b>location</b> (Use my location) ya <b>full address + pincode</b> bharein.<br>3. <b>Payment</b> chuniye: Cash on Delivery ya Pay Online (UPI / Card).<br>4. Phir <b>🚀 Place Order</b> dabayein.', chips: ['Delivery area', 'Payment problem', 'Coupon / offer'] };
    if (vis('checkoutModal')) return { key: 'review', text: 'Review karke order place karein:<br>1. Maange to <b>WhatsApp OTP</b> se number verify karein.<br>2. Coupon / points / stamp ka FREE item ho to chun lein.<br>3. Total dekhkar <b>🚀 Place Order</b> dabayein.', chips: ['OTP nahi aaya', 'Coupon / offer', 'Stamp card', 'Payment problem'] };
    if (document.getElementById('landing') && !document.getElementById('landing').classList.contains('hidden')) return HO.landing();
    return menuStep;
  }

  var lastKey = '';
  // shown when the bot is opened on a different step than the last time it spoke
  function hint() {
    var c = current();
    if (!c) return null;
    var key = c.key || 'start';
    if (key === lastKey) return null;
    lastKey = key;
    return key === 'start' || key === 'menu-empty' ? null : c; // the greeting already covers the start / empty-menu case
  }
  function guide() { var c = current() || { text: 'Menu se item chuniye 🙂' }; lastKey = c.key || lastKey; return { text: c.text, chips: c.chips && c.chips.length ? c.chips : undefined }; }
  // ---- coach cloud: a small blue cloud next to the Help button that stays from the first item until the order is placed and always shows the step the customer is on + the steps still to come ----
  var FLOW = KIOSK ? ['Item chuniye', 'Size / add-ons chuniye', 'Order check karein', 'Mobile number daalein', 'Offers (optional)', 'Payment karein', 'Token & receipt lein']
    : TABLE ? ['Item chuniye', 'Size / add-ons chuniye', 'Cart kholein', 'Naam & phone daalein', 'Place Order dabayein']
    : ['Item chuniye', 'Size / add-ons chuniye', 'Checkout kholein', 'OTP / login & offers', 'Address & payment', 'Place Order dabayein'];
  var sheetHas = function (t) { var b = document.getElementById('sheetBody'); return !!b && (b.textContent || '').indexOf(t) >= 0; };
  // -> { i: index in FLOW, text } or null (nothing in progress / order placed)
  function coachState(act) {
    var n = HO.cartQty(), none = act ? { i: 0, text: 'Menu se item chuniye (item par tap karein) ya bot ko bolein.' } : null; // cart still empty but the customer asked for help: step 1
    if (KIOSK) {
      if (vis('idleScreensaver') || vis('modeSelectionScreen') || vis('tokenSuccessModal')) return null;
      if (vis('upiQrModal')) return { i: 5, text: 'Phone ke kisi UPI app se QR scan karke pay karein. Payment hote hi order place ho jayega.' };
      if (vis('paymentModal')) return { i: 5, text: '<b>Pay online here</b> (QR) ya <b>Pay at Counter</b> chuniye.' };
      if (vis('pointsModal') || vis('stampShortModal')) return { i: 4, text: 'Points / free item use karna ho to chuniye, nahi to <b>Skip</b> dabayein.' };
      if (vis('phoneModal')) return { i: 3, text: 'Mobile number daalkar <b>Next</b> dabayein.' };
      if (vis('trayReviewModal')) return { i: 2, text: 'Order check karke <b>Complete Order</b> dabayein (aur chahiye to <b>Order More</b>).' };
      if (vis('mealChoiceModal')) return { i: 1, text: '<b>Single</b> ya <b>Meal</b> chuniye: tile par tap karein.' };
      if (vis('customizerModal')) return { i: 1, text: 'Size / add-ons chuniye aur <b>Next</b> / <b>Add</b> dabayein.' };
      if (vis('upsellModal')) return { i: 1, text: 'Ye suggestion chahiye to chuniye, nahi to aage badhein.' };
      return n ? { i: 0, text: 'Aur item chuniye, ya <b>View My Order</b> dabayein.' } : none;
    }
    if (TABLE) {
      if (vis('orderPage')) return null;
      if (vis('sheetBack')) {
        if (document.getElementById('placeBtn')) return { i: 3, text: 'Naam aur phone daalein, phir <b>🚀 Place Order</b> dabayein.' };
        if (sheetHas('Single ya meal')) return { i: 1, text: '<b>Single</b> ya <b>Meal</b> chuniye.' };
        if (sheetHas('Select Size')) return { i: 1, text: 'Size chuniye.' };
        return { i: 1, text: 'Add-ons chuniye aur <b>Next</b> / <b>Add</b> dabayein.' };
      }
      return n ? { i: 2, text: 'Aur item chuniye, ya neeche wale bar se <b>cart kholein</b>.' } : none;
    }
    if (vis('trackPage') || vis('successPage') || vis('landing')) return null;
    if (vis('addressPage')) return { i: 4, text: 'Takeaway / Delivery chuniye, address (ya location) bharein, payment chuniye, phir <b>🚀 Place Order</b>.' };
    if (vis('checkoutModal')) return { i: 3, text: 'Maange to <b>WhatsApp OTP</b> se verify karein, offer chuniye, phir aage badhein.' };
    if (vis('onlineMealModal')) return { i: 1, text: '<b>Single</b> ya <b>Meal</b> chuniye.' };
    if (vis('onlineVariationModal')) return { i: 1, text: 'Size chuniye.' };
    if (vis('onlineAddonModal')) return { i: 1, text: 'Add-ons chuniye aur <b>Next</b> / <b>Add</b> dabayein.' };
    if (vis('onlineSuggestModal')) return { i: 1, text: 'Suggestion chahiye to chuniye, nahi to aage badhein.' };
    return n ? { i: 2, text: 'Aur item chuniye, ya neeche cart bar se <b>Checkout</b> dabayein.' } : none;
  }
  function coachHtml(st) {
    var rows = FLOW.map(function (t, k) { return k < st.i ? '<div class="hbc-d">✓ ' + t + '</div>' : k === st.i ? '<div class="hbc-c">▶ ' + t + '</div>' : '<div>' + (k + 1) + '. ' + t + '</div>'; }).join('');
    return '<button type="button" class="hbc-x" aria-label="Band karein">✕</button><div class="hbc-h">Step ' + (st.i + 1) + ' / ' + FLOW.length + '</div><div class="hbc-t">' + st.text + '</div><div class="hbc-l">' + rows + '</div>';
  }
  // the cloud only appears once the customer has pressed Help; it then stays until the order is placed (or the kiosk resets for the next customer)
  var activated = false;
  var orderDone = function () { return KIOSK ? vis('tokenSuccessModal') : TABLE ? vis('orderPage') : (vis('trackPage') || vis('successPage')); };
  function coachInit() {
    var host = (KIOSK && document.getElementById('kioskFrameContainer')) || document.body, cloud = document.createElement('div'), st0 = document.createElement('style'), dismissed = false, shown = '';
    cloud.id = 'hbCoach'; cloud.className = KIOSK ? 'hbc-k hbc-up' : ''; cloud.style.display = 'none';
    var pos = null, KEY = 'vf_hb_coach_pos'; // pos = where the customer dragged it (left / top inside the screen); null = default corner
    if (!KIOSK) { try { pos = JSON.parse(sessionStorage.getItem(KEY) || 'null'); } catch (e) {} }
    st0.textContent = '#hbCoach{position:absolute;z-index:56;width:250px;background:#2563eb;color:#fff;border-radius:16px;padding:10px 12px;font:600 12px/1.35 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.3)}' +
      '#hbCoach{touch-action:none;cursor:grab;user-select:none;-webkit-user-select:none}#hbCoach:not(.hbc-k){position:fixed}#hbCoach.hbc-k{width:340px;font-size:17px;padding:14px 16px;border-radius:20px}' +
      '#hbCoach:after{content:"";position:absolute;right:22px;border:8px solid transparent}#hbCoach.hbc-dn:after{bottom:-15px;border-top-color:#2563eb}#hbCoach.hbc-up:after{top:-15px;border-bottom-color:#2563eb}' +
      '.hbc-h{font-size:10px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;opacity:.8}.hbc-k .hbc-h{font-size:13px}.hbc-t{font-size:13px;font-weight:700;margin:2px 0 6px;padding-right:16px}.hbc-k .hbc-t{font-size:19px}' +
      '.hbc-l{font-size:11px;opacity:.9;border-top:1px solid rgba(255,255,255,.3);padding-top:5px}.hbc-k .hbc-l{font-size:15px}.hbc-d{opacity:.6}.hbc-c{font-weight:800;background:rgba(255,255,255,.2);border-radius:6px;padding:0 4px}' +
      '.hbc-x{position:absolute;top:4px;right:8px;background:none;border:0;color:#fff;font-size:15px;line-height:1}';
    document.head.appendChild(st0); host.appendChild(cloud);
    var bounds = function () { if (KIOSK) { var f = host.getBoundingClientRect(); return { w: f.width, h: f.height, l: f.left, t: f.top }; } return { w: document.documentElement.clientWidth, h: window.innerHeight, l: 0, t: 0 }; };
    var clamp = function (x, y) { var bd = bounds(); return { left: Math.max(0, Math.min(bd.w - cloud.offsetWidth, x)), top: Math.max(0, Math.min(bd.h - cloud.offsetHeight, y)) }; };
    var drag = null;
    cloud.addEventListener('click', function (e) { if (e.target.classList.contains('hbc-x')) { dismissed = true; cloud.style.display = 'none'; } });
    cloud.addEventListener('pointerdown', function (e) {
      if (e.target.classList.contains('hbc-x')) return;
      var r0 = cloud.getBoundingClientRect(), bd = bounds();
      drag = { sx: e.clientX, sy: e.clientY, ox: r0.left - bd.l, oy: r0.top - bd.t, moved: false };
      try { cloud.setPointerCapture(e.pointerId); } catch (er) {}
    });
    cloud.addEventListener('pointermove', function (e) {
      if (!drag) return;
      if (!drag.moved && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 8) return;
      drag.moved = true; pos = clamp(drag.ox + e.clientX - drag.sx, drag.oy + e.clientY - drag.sy); // the finger moves it anywhere on the screen
      cloud.classList.remove('hbc-up', 'hbc-dn'); cloud.style.cssText += ';left:' + pos.left + 'px;top:' + pos.top + 'px;right:auto;bottom:auto';
    });
    cloud.addEventListener('pointerup', function () {
      var d = drag; drag = null; if (!d) return;
      if (d.moved) { if (!KIOSK) { try { sessionStorage.setItem(KEY, JSON.stringify(pos)); } catch (e) {} } } else HB.open(); // a plain tap opens the bot
    });
    cloud.addEventListener('pointercancel', function () { drag = null; });
    setInterval(function () {
      var bub = document.getElementById('hbBubble'), panel = document.getElementById('hbPanel'), st = null;
      if (orderDone()) activated = false;
      try { st = activated ? coachState(true) : null; } catch (e) {}
      if (!st) { dismissed = false; if (KIOSK) pos = null; } // a new order (new kiosk customer) starts clean
      if (!st || dismissed || !bub || bub.hasAttribute('data-blocked') || (panel && panel.classList.contains('hb-open'))) { cloud.style.display = 'none'; return; }
      var html = coachHtml(st); if (html !== shown) { cloud.innerHTML = html; shown = html; }
      cloud.style.display = '';
      if (drag && drag.moved) return;
      if (pos) { var c = clamp(pos.left, pos.top); cloud.style.left = c.left + 'px'; cloud.style.top = c.top + 'px'; cloud.style.right = 'auto'; cloud.style.bottom = 'auto'; return; }
      if (KIOSK) { cloud.classList.add('hbc-up'); var b = bub.getBoundingClientRect(), f = host.getBoundingClientRect(); cloud.style.top = (b.bottom - f.top + 12) + 'px'; cloud.style.right = (f.right - b.right) + 'px'; cloud.style.bottom = 'auto'; cloud.style.left = 'auto'; }
      else { cloud.style.top = '4.5rem'; cloud.style.right = '8px'; cloud.style.bottom = 'auto'; cloud.style.left = 'auto'; } // website / table: top-right, below the header
    }, 500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', coachInit); else coachInit();
  window.HelpSteps = { coachState: coachState, current: current, hint: hint, guide: guide, reset: function () { lastKey = ''; activated = false; }, activate: function () { activated = true; } };
})();
