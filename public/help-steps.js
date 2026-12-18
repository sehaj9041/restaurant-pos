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
  window.HelpSteps = { current: current, hint: hint, guide: guide, reset: function () { lastKey = ''; } };
})();
