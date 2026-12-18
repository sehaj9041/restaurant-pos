// Help bot phase 2 (order.html + table-order.html + kiosk.html): "2 aloo tikki burger chahiye" -> finds the menu item and adds it with the page's own ADD flow
// (sizes / add-ons / meal upgrade open the normal popups), then offers Checkout. The bot never places the order: OTP, address / name and payment stay on the page's own checkout screen.
(function () {
  var HB = window.HelpBot; if (!HB) return;
  var G = HB.G, esc = HB.esc;
  var KIOSK = typeof G('startKioskItem') === 'function' && Array.isArray(G('menuItems')); // kiosk.html: tray = kioskTray, items = menuItems
  var TABLE = !KIOSK && typeof G('addItemCheckAddons') !== 'function' && typeof G('addItem') === 'function' && typeof G('menuQty') === 'function'; // table-order.html has its own cart functions
  if (!(KIOSK || TABLE || typeof G('addItemCheckAddons') === 'function') || (!KIOSK && !Array.isArray(G('menu')))) return;
  var cartOf = function () { return G(KIOSK ? 'kioskTray' : 'cart') || []; };

  var NUM = { ek: 1, one: 1, do: 2, two: 2, teen: 3, three: 3, char: 4, chaar: 4, four: 4, paanch: 5, panch: 5, five: 5, chhe: 6, che: 6, six: 6, saat: 7, seven: 7, aath: 8, eight: 8, nau: 9, nine: 9, das: 10, ten: 10 };
  var FILLER = /\b(de do|dedo|de dijiye|dijiye|dena|kar do|kardo|karo|kr do|chahiye|chahie|chaiye|chahta|chahti|mangwa do|mangwao|mangao|karna|karni|karein|kare|krna|krni|dikhao|dikhaiye|dikha|dekhna|dekho|menu|mujhe|mujhko|mereko|muje|hume|humein|hamein|please|plz|pls|order|add|cart me|cart mein|daal do|daalo|bhej do|lena hai|lena|khana|khaana|hai|ho|ka|ki|ke|ek bar|sirf)\b/g;
  var VERB = /\b(chahiye|chahie|chaiye|order|add|mangwa|mangao|dena|de do|dedo|dijiye|lena|khana|khaana|bhook|menu|dikhao|dikha)\b/;
  var low = function (s) { return String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim(); };
  var toks = function (s) { return low(s).split(' ').filter(function (w) { return w.length >= 2 || /^\d+$/.test(w); }); };
  var money = function (n) { return '₹' + (Math.round((Number(n) || 0) * 100) / 100).toString(); };

  function lev(a, b) {
    var m = a.length, n = b.length, d = [], i, j;
    for (i = 0; i <= m; i++) { d[i] = [i]; }
    for (j = 1; j <= n; j++) d[0][j] = j;
    for (i = 1; i <= m; i++) for (j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    return d[m][n];
  }
  function tokMatch(t, w) {
    if (t === w) return true;
    if (t.length >= 3 && w.length >= 3 && (w.indexOf(t) === 0 || t.indexOf(w) === 0)) return true;
    return Math.min(t.length, w.length) >= 4 && Math.max(t.length, w.length) >= 5 && lev(t, w) <= (t.length >= 8 ? 2 : 1); // tiki / tikki yes, coke / cake no
  }
  // 0..1: how well the query words describe this name (all name words found + no stray query words)
  function score(qt, name) {
    var nt = toks(name); if (!nt.length || !qt.length) return 0;
    var hit = nt.filter(function (w) { return qt.some(function (t) { return tokMatch(t, w); }); }).length;
    var qhit = qt.filter(function (t) { return nt.some(function (w) { return tokMatch(t, w); }); }).length;
    return (hit / nt.length + qhit / qt.length) / 2;
  }

  var items = function () { return KIOSK ? G('menuItems').filter(function (i) { return !(G('hiddenCategories') || {})[String(i.category || '').trim()] && !G('itemUnavailable')(i); }) : G('menu').filter(function (i) { return G('isShown')(i) && !G('isSoldOut')(i); }); };
  var catNames = function () { return KIOSK ? (G('categories') || []) : TABLE ? (G('cats')() || []) : (G('categoryList') || []); };
  var cats = function () { return catNames().filter(function (c) { return items().some(function (i) { return (i.category || 'General') === c; }); }); };
  var cartQty = function () { return cartOf().reduce(function (t, l) { return t + l.qty; }, 0); };
  var cartSnap = function () { return cartOf().map(function (l) { return l.id + '|' + l.name + '|' + l.price + '|' + l.qty; }); };
  var cartTotalText = function () { var n = cartQty(); return n + ' item' + (n === 1 ? '' : 's') + ' • ' + money(G(KIOSK ? 'trayTotal' : TABLE ? 'cartSub' : 'cartSubtotal')()); };

  var menuTokens = function () { var o = {}; items().forEach(function (i) { toks(i.name).forEach(function (w) { o[w] = 1; }); }); return o; };
  // "2 aloo tikki burger aur ek coke" -> [{ qty: 2, q: ['aloo','tikki','burger'] }, { qty: 1, q: ['coke'] }]
  function parse(text) {
    var mt = menuTokens(); // a filler word that is also a word of some item name ("Open Sandwich", "Combo 1") must stay
    var t = String(text || '').toLowerCase().replace(FILLER, function (m) { return mt[m] ? m : ' '; });
    return t.split(/\s+(?:aur|and)\s+|[,+&]/).map(function (seg) {
      var w = toks(seg), qty = 1, out = [];
      w.forEach(function (x, i) {
        var m = /^(\d+)x?$/.exec(x) || /^x(\d+)$/.exec(x);
        if (m && (i === 0 || /x/.test(x))) { qty = Math.min(20, Math.max(1, Number(m[1]))); }
        else if (NUM[x] && i === 0 && w.length > 1) qty = NUM[x];
        else out.push(x);
      });
      var lead = /^\d+$/.test(w[0] || '') && w.length > 1 ? w[0] : '';
      return { qty: qty, q: out, lead: lead, leadQty: qty };
    }).filter(function (s) { return s.q.length; });
  }
  function rank(q) { return items().map(function (i) { return { i: i, s: score(q, i.name) }; }).sort(function (a, b) { return b.s - a.s; }); }

  // ---- steps ----
  var queue = [], busy = false;
  var chip = function (label, fn) { return { label: label, fn: fn }; };
  function afterChips() { return [chip('✅ Checkout karein', checkout), chip('🛒 Cart dekho', checkout), chip('📋 Menu dekho', showCats)]; }
  function checkout() {
    if (!cartQty()) return HB.reply({ text: 'Cart abhi khali hai. Pehle kuch add karein 🙂', chips: [chip('📋 Menu dekho', showCats)] });
    if (KIOSK) { HB.say('Aapka order khol raha hu. Check karke <b>pay</b> karein 👍'); HB.close(); try { openTrayReviewModal(); } catch (e) {} return; }
    HB.say(TABLE ? 'Cart khol raha hu. Naam / phone bharke <b>"Place Order"</b> dabayein 👍' : 'Checkout khol raha hu. Wahan address / payment bharke <b>"Place order"</b> dabayein 👍'); HB.close(); try { TABLE ? openCart() : openCheckout(); } catch (e) {}
  }
  function ensureStarted() { return KIOSK ? !onLanding() : TABLE || !document.getElementById('app').classList.contains('hidden'); }
  function showCats() {
    var cs = cats();
    HB.reply({ text: 'Kya khana pasand karenge? Category chuniye ya seedha item ka naam likhiye (jaise <i>"2 aloo tikki burger"</i>).', chips: cs.map(function (c) { return chip(c, function () { showCat(c); }); }) });
  }
  function showCat(c) {
    var list = items().filter(function (i) { return (i.category || 'General') === c; }).slice(0, 8);
    var idx = catNames().indexOf(c);
    HB.reply({ text: '<b>' + esc(c) + '</b> me ye hain. Jo chahiye uspe dabayein:', chips: list.map(function (i) { return chip(i.name + ' ' + money(i.price), function () { run([{ item: i, qty: 1 }], true); }); }).concat([chip('📋 Poora menu dekho', function () { HB.close(); try { KIOSK ? selectCategory(idx) : TABLE ? goCat(idx) : scrollToCat(idx); } catch (e) {} })]) });
  }
  var visEl = function (id) { var el = document.getElementById(id); return !!el && !el.classList.contains('hidden'); };
  var onLanding = function () { return KIOSK ? (visEl('idleScreensaver') || visEl('modeSelectionScreen')) : !TABLE && document.getElementById('app').classList.contains('hidden'); };
  function pickMode(m, pending) {
    if (KIOSK) { try { startKioskOrderWithMode(m); } catch (e) {} if (pending) resume(pending); else { HB.say((m === 'Dine-In' ? '🍽️ Eat In' : '🥡 Pack') + ' chuna 👍 Ab batayein kya khana hai?'); showCats(); } return; }
    if (m === 'Dine-In') { HB.close(); try { startDineIn(); } catch (e) {} return; } // needs login: the page's own flow asks for it
    try { startOrder(m); } catch (e) {}
    if (pending) resume(pending);
    else { HB.say((m === 'Delivery' ? '🛵 Delivery' : '🥡 Takeaway') + ' chuna 👍 Ab batayein kya khana hai?'); showCats(); }
  }
  function modeChips(pending) { if (KIOSK) return [chip('🍽️ Eat In', function () { pickMode('Dine-In', pending); }), chip('🥡 Pack', function () { pickMode('Takeaway', pending); })]; return [chip('🍽️ Dine-In', function () { pickMode('Dine-In'); }), chip('🥡 Takeaway', function () { pickMode('Takeaway', pending); }), chip('🛵 Delivery', function () { pickMode('Delivery', pending); })]; }
  function askMode(pending) {
    if (!KIOSK && !G('storeOpen')) return { text: '🔒 ' + esc(G('storeMsg') || 'Restaurant abhi band hai.') };
    return { text: 'Pehle batayein, aap kaise order karna chahte hain?', chips: modeChips(pending).concat(['Staff se baat']) };
  }
  // first thing the bot says on the starting page: how does the customer want to order?
  function landing() {
    if (KIOSK && onLanding()) return { key: 'start', text: 'Namaste! 👋 Aap kaise order karna chahte hain?<br><span style="font-size:13px;color:#666">Eat In (yahin baithkar) ya Pack (le jaana)</span>', chips: modeChips('').concat(['Staff se baat']) };
    if (KIOSK) return { key: 'menu-empty', text: 'Namaste! 👋 Boliye ya likhiye, kya khana pasand karenge?<br><span style="font-size:13px;color:#666">Jaise: "2 aloo tikki burger"</span>', chips: cats().map(function (c) { return chip(c, function () { showCat(c); }); }).concat(['Staff se baat']) };
    if (!onLanding()) return null;
    if (!G('storeOpen')) return { key: 'start', text: 'Namaste! 👋<br>🔒 ' + esc(G('storeMsg') || 'Restaurant abhi band hai.') };
    return { key: 'start', text: 'Namaste! 👋 Aap kaise order karna chahte hain?<br><span style="font-size:11px;color:#666">Dine-In (restaurant me baithkar), Takeaway (le jaana) ya Delivery (ghar par)</span>', chips: modeChips('').concat(['Order status', 'Staff se baat']) };
  }
  var pendingText = '';
  function resume(t) { if (t) setTimeout(function () { var r = handle(t, 'fallback', 0); if (r) Promise.resolve(r).then(HB.reply); }, 300); else showCats(); }

  // add one item through the page's own flow; waits for popups (size / add-ons) the customer has to finish
  var gen = 0; // bumped by every new request from the customer: older waits stop (a popup that was closed must not block the next try)
  var POPUPS = KIOSK ? ['customizerModal', 'mealChoiceModal', 'upsellModal', 'addedModal'] : TABLE ? ['sheetBack'] : ['onlineVariationModal', 'onlineAddonModal', 'onlineMealModal', 'onlineSuggestModal'];
  var popupOpen = function () { return POPUPS.some(function (id) { var el = document.getElementById(id); return el && !el.classList.contains('hidden'); }); };
  function addOne(item, qty, myGen) {
    return new Promise(function (done) {
      var before = cartSnap(), q0 = cartQty(), t0 = Date.now(), seen = t0, hidden = false;
      try { KIOSK ? startKioskItem(item.id) : TABLE ? addItem(item.id) : addItemCheckAddons(item); } catch (e) { return done(false); }
      var iv = setInterval(function () {
        if (myGen !== gen) { clearInterval(iv); return done(null); }   // superseded by a newer request
        if (cartQty() > q0) {
          clearInterval(iv);
          var after = cartSnap(), idx = -1;
          after.forEach(function (s, i) { if (before.indexOf(s) < 0) idx = i; });
          if (qty > 1 && idx >= 0) { try { KIOSK ? changeTrayQty(idx, qty - 1) : TABLE ? menuQty(idx, qty - 1) : changeQty(idx, qty - 1); } catch (e) {} }
          if (KIOSK) { // the kiosk's own "added" / upsell screens come first: the bot comes back when they are gone
            var w0 = Date.now(), wv = setInterval(function () { if (!popupOpen() || Date.now() - w0 > 10000) { clearInterval(wv); done(true); } }, 300); return;
          }
          return done(true); // the bot stays closed: the cloud guides the next steps, and the chat is there when the customer presses Help again
        }
        var now = Date.now(), el = now - t0;
        if (popupOpen()) seen = now;
        if (el > 600 && !hidden) { hidden = true; HB.hide(); }       // a popup opened: let the customer use it
        if (now - seen > 6000 || el > 180000) { clearInterval(iv); if (hidden) HB.open(); done(false); } // popup closed without adding (or gave up waiting)
      }, 300);
    });
  }
  function run(tasks, fresh) {
    if (fresh) { gen++; queue = []; busy = false; }
    queue = queue.concat(tasks);
    if (busy) return;
    busy = true;
    var added = [], myGen = gen;
    (function next() {
      if (myGen !== gen) return;
      var t = queue.shift();
      if (!t) {
        busy = false;
        if (added.length) HB.reply({ text: '✅ <b>' + added.map(function (a) { return esc(a); }).join(', ') + '</b> cart me add ho gaya.<br>Cart: ' + cartTotalText() + '. Aur kuch chahiye?', chips: afterChips() });
        else HB.reply({ text: 'Ye add nahi hua (popup band ho gaya ya item available nahi). Dobara chuniye 🙏', chips: [chip('📋 Menu dekho', showCats)] });
        return;
      }
      if (t.choices) { // not sure which item: ask, then continue with the rest
        busy = false;
        if (added.length) HB.say('✅ ' + added.map(esc).join(', ') + ' add ho gaya.');
        HB.reply({ text: '<b>' + esc(t.label) + '</b> me se kaunsa?', chips: t.choices.map(function (c) { return chip(c.name + ' ' + money(c.price), function () { run([{ item: c, qty: t.qty }], true); }); }) });
        if (queue.length) { var rest = queue.slice(); queue = []; setTimeout(function () { run(rest); }, 0); }
        return;
      }
      addOne(t.item, t.qty, myGen).then(function (ok) { if (ok === null) return; if (ok) added.push((t.qty > 1 ? t.qty + ' × ' : '') + t.item.name); next(); });
    })();
  }

  function handle(text, intent, sc) {
    var t = String(text || '').toLowerCase();
    var md = onLanding() && /^\s*(dine ?-?in|dine in|eat ?in|takeaway|take ?away|pack|pick ?up|delivery|home delivery|deliver)\s*(karna hai|chahiye|please)?\s*$/.exec(t);
    if (md && KIOSK && /deliver/.test(md[1])) md = null; // no delivery on the kiosk
    if (md) { if (!KIOSK && !G('storeOpen')) return askMode(''); pickMode(/dine|eat/.test(md[1]) ? 'Dine-In' : /take|pick|pack/.test(md[1]) ? 'Takeaway' : 'Delivery'); return { _silent: true }; }
    var strong = sc < 2 && parse(text).some(function (sg) { var rk = rank(sg.q); return rk[0] && rk[0].s >= 0.8; }); // "open sandwich" is not the "open" (timing) question
    var wants = intent === 'fallback' || strong || (sc < 2 && VERB.test(t)) || /^\s*(menu|order karna hai|order)\s*$/.test(t);
    if (!wants) return null;
    if (/\b(checkout|cart dikha|cart dekh|place order|order place)\b/.test(t)) { checkout(); return { _silent: true }; }
    var segs = parse(text), started = ensureStarted(), emptyAsk = !segs.length;
    if (emptyAsk) { if (!items().length) return { text: 'Menu load ho raha hai, thodi der baad try karein 🙏' }; if (!started) return askMode(''); showCats(); return { _silent: true }; }
    var tasks = [], missing = [];
    segs.forEach(function (sg) {
      var rk = rank(sg.q), top = rk[0];
      if (sg.lead && (!top || top.s < 0.7)) { var rk2 = rank([sg.lead].concat(sg.q)); if (rk2[0] && (!top || rk2[0].s > top.s)) { rk = rk2; top = rk2[0]; sg.qty = 1; } } // "65 chicken": the number belongs to the name
      rk = rk.filter(function (x, n, a) { return a.findIndex(function (y) { return low(y.i.name) === low(x.i.name); }) === n; }); top = rk[0];
      var catHit = cats().filter(function (c) { return score(sg.q, c) >= 0.75; })[0];
      if (catHit && (!top || top.s < 0.9)) { tasks.push({ cat: catHit }); return; }
      if (!top || top.s < 0.4) { missing.push(sg.q.join(' ')); return; }
      if (top.s >= 0.7 && (!rk[1] || rk[1].s < top.s - 0.1)) { tasks.push({ item: top.i, qty: sg.qty }); return; }
      tasks.push({ choices: rk.filter(function (x) { return x.s >= Math.max(0.4, top.s - 0.3); }).slice(0, 5).map(function (x) { return x.i; }), qty: sg.qty, label: sg.q.join(' ') });
    });
    if (!tasks.length) {
      if (!started) return null; // nothing on the menu matches: the normal help fallback answers
      return { text: 'Menu me <b>' + esc(missing.join(', ')) + '</b> nahi mila 🙏 Category se dekhein:', chips: cats().map(function (c) { return chip(c, function () { showCat(c); }); }) };
    }
    if (!started) return askMode(text);
    var cat = tasks.filter(function (x) { return x.cat; })[0];
    if (cat && tasks.length === 1) { showCat(cat.cat); return { _silent: true }; }
    tasks = tasks.filter(function (x) { return !x.cat; });
    if (missing.length) HB.say('Ye nahi mila: <b>' + esc(missing.join(', ')) + '</b>. Baaki add kar raha hu.');
    run(tasks, true);
    return { _silent: true };
  }
  window.HelpOrder = { handle: handle, landing: landing, showCats: showCats, showCat: showCat, checkout: checkout, cats: cats, cartQty: cartQty, cartTotalText: cartTotalText, KIOSK: KIOSK, TABLE: TABLE };
})();
