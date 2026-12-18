// Help bot phase 2 (order.html + table-order.html): "2 aloo tikki burger chahiye" -> finds the menu item and adds it with the page's own ADD flow
// (sizes / add-ons / meal upgrade open the normal popups), then offers Checkout. The bot never places the order: OTP, address / name and payment stay on the page's own checkout screen.
(function () {
  var HB = window.HelpBot; if (!HB) return;
  var G = HB.G, esc = HB.esc;
  var TABLE = typeof G('addItemCheckAddons') !== 'function' && typeof G('addItem') === 'function' && typeof G('menuQty') === 'function'; // table-order.html has its own cart functions
  if (!(TABLE || typeof G('addItemCheckAddons') === 'function') || !Array.isArray(G('menu'))) return;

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

  var items = function () { return G('menu').filter(function (i) { return G('isShown')(i) && !G('isSoldOut')(i); }); };
  var catNames = function () { return TABLE ? (G('cats')() || []) : (G('categoryList') || []); };
  var cats = function () { return catNames().filter(function (c) { return items().some(function (i) { return (i.category || 'General') === c; }); }); };
  var cartQty = function () { return (G('cart') || []).reduce(function (t, l) { return t + l.qty; }, 0); };
  var cartSnap = function () { return (G('cart') || []).map(function (l) { return l.id + '|' + l.name + '|' + l.price + '|' + l.qty; }); };
  var cartTotalText = function () { var n = cartQty(); return n + ' item' + (n === 1 ? '' : 's') + ' • ' + money(G(TABLE ? 'cartSub' : 'cartSubtotal')()); };

  // "2 aloo tikki burger aur ek coke" -> [{ qty: 2, q: ['aloo','tikki','burger'] }, { qty: 1, q: ['coke'] }]
  function parse(text) {
    var t = String(text || '').toLowerCase().replace(FILLER, ' ');
    return t.split(/\s+(?:aur|and)\s+|[,+&]/).map(function (seg) {
      var w = toks(seg), qty = 1, out = [];
      w.forEach(function (x, i) {
        var m = /^(\d+)x?$/.exec(x) || /^x(\d+)$/.exec(x);
        if (m) { qty = Math.min(20, Math.max(1, Number(m[1]))); }
        else if (NUM[x] && i === 0 && w.length > 1) qty = NUM[x];
        else out.push(x);
      });
      return { qty: qty, q: out };
    }).filter(function (s) { return s.q.length; });
  }
  function rank(q) { return items().map(function (i) { return { i: i, s: score(q, i.name) }; }).sort(function (a, b) { return b.s - a.s; }); }

  // ---- steps ----
  var queue = [], busy = false;
  var chip = function (label, fn) { return { label: label, fn: fn }; };
  function afterChips() { return [chip('✅ Checkout karein', checkout), chip('🛒 Cart dekho', checkout), chip('📋 Menu dekho', showCats)]; }
  function checkout() {
    if (!cartQty()) return HB.reply({ text: 'Cart abhi khali hai. Pehle kuch add karein 🙂', chips: [chip('📋 Menu dekho', showCats)] });
    HB.say(TABLE ? 'Cart khol raha hu. Naam / phone bharke <b>"Place Order"</b> dabayein 👍' : 'Checkout khol raha hu. Wahan address / payment bharke <b>"Place order"</b> dabayein 👍'); HB.close(); try { TABLE ? openCart() : openCheckout(); } catch (e) {}
  }
  function ensureStarted() { return TABLE || !document.getElementById('app').classList.contains('hidden'); }
  function showCats() {
    var cs = cats();
    HB.reply({ text: 'Kya khana pasand karenge? Category chuniye ya seedha item ka naam likhiye (jaise <i>"2 aloo tikki burger"</i>).', chips: cs.slice(0, 10).map(function (c) { return chip(c, function () { showCat(c); }); }) });
  }
  function showCat(c) {
    var list = items().filter(function (i) { return (i.category || 'General') === c; }).slice(0, 8);
    var idx = catNames().indexOf(c);
    HB.reply({ text: '<b>' + esc(c) + '</b> me ye hain. Jo chahiye uspe dabayein:', chips: list.map(function (i) { return chip(i.name + ' ' + money(i.price), function () { run([{ item: i, qty: 1 }]); }); }).concat([chip('📋 Poora menu dekho', function () { HB.close(); try { TABLE ? goCat(idx) : scrollToCat(idx); } catch (e) {} })]) });
  }
  function askMode(pending) {
    if (!G('storeOpen')) return { text: '🔒 ' + esc(G('storeMsg') || 'Restaurant abhi band hai.') };
    return { text: 'Pehle batayein, order kaise karna hai?', chips: [chip('🛵 Delivery', function () { startOrder('Delivery'); resume(pending); }), chip('🥡 Takeaway', function () { startOrder('Takeaway'); resume(pending); }), 'Staff se baat'] };
  }
  var pendingText = '';
  function resume(t) { if (t) setTimeout(function () { var r = handle(t, 'fallback', 0); if (r) Promise.resolve(r).then(HB.reply); }, 300); else showCats(); }

  // add one item through the page's own flow; waits for popups (size / add-ons) the customer has to finish
  function addOne(item, qty) {
    return new Promise(function (done) {
      var before = cartSnap(), q0 = cartQty(), t0 = Date.now(), hidden = false;
      try { TABLE ? addItem(item.id) : addItemCheckAddons(item); } catch (e) { return done(false); }
      var iv = setInterval(function () {
        if (cartQty() > q0) {
          clearInterval(iv);
          var after = cartSnap(), idx = -1;
          after.forEach(function (s, i) { if (before.indexOf(s) < 0) idx = i; });
          if (qty > 1 && idx >= 0) { try { TABLE ? menuQty(idx, qty - 1) : changeQty(idx, qty - 1); } catch (e) {} }
          if (hidden) HB.open();
          return done(true);
        }
        var el = Date.now() - t0;
        if (el > 600 && !hidden) { hidden = true; HB.hide(); }     // a popup opened: let the customer use it
        if (el > 180000) { clearInterval(iv); done(false); }       // gave up waiting
      }, 300);
    });
  }
  function run(tasks) {
    queue = queue.concat(tasks);
    if (busy) return;
    busy = true;
    var added = [];
    (function next() {
      var t = queue.shift();
      if (!t) {
        busy = false;
        if (added.length) HB.reply({ text: '✅ <b>' + added.map(function (a) { return esc(a); }).join(', ') + '</b> cart me add ho gaya.<br>Cart: ' + cartTotalText() + '. Aur kuch chahiye?', chips: afterChips() });
        else HB.reply({ text: 'Add nahi ho paaya. Dobara try karein ya menu se chuniye.', chips: [chip('📋 Menu dekho', showCats)] });
        return;
      }
      if (t.choices) { // not sure which item: ask, then continue with the rest
        busy = false;
        if (added.length) HB.say('✅ ' + added.map(esc).join(', ') + ' add ho gaya.');
        HB.reply({ text: '<b>' + esc(t.label) + '</b> me se kaunsa?', chips: t.choices.map(function (c) { return chip(c.name + ' ' + money(c.price), function () { run([{ item: c, qty: t.qty }]); }); }) });
        if (queue.length) { var rest = queue.slice(); queue = []; setTimeout(function () { run(rest); }, 0); }
        return;
      }
      addOne(t.item, t.qty).then(function (ok) { if (ok) added.push((t.qty > 1 ? t.qty + ' × ' : '') + t.item.name); next(); });
    })();
  }

  function handle(text, intent, sc) {
    var t = String(text || '').toLowerCase();
    var wants = intent === 'fallback' || (sc < 2 && VERB.test(t)) || /^\s*(menu|order karna hai|order)\s*$/.test(t);
    if (!wants) return null;
    if (/\b(checkout|cart dikha|cart dekh|place order|order place)\b/.test(t)) { checkout(); return { _silent: true }; }
    var segs = parse(text), started = ensureStarted(), emptyAsk = !segs.length;
    if (emptyAsk) { if (!items().length) return { text: 'Menu load ho raha hai, thodi der baad try karein 🙏' }; if (!started) return askMode(''); showCats(); return { _silent: true }; }
    var tasks = [], missing = [];
    segs.forEach(function (sg) {
      var rk = rank(sg.q), top = rk[0];
      var catHit = cats().filter(function (c) { return score(sg.q, c) >= 0.75; })[0];
      if (catHit && (!top || top.s < 0.9)) { tasks.push({ cat: catHit }); return; }
      if (!top || top.s < 0.4) { missing.push(sg.q.join(' ')); return; }
      if (top.s >= 0.7 && (!rk[1] || rk[1].s < top.s - 0.1)) { tasks.push({ item: top.i, qty: sg.qty }); return; }
      tasks.push({ choices: rk.filter(function (x) { return x.s >= Math.max(0.4, top.s - 0.3); }).slice(0, 5).map(function (x) { return x.i; }), qty: sg.qty, label: sg.q.join(' ') });
    });
    if (!tasks.length) {
      if (!started) return null; // nothing on the menu matches: the normal help fallback answers
      return { text: 'Menu me <b>' + esc(missing.join(', ')) + '</b> nahi mila 🙏 Category se dekhein:', chips: cats().slice(0, 8).map(function (c) { return chip(c, function () { showCat(c); }); }) };
    }
    if (!started) return askMode(text);
    var cat = tasks.filter(function (x) { return x.cat; })[0];
    if (cat && tasks.length === 1) { showCat(cat.cat); return { _silent: true }; }
    tasks = tasks.filter(function (x) { return !x.cat; });
    if (missing.length) HB.say('Ye nahi mila: <b>' + esc(missing.join(', ')) + '</b>. Baaki add kar raha hu.');
    run(tasks);
    return { _silent: true };
  }
  window.HelpOrder = { handle: handle };
})();
