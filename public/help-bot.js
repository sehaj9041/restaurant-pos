// Help bot for order.html (website ordering). No AI / no API: keyword matching + live data from the page and the server.
// Used on order.html and table-order.html. Reads the page's globals when they exist (storeCfg, storeOpen, storeMsg, deliveryPins, stampGen, openLandingLogin, openOrders; table page: trackCards, STATE_TEXT).
(function () {
  var esc = function (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var G = function (name) { try { return (0, eval)(name); } catch (e) { return undefined; } }; // page-level `let` variables are not on window
  var isTable = /table-order/.test(location.pathname), ownCfg = null;
  var cfg = function () { return G('storeCfg') || ownCfg || {}; };
  var getProf = function () { try { return JSON.parse(localStorage.getItem('vf_profile') || 'null'); } catch (e) { return null; } };
  var contact = function () { var b = cfg().storefront || {}; return { phone: String(b.contact_phone || '').replace(/[^\d+]/g, ''), wa: String(b.contact_whatsapp || '').replace(/\D/g, '') }; };

  // ---- answers: each returns { text (html), chips: [label...] } (may be async) ----
  var CHIPS = ['Order karna hai', 'Order status', 'OTP nahi aaya', 'Payment problem', 'Coupon / offer', 'Stamp card', 'Delivery area', 'Timing', 'Staff se baat'].filter(function (c) { return !(isTable && c === 'Delivery area'); });
  var contactBox = function () {
    var c = contact(), out = '';
    if (c.phone) out += '<a class="hb-act" href="tel:' + esc(c.phone) + '">📞 Call karein</a>';
    if (c.wa) out += '<a class="hb-act" target="_blank" rel="noopener" href="https://wa.me/' + esc(c.wa.length === 10 ? '91' + c.wa : c.wa) + '">💬 WhatsApp</a>';
    return out ? '<div class="hb-acts">' + out + '</div>' : '';
  };

  var A = {
    timing: function () {
      var open = G('storeOpen') !== false, msg = G('storeMsg') || '';
      return { text: open ? '✅ Restaurant abhi <b>khula hai</b>, aap order kar sakte hain.' : '🔒 ' + esc(msg || 'Restaurant abhi band hai.') };
    },
    otp: function () {
      return { text: 'OTP <b>WhatsApp</b> par aata hai (SMS par nahi).<br>• Number sahi 10-digit ho, aur us number par WhatsApp chalta ho.<br>• 1 minute ruk ke <b>"OTP dobara bhejein"</b> dabayein.<br>• WhatsApp me <b>Business chats / Unknown senders</b> ka message dekhein.<br>Phir bhi na aaye to staff se baat karein.' + contactBox(), chips: ['Staff se baat'] };
    },
    payment: function () {
      return { text: 'Payment ki dikkat ho to:<br>• <b>Paise kat gaye par order nahi bana?</b> Ghabrayein nahi, aksar 10-15 min me wapas aa jaate hain ya order ban jata hai. Pehle <b>Order status</b> check karein.<br>• Online payment fail ho to dobara try karein, ya <b>Cash / COD</b> chunein (agar available ho).<br>• Kuch na samajh aaye to payment ka screenshot staff ko bhejein.' + contactBox(), chips: ['Order status', 'Staff se baat'] };
    },
    coupon: function () {
      return { text: 'Coupon na lage to dekhein:<br>• Code sahi likha ho (capital / small ka fark nahi).<br>• Bill coupon ki <b>minimum amount</b> tak ho.<br>• Coupon ka din / time ya limit khatam na ho chuki ho.<br>Checkout me <b>coupon box</b> me code daal ke Apply dabayein.', chips: ['Stamp card', 'Staff se baat'] };
    },
    stamp: function () {
      var s = G('stampGen'), n = s && Number(s.orders_needed);
      var t = n ? '🍽 <b>Classic Stamp Card:</b> ' + n + ' paid orders = 1 FREE item.' + (Number(s.min_order) > 0 ? ' (Har ₹' + esc(s.min_order) + ' ya zyada ke order par 1 stamp.)' : '') : 'Stamp card abhi chalu nahi hai.';
      if (s && s.premium && s.premium.enabled) t += '<br>👑 <b>Premium card:</b> ' + esc(s.premium.orders_needed) + ' orders = 1 FREE item (bade bill wale orders ke liye).';
      var p = getProf();
      t += (p && p.token) ? '<br>Apna progress <b>Profile</b> me dikhega.' : '<br>Apna progress dekhne ke liye pehle <b>login</b> karein.';
      return { text: t, chips: ['Order status', 'Coupon / offer'] };
    },
    delivery: function () {
      if (isTable) return { text: 'Aap table par hain, delivery nahi hoti. Order table par hi aa jayega 🍽️', chips: ['Order status'] };
      var pins = G('deliveryPins') || [], min = Number((cfg().ordering_rules || {}).min_order_value) || 0;
      return { text: '🛵 ' + (pins.length ? 'Delivery in pincodes par hoti hai: <b>' + pins.map(esc).join(', ') + '</b>.' : 'Delivery ka area checkout me address daalte hi pata chal jata hai.') + (min > 0 ? '<br>Minimum order: <b>₹' + esc(min) + '</b>.' : '') + '<br>Delivery charge checkout me bill ke saath dikhta hai.', chips: ['Timing'] };
    },
    human: function () {
      var box = contactBox();
      return { text: box ? 'Hamari team se seedha baat karein:' + box : 'Abhi contact number set nahi hai. Kripya restaurant par aa kar ya thodi der baad try karein.' };
    },
    greet: function () { return { text: 'Namaste! 👋 Main aapki order me madad kar sakta hu. Neeche se chuniye ya apna sawaal likhiye.' }; },
    status: function () {
      if (isTable && typeof G('trackCards') === 'function') {
        var cards = G('trackCards')(), ST = G('STATE_TEXT') || {};
        if (cards.length) return { text: cards.slice(0, 3).map(function (c) { var t = ST[c.s.state] || ST.waiting || ['Status load ho raha hai']; return 'Order <b>#' + esc(c.s.token_no || c.s.id) + '</b>: ' + esc(t[0]); }).join('<br>'), chips: [] };
        return { text: 'Is table se abhi koi order nahi mila. Order karne ke baad yahan status dikhega.', chips: ['Staff se baat'] };
      }
      var p = getProf();
      if (!p || !p.token || !p.phone) return { text: 'Order status dekhne ke liye pehle <b>login</b> karein.', chips: [], action: typeof G('openLandingLogin') === 'function' ? { label: '🔐 Login karein', fn: function () { close(); try { openLandingLogin(); } catch (e) {} } } : null };
      return fetch('/api/my-orders?phone=' + encodeURIComponent(p.phone) + '&token=' + encodeURIComponent(p.token)).then(function (r) { return r.ok ? r.json() : null; }).then(function (list) {
        if (!list) return { text: 'Status abhi load nahi hua. Login dobara karke try karein.', chips: ['Staff se baat'] };
        if (!list.length) return { text: 'Aapka abhi koi order nahi mila.' };
        var o = list[0], steps = /delivery/i.test(o.order_type || '') ? ['Order mila', 'Ban raha hai', 'Taiyaar', 'Rider nikla', 'Deliver ho gaya'] : ['Order mila', 'Ban raha hai', 'Taiyaar', 'Complete'];
        var label = o.state === 'rejected' ? '❌ Cancel ho gaya' : steps[Math.min(o.step, steps.length - 1)];
        return { text: 'Aapka last order <b>#' + esc(o.id) + '</b> (₹' + esc(Math.round(Number(o.total) || 0)) + '):<br><b>' + esc(label) + '</b>' + (o.rider_name && o.state !== 'rejected' && o.step === 3 ? '<br>Rider: ' + esc(o.rider_name) : ''), chips: o.state === 'rejected' ? ['Payment problem', 'Staff se baat'] : [],
          action: typeof G('openOrders') === 'function' ? { label: '📦 Poora status dekhein', fn: function () { close(); try { openOrders(); } catch (e) {} } } : null };
      }).catch(function () { return { text: 'Network ki dikkat hai, dobara try karein.' }; });
    },
    fallback: function () { return { text: 'Ye mujhe poori tarah samajh nahi aaya 🙏 Neeche se chuniye, ya team se baat karein.' + contactBox(), chips: CHIPS.slice(0, 6) }; }
  };

  // ---- keyword matching (Hinglish, small spelling mistakes tolerated by short stems) ----
  var RULES = [
    ['status', ['order status', 'status', 'kahan hai', 'kaha hai', 'kitna time', 'kab aayega', 'kab ayega', 'abhi tak', 'track', 'late', 'delay', 'mera order', 'order kidhar', 'order kab']],
    ['otp', ['otp', 'verification', 'verify', 'code nahi', 'code ni', 'login nahi', 'login ni', 'whatsapp par nahi', 'msg nahi']],
    ['payment', ['payment', 'paisa', 'paise', 'pay nahi', 'pay ni', 'kat gaya', 'kat gye', 'cut', 'refund', 'upi', 'razorpay', 'card', 'transaction', 'failed', 'fail']],
    ['coupon', ['coupon', 'promo', 'discount', 'offer', 'code lag', 'voucher']],
    ['stamp', ['stamp', 'free item', 'loyalty', 'points', 'reward']],
    ['delivery', ['delivery', 'deliver', 'pincode', 'area', 'address', 'location', 'door', 'charge', 'minimum']],
    ['timing', ['timing', 'time', 'open', 'close', 'band', 'khula', 'khule', 'kab tak', 'kitne baje']],
    ['human', ['staff', 'human', 'insaan', 'baat karni', 'call', 'phone', 'number', 'contact', 'complaint', 'shikayat', 'help']],
    ['greet', ['hi', 'hello', 'hey', 'namaste', 'hii', 'hlo']]
  ];
  var CHIP_MAP = { 'order status': 'status', 'otp nahi aaya': 'otp', 'payment problem': 'payment', 'coupon / offer': 'coupon', 'stamp card': 'stamp', 'delivery area': 'delivery', 'timing': 'timing', 'staff se baat': 'human' };
  function norm(s) { return ' ' + String(s || '').toLowerCase().replace(/[^a-z0-9ऀ-ॿ]+/g, ' ').trim() + ' '; }
  var lastScore = 0;
  function intentOf(text) {
    lastScore = 0;
    var key = CHIP_MAP[String(text).trim().toLowerCase()];
    if (key) { lastScore = 9; return key; }
    var t = norm(text), best = '', score = 0;
    RULES.forEach(function (r) {
      var sc = 0;
      r[1].forEach(function (k) { if (t.indexOf(norm(k)) >= 0) sc += k.indexOf(' ') > 0 ? 2 : 1; });
      if (sc > score) { score = sc; best = r[0]; }
    });
    lastScore = score;
    return best || 'fallback';
  }

  // ---- UI ----
  var panel, list, input, bubble;
  function addMsg(html, who) {
    var d = document.createElement('div');
    d.className = 'hb-m ' + (who === 'me' ? 'hb-me' : 'hb-bot');
    d.innerHTML = html;
    list.appendChild(d); list.scrollTop = list.scrollHeight;
    return d;
  }
  function addChips(arr) {
    if (!arr || !arr.length) return;
    var w = document.createElement('div'); w.className = 'hb-chips';
    arr.forEach(function (c) { var b = document.createElement('button'); b.type = 'button'; b.textContent = c.label || c; b.onclick = function () { w.remove(); if (c.fn) { addMsg(esc(c.label), 'me'); c.fn(); } else ask(c); }; w.appendChild(b); });
    list.appendChild(w); list.scrollTop = list.scrollHeight;
  }
  // ---- voice: mic (browser speech recognition, free) and spoken replies (speech synthesis) ----
  var SR = window.SpeechRecognition || window.webkitSpeechRecognition, rec = null, listening = false, voiceMode = false;
  var muted = false; try { muted = localStorage.getItem('vf_hb_mute') === '1'; } catch (e) {}
  function speak(html) {
    if (muted || !window.speechSynthesis) return;
    var d = document.createElement('div'); d.innerHTML = String(html || '').replace(/<br\s*\/?>/gi, '. ');
    var t = (d.textContent || '').replace(/₹\s*(\d+(?:\.\d+)?)/g, '$1 rupees').replace(/×/g, ' x ').replace(/[\u{1F000}-\u{1FFFF}\u2600-\u27BF\u2B50\u2705\u274C●○•]/gu, ' ').replace(/\s+/g, ' ').trim();
    if (!t) return;
    try { speechSynthesis.cancel(); var u = new SpeechSynthesisUtterance(t.slice(0, 400)); u.lang = 'en-IN'; u.rate = 1; speechSynthesis.speak(u); } catch (e) {}
  }
  function stopSpeak() { try { window.speechSynthesis && speechSynthesis.cancel(); } catch (e) {} }
  function toggleMic(btn) {
    if (!SR) return;
    if (listening && rec) { try { rec.stop(); } catch (e) {} return; }
    stopSpeak();
    rec = new SR(); rec.lang = 'en-IN'; rec.interimResults = true; rec.maxAlternatives = 1; rec.continuous = false; // en-IN writes Hindi words in Roman letters, which is what the matching expects
    var finalText = '';
    rec.onstart = function () { listening = true; btn.classList.add('hb-rec'); input.placeholder = 'Sun raha hu... boliye'; };
    rec.onresult = function (e) { var t = ''; for (var i = 0; i < e.results.length; i++) { t += e.results[i][0].transcript; if (e.results[i].isFinal) finalText = t; } input.value = t; };
    rec.onerror = function (e) {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { addMsg('Mic ki permission nahi mili. Browser me mic allow karein, ya type karke poochein.', 'bot'); if (e.error === 'service-not-allowed') btn.style.display = 'none'; }
      else if (e.error === 'no-speech') addMsg('Kuch sunai nahi diya, dobara try karein 🎤', 'bot');
    };
    rec.onend = function () { listening = false; btn.classList.remove('hb-rec'); input.placeholder = 'Apna sawaal likhiye...'; var v = (finalText || input.value || '').trim(); input.value = ''; if (v) { voiceMode = true; ask(v); } };
    try { rec.start(); } catch (e) { listening = false; }
  }
  function reply(r) {
    addMsg(r.text, 'bot');
    if (voiceMode) speak(r.text);
    if (r.action) { var b = document.createElement('button'); b.type = 'button'; b.className = 'hb-act'; b.textContent = r.action.label; b.onclick = r.action.fn; var w = document.createElement('div'); w.className = 'hb-acts'; w.appendChild(b); list.appendChild(w); }
    addChips(r.chips && r.chips.length ? r.chips : CHIPS);
  }
  function ask(text) {
    text = String(text || '').trim().slice(0, 200); if (!text) return;
    addMsg(esc(text), 'me');
    var typing = addMsg('...', 'bot');
    Promise.resolve().then(function () { var it = intentOf(text), sc = lastScore, o = window.HelpOrder && window.HelpOrder.handle(text, it, sc); return o || A[it](); }).then(function (r) { typing.remove(); if (r && r._silent) return; reply(r); }).catch(function () { typing.remove(); reply(A.fallback()); });
  }
  window.HelpBot = { reply: reply, say: function (h) { addMsg(h, 'bot'); }, open: function () { open(); }, close: function () { close(); }, hide: function () { panel.classList.remove('hb-open'); bubble.style.display = ''; }, G: G, esc: esc };
  function open() { panel.classList.add('hb-open'); bubble.style.display = 'none'; if (!list.children.length) { reply(A.greet()); } setTimeout(function () { input.focus(); }, 50); }
  function close() { panel.classList.remove('hb-open'); bubble.style.display = ''; }

  function init() {
    if (G('storeCfg') === undefined) fetch('/api/settings/config').then(function (r) { return r.json(); }).then(function (c) { ownCfg = c || {}; }).catch(function () {}); // table page has no storeCfg: contact numbers come from here
    var st = document.createElement('style');
    st.textContent = '#hbBubble{position:fixed;left:12px;bottom:96px;z-index:44;background:#4f46e5;color:#fff;border:0;border-radius:999px;padding:10px 14px;font:800 13px system-ui;box-shadow:0 4px 14px rgba(0,0,0,.25)}' +
      '#hbPanel{position:fixed;left:0;right:0;bottom:0;z-index:65;max-width:420px;margin:0 auto;height:70vh;max-height:560px;background:#fff;border-radius:18px 18px 0 0;box-shadow:0 -6px 30px rgba(0,0,0,.3);display:none;flex-direction:column;font-family:system-ui,sans-serif}' +
      '#hbPanel.hb-open{display:flex}.hb-h{display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:#4f46e5;color:#fff;border-radius:18px 18px 0 0;font-weight:900;font-size:14px}' +
      '.hb-h button{background:none;border:0;color:#fff;font-size:20px;line-height:1}#hbList{flex:1;overflow-y:auto;padding:12px;background:#f3f4f6}' +
      '.hb-m{max-width:85%;padding:8px 11px;border-radius:14px;font-size:13px;line-height:1.45;margin:6px 0}.hb-bot{background:#fff;color:#111;border:1px solid #e5e7eb}.hb-me{background:#4f46e5;color:#fff;margin-left:auto}' +
      '.hb-chips{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.hb-chips button{background:#eef2ff;color:#3730a3;border:1px solid #c7d2fe;border-radius:999px;padding:5px 10px;font-size:12px;font-weight:700}' +
      '.hb-acts{display:flex;flex-wrap:wrap;gap:6px;margin:6px 0}.hb-act{display:inline-block;background:#16a34a;color:#fff!important;text-decoration:none;border:0;border-radius:10px;padding:7px 12px;font-size:12px;font-weight:800}' +
      '.hb-h span.hb-hb button{margin-left:10px}.hb-f .hb-mic{background:#eef2ff;color:#3730a3;font-size:18px;padding:0 10px}.hb-f .hb-mic.hb-rec{background:#dc2626;color:#fff;animation:hbPulse 1s infinite}@keyframes hbPulse{50%{opacity:.55}}' +
      '.hb-f{display:flex;gap:6px;padding:8px;border-top:1px solid #e5e7eb}.hb-f input{flex:1;border:1px solid #d1d5db;border-radius:10px;padding:8px 10px;font-size:14px}.hb-f button{background:#4f46e5;color:#fff;border:0;border-radius:10px;padding:0 14px;font-weight:800}';
    document.head.appendChild(st);
    bubble = document.createElement('button'); bubble.id = 'hbBubble'; bubble.type = 'button'; bubble.textContent = '💬 Help'; bubble.onclick = open;
    panel = document.createElement('div'); panel.id = 'hbPanel';
    panel.innerHTML = '<div class="hb-h"><span>💬 Help</span><span class="hb-hb"><button type="button" id="hbMute" aria-label="Awaaz on/off"></button><button type="button" id="hbX" aria-label="Band karein">✕</button></span></div><div id="hbList"></div><form class="hb-f"><input maxlength="200" placeholder="Apna sawaal likhiye..." autocomplete="off">' + (SR ? '<button type="button" class="hb-mic" aria-label="Bolkar poochein">🎤</button>' : '') + '<button>Bhejein</button></form>';
    document.body.appendChild(bubble); document.body.appendChild(panel);
    list = panel.querySelector('#hbList'); input = panel.querySelector('input');
    panel.querySelector('#hbX').onclick = function () { stopSpeak(); close(); };
    var mb = panel.querySelector('#hbMute'); mb.style.display = window.speechSynthesis ? '' : 'none';
    var paintMute = function () { mb.textContent = muted ? '🔇' : '🔊'; }; paintMute();
    mb.onclick = function () { muted = !muted; try { localStorage.setItem('vf_hb_mute', muted ? '1' : '0'); } catch (e) {} if (muted) stopSpeak(); paintMute(); };
    var micBtn = panel.querySelector('.hb-mic'); if (micBtn) micBtn.onclick = function () { toggleMic(micBtn); };
    panel.querySelector('form').onsubmit = function (e) { e.preventDefault(); if (listening && rec) { try { rec.stop(); } catch (er) {} return; } var v = input.value; input.value = ''; voiceMode = false; stopSpeak(); ask(v); };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
