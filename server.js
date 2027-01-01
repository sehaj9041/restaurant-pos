// Node must also run in IST so timestamps (stored as IST wall-clock) are read back correctly, locally and on Render
process.env.TZ = 'Asia/Kolkata';
const sharp = require('sharp');
const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
const fs = require('fs');
const { exec } = require('child_process');
const XLSX = require('xlsx');
const menuImport = require('./menuImport');
const net = require('net');
const crypto = require('crypto');
const db = require('./database');

const app = express();
app.use(cors());
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

// /api/menu cache: POS/kiosk/QR pages re-fetch the whole menu every 30s, and each fetch pulls it from Neon (network transfer is billed).
// Any write request (POST/PUT/PATCH/DELETE) drops the cache, before and after it runs; the short TTL covers writes from outside this process.
const MENU_CACHE_TTL_MS = 15000;
const menuCache = { version: 0, entries: {} };
function clearMenuCache() { menuCache.version++; menuCache.entries = {}; }
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    clearMenuCache();
    res.on('finish', clearMenuCache);
    if (app.locals.pushWake) app.locals.pushWake();   // customer push poller sleeps when no website order is being tracked; any write wakes it (pushNotify.js)
  }
  next();
});

// Auto-migrate paid_amount column in orders table if not present
db.run("ALTER TABLE orders ADD COLUMN paid_amount REAL DEFAULT 0", (err) => {});

// Payment modes jinme koi amount receive nahi hota (paid_amount hamesha 0)
const UNPAID_PAYMENT_MODES = ['UNPAID', 'DUE', 'ONLINE_PENDING'];
const hasValidPhone = (p) => String(p || '').replace(/\D/g, '').length >= 10;
// A split that has a DUE row (e.g. Cash 50 + DUE 43) is saved as a DUE order that already has the other rows paid: only the cash/UPI/card rows count as received.
function paidBeforeDue(body, total) {
  const rows = Array.isArray(body && body.split_details) ? body.split_details : [];
  if (!rows.some(r => String(r && r.mode).toUpperCase() === 'DUE' && Number(r.amount) > 0)) return 0;
  const paid = rows.reduce((t, r) => t + (String(r && r.mode).toUpperCase() === 'DUE' ? 0 : Math.max(0, Number(r && r.amount) || 0)), 0);
  return Math.min(Math.max(0, Number(total) || 0), paid);
}
const DUE_PHONE_ERROR = 'Due (Khata) ke liye customer ka phone number zaroori hai';
// Payment modes jinme amount na bheja ho toh poora total paid maana jata hai
const FULL_PAYMENT_MODES = ['CASH', 'UPI', 'CARD', 'PAID', 'RAZORPAY'];

// Ngrok warning bypass & Customer ordering route
app.use((req, res, next) => {
  res.setHeader('ngrok-skip-browser-warning', 'true');
  next();
});

require('./staffAuth').register(app, { db, checkOwnerPin }); // staff login gate: protects staff pages + non-customer /api routes (see staffAuth.js)

app.get('/', (req, res, next) => { if (/^(www\.)?vishalfoodiez\.in$/i.test(req.hostname) || req.query.site === '1') return res.sendFile(path.join(__dirname, 'public', 'site', 'index.html')); next(); });
app.get('/', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); // the iOS app's WebView must never keep an old copy of the ordering page
  res.sendFile(path.join(__dirname, 'public', 'order.html'));
});

app.get('/pos', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ---- PRIVATE SALES REPORT ----
// report.html public/ se bahar (private/) rakha hai. Ye sirf ek secret URL par milta hai (env REPORT_PATH),
// aur /api/reports/* ke liye owner PIN (x-owner-pin header) zaroori hai.
const REPORT_SECRET = (process.env.REPORT_PATH || '').replace(/[^A-Za-z0-9_-]/g, '') || crypto.randomBytes(16).toString('hex');
if (!process.env.REPORT_PATH) console.warn('[REPORT] REPORT_PATH env set nahi hai. Is run ka temporary secret URL: /' + REPORT_SECRET + ' (restart par badal jayega, env me permanent set karo)');

function checkOwnerPin(pin, cb) {
  db.get("SELECT admin_pin FROM settings WHERE id = 1", [], (err, row) => {
    const real = (row && row.admin_pin) ? row.admin_pin : '8361';
    cb(!err && typeof pin === 'string' && pin !== '' && pin === real);
  });
}

// ---- OWNER GUARD ----
// Owner-only API routes need the owner PIN in the x-owner-pin header. W = writes only (POST/PUT/PATCH/DELETE), ALL = every method.
// Customer ordering, POS/kitchen/kiosk day-to-day routes stay open on purpose.
const OWNER_RULES = [
  { m: 'W', re: /^\/(menu|categories|addon-groups|variation-masters|upsells|floor-tables|riders)(\/|$)/ },
  { m: 'W', re: /^\/(reorder|upload|settings|settings\/config)$/ },
  { m: 'W', re: /^\/inventory(\/|$)/ },
  { m: 'ALL', re: /^\/(staff|staff-advances|staff-adjustments|payroll|whatsapp|expenses|system|reports)(\/|$)/ },
  { m: 'ALL', re: /^\/customers$/ },
  { m: 'ALL', re: /^\/(coupon-admin|loyalty-admin|feedback-admin|table-qr-admin)(\/|$)/ },
  { m: 'ALL', re: /^\/attendance(?:$|\/(?!punch$))/ },
  { m: 'ALL', re: /^\/paytm\/callback-log$/ }
];
const pinFails = new Map(); // ip -> { n, t }
const PIN_MAX_FAILS = 10, PIN_WINDOW_MS = 15 * 60 * 1000;
function clientIp(req) { const x = (req.get('x-forwarded-for') || '').split(',').map(s => s.trim()).filter(Boolean); return x.length ? x[x.length - 1] : req.socket.remoteAddress; }
function pinBlocked(req) { const f = pinFails.get(clientIp(req)); return !!f && f.n >= PIN_MAX_FAILS && Date.now() - f.t < PIN_WINDOW_MS; }
function pinFailed(req) { const ip = clientIp(req), f = pinFails.get(ip); pinFails.set(ip, (!f || Date.now() - f.t >= PIN_WINDOW_MS) ? { n: 1, t: Date.now() } : { n: f.n + 1, t: f.t }); }
function pinOk(req) { pinFails.delete(clientIp(req)); }
setInterval(() => { const now = Date.now(); pinFails.forEach((f, ip) => { if (now - f.t >= PIN_WINDOW_MS) pinFails.delete(ip); }); }, PIN_WINDOW_MS).unref();
app.use('/api', (req, res, next) => {
  const isWrite = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  if (req.method === 'OPTIONS' || !OWNER_RULES.some(r => r.re.test(req.path) && (r.m === 'ALL' || isWrite))) return next();
  if (pinBlocked(req)) return res.status(429).json({ error: 'Too many wrong PIN attempts. 15 minute baad try karein.' });
  checkOwnerPin(req.get('x-owner-pin'), (ok) => { if (ok) { pinOk(req); return next(); } if (req.get('x-owner-pin')) pinFailed(req); res.status(401).json({ error: 'Owner PIN required' }); });
});

app.use('/api/reports', (req, res, next) => {
  checkOwnerPin(req.get('x-owner-pin'), (ok) => ok ? next() : res.status(401).json({ error: 'Owner PIN required' }));
});

app.post('/api/report-location', (req, res) => {
  checkOwnerPin(req.body && req.body.pin, (ok) => ok ? res.json({ path: '/' + REPORT_SECRET }) : res.status(401).json({ error: 'Invalid PIN' }));
});

app.get('/' + REPORT_SECRET, (req, res) => res.sendFile(path.join(__dirname, 'private', 'report.html')));
app.get('/' + REPORT_SECRET + '/all', (req, res) => res.sendFile(path.join(__dirname, 'private', 'reports-all.html')));

// PWA manifest: install icon = receipt logo from Settings (falls back to static public/manifest.json icons)
app.get('/manifest.json', async (req, res, next) => {
  try {
    const m = JSON.parse(require('fs').readFileSync(path.join(__dirname, 'public', 'manifest.json'), 'utf8'));
    m.id = '/index.html'; // POS ki apni identity; Kitchen app ka alag id/scope hai
    m.scope = '/index.html'; // '/' scope kitchen/rider/punch ke URLs bhi POS app me khol deta tha
    const logo = ((await getSettingsConfig()).receipt || {}).logo;
    if (logo) {
      const type = /\.webp$/i.test(logo) ? 'image/webp' : /\.jpe?g$/i.test(logo) ? 'image/jpeg' : 'image/png';
      m.icons = ['192x192', '512x512'].map(sizes => ({ src: logo, sizes, type, purpose: 'any' }));
    }
    res.setHeader('Content-Type', 'application/manifest+json');
    res.setHeader('Cache-Control', 'no-cache');
    res.send(JSON.stringify(m));
  } catch (e) { next(); }
});
// Customer display POS app ke scope (/index.html) ke andar serve hota hai, taaki installed POS me bahar ka browser-bar na aaye
app.get('/index.html/customer', (req, res) => res.sendFile(path.join(__dirname, 'public', 'customer.html')));
// Rider PWA manifest: start_url keeps the rider's own token so the installed app opens straight to their orders
app.get('/rider-manifest.json', async (req, res) => {
  const t = String(req.query.t || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 64);
  const rider = await riderByToken(t).catch(() => null);
  const logo = ((await getSettingsConfig().catch(() => ({}))).receipt || {}).logo;
  const type = logo ? (/\.webp$/i.test(logo) ? 'image/webp' : /\.jpe?g$/i.test(logo) ? 'image/jpeg' : 'image/png') : 'image/png';
  const src = logo || 'https://cdn-icons-png.flaticon.com/512/2972/2972185.png';
  res.setHeader('Content-Type', 'application/manifest+json');
  res.setHeader('Cache-Control', 'no-cache');
  res.json({
    name: 'Delivery Rider' + (rider ? ' - ' + rider.name : ''), short_name: 'Rider',
    id: '/rider.html?t=' + t, start_url: '/rider.html?t=' + t, scope: '/rider.html', display: 'standalone', prefer_related_applications: false,
    background_color: '#f3f4f6', theme_color: '#f97316',
    icons: ['192x192', '512x512'].map(sizes => ({ src, sizes, type, purpose: 'any' }))
  });
});

// Kitchen display PWA manifest: installed app opens straight to kitchen.html
app.get('/kitchen-manifest.json', async (req, res) => {
  const logo = ((await getSettingsConfig().catch(() => ({}))).receipt || {}).logo;
  const type = logo ? (/\.webp$/i.test(logo) ? 'image/webp' : /\.jpe?g$/i.test(logo) ? 'image/jpeg' : 'image/png') : 'image/png';
  const src = logo || 'https://cdn-icons-png.flaticon.com/512/1046/1046784.png';
  res.setHeader('Content-Type', 'application/manifest+json');
  res.setHeader('Cache-Control', 'no-cache');
  res.json({
    name: 'Kitchen Display (KOT)', short_name: 'Kitchen',
    id: '/kitchen.html', start_url: '/kitchen.html', scope: '/kitchen.html', display: 'standalone', prefer_related_applications: false,
    background_color: '#f1f5f9', theme_color: '#f97316',
    icons: ['192x192', '512x512'].map(sizes => ({ src, sizes, type, purpose: 'any' }))
  });
});

// Punch In/Out PWA manifest: installed app opens straight to punch.html
app.get('/punch-manifest.json', async (req, res) => {
  const logo = ((await getSettingsConfig().catch(() => ({}))).receipt || {}).logo;
  const type = logo ? (/\.webp$/i.test(logo) ? 'image/webp' : /\.jpe?g$/i.test(logo) ? 'image/jpeg' : 'image/png') : 'image/png';
  const src = logo || 'https://cdn-icons-png.flaticon.com/512/1046/1046784.png';
  res.setHeader('Content-Type', 'application/manifest+json');
  res.setHeader('Cache-Control', 'no-cache');
  res.json({
    name: 'Staff Punch In / Out', short_name: 'Punch',
    id: '/punch.html', start_url: '/punch.html', scope: '/punch.html', display: 'standalone', prefer_related_applications: false,
    background_color: '#111827', theme_color: '#111827',
    icons: ['192x192', '512x512'].map(sz => ({ src, sizes: sz, type, purpose: 'any' }))
  });
});

// Static directories setup for public and uploads
// Table QR (a real table, not the website Dine-In "WEB-" table) scanned in a browser: send the customer to the app download page (/app: Play Store on Android, App Store on iPhone).
// Inside our own apps the page still opens normally. Add &web=1 to a QR link to open the ordering page anyway (staff testing). Env TABLE_QR_REDIRECT=off turns this off.
const OUR_APP_UA = /VishalFoodiezApp|^Mozilla\/5\.0 \(Linux; Android 14; Mobile\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/128\.0\.0\.0 Mobile Safari\/537\.36$|^Mozilla\/5\.0 \(iPhone; CPU iPhone OS 17_5 like Mac OS X\) AppleWebKit\/605\.1\.15 \(KHTML, like Gecko\) Version\/17\.5 Mobile\/15E148 Safari\/604\.1$/;
// true when the request comes from our own Android / iOS app (its user agent). Also called with the small request-like object the Razorpay / Paytm flows pass (headers only, no get()).
const isAppRequest = (req) => { try { const ua = (req && typeof req.get === 'function') ? req.get('user-agent') : (req && req.headers && req.headers['user-agent']); return OUR_APP_UA.test(String(ua || '')); } catch (e) { return false; } };
app.get('/table-order.html', (req, res, next) => {
  if (String(process.env.TABLE_QR_REDIRECT || '').toLowerCase() === 'off') return next();
  const t = String(req.query.t || '');
  if (!t || /^WEB-\d{10}$/i.test(t) || req.query.web === '1' || OUR_APP_UA.test(req.get('user-agent') || '')) return next();
  res.redirect(302, '/app');
});
app.use(express.static(path.join(__dirname, 'public'), { setHeaders: (res, p) => { if (/\.html$/i.test(p)) res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); else if (/\.(css|js)$/i.test(p)) res.setHeader('Cache-Control', 'no-cache'); } })); // css / js: the browser asks again every time (304 when unchanged), so a new theme or bot file never stays stale in Safari
// Hot images RAM mein (DB BYTEA har baar na padhna pade); ~60 MB se upar jaye toh sabse purani nikal do
const uploadCache = new Map();
let uploadCacheBytes = 0;
function uploadCacheSet(name, row) {
  if (!row || !row.data || row.data.length > 5 * 1024 * 1024) return;
  uploadCache.set(name, row);
  uploadCacheBytes += row.data.length;
  for (const [k, v] of uploadCache) {
    if (uploadCacheBytes <= 60 * 1024 * 1024) break;
    uploadCache.delete(k); uploadCacheBytes -= v.data.length;
  }
}
app.get('/uploads/:name', (req, res, next) => {
  const hit = uploadCache.get(req.params.name);
  const getRow = cb => hit ? cb(null, hit) : db.get("SELECT mime, data FROM uploaded_files WHERE name = ?", [req.params.name], (err, row) => { if (!err && row) uploadCacheSet(req.params.name, row); cb(err, row); });
  getRow((err, row) => {
    if (err || !row) return next(); // DB mein nahi hai toh purani committed files static se serve hongi
    res.setHeader('Content-Type', row.mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.setHeader('Accept-Ranges', 'bytes'); // video (kiosk welcome background) ko seek/loop ke liye Range chahiye
    const buf = row.data, m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? parseInt(m[1], 10) : Math.max(0, buf.length - parseInt(m[2], 10));
      let end = m[1] && m[2] ? Math.min(parseInt(m[2], 10), buf.length - 1) : buf.length - 1;
      if (start >= buf.length || start > end) { res.setHeader('Content-Range', 'bytes */' + buf.length); return res.status(416).end(); }
      res.status(206).setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + buf.length);
      res.setHeader('Content-Length', end - start + 1);
      return res.end(buf.subarray(start, end + 1));
    }
    res.send(buf);
  });
});
app.use('/uploads', express.static(path.join(__dirname, 'public', 'uploads')));

// Kiosk tray animation: CDN photos ke headers me CORS nahi hai, isliye canvas me padhne ke liye same-origin proxy (sirf allowlisted CDN host)
const IMG_PROXY_HOSTS = new Set(['cdn.tadkatech.in']);
const imgProxyCache = new Map(); // url -> { type, buf, t }  (chhota in-memory cache; Map insertion order se sabse purani entry pehle hatti hai)
const IMG_PROXY_MAX = 150, IMG_PROXY_TTL = 24 * 60 * 60 * 1000;
app.get('/img-proxy', async (req, res) => {
  try {
    const u = new URL(String(req.query.u || ''));
    if (u.protocol !== 'https:' || !IMG_PROXY_HOSTS.has(u.hostname)) return res.status(400).end();
    let hit = imgProxyCache.get(u.href);
    if (hit && Date.now() - hit.t > IMG_PROXY_TTL) { imgProxyCache.delete(u.href); hit = null; }
    if (!hit) {
      const r = await fetch(u.href, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      const type = r.headers.get('content-type') || '';
      if (!r.ok || !type.startsWith('image/')) return res.status(502).end();
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > 8 * 1024 * 1024) return res.status(413).end();
      hit = { type, buf, t: Date.now() };
      imgProxyCache.set(u.href, hit);
      if (imgProxyCache.size > IMG_PROXY_MAX) imgProxyCache.delete(imgProxyCache.keys().next().value);
    }
    res.setHeader('Content-Type', hit.type);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.send(hit.buf);
  } catch (e) { res.status(502).end(); }
});

// Real-time Live Cart Storage for Customer Facing Display
let liveCustomerCart = {
  items: [],
  subtotal: 0,
  discount: 0,
  gst: 0,
  total: 0,
  orderType: 'Dine-In',
  tableNo: ''
};

// Images ko Postgres mein store karte hain (Render ka disk har deploy par wipe ho jata hai)
db.run("CREATE TABLE IF NOT EXISTS uploaded_files (name TEXT PRIMARY KEY, mime TEXT, data BYTEA)", (err) => {
  if (err) console.error('uploaded_files table error:', err.message);
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
// Server start hone ke 30s baad purani badi images (>150 KB) ko ek-ek karke 900px WebP mein compress kar do (naam wahi rehta hai, links nahi tootte).
// Sirf tab save hota hai jab nayi file chhoti ho; compress ho chuki images dobara filter mein nahi aati.
setTimeout(async () => {
  const q = (sql, params) => new Promise((resolve, reject) => db.all(sql, params || [], (e, rows) => e ? reject(e) : resolve(rows)));
  try {
    // 'optimized' = already checked once (compressed, or not worth it): never download it again on later restarts (Neon bandwidth)
    await q("ALTER TABLE uploaded_files ADD COLUMN IF NOT EXISTS optimized BOOLEAN DEFAULT FALSE");
    const list = await q("SELECT name FROM uploaded_files WHERE mime ~* '^image/(png|jpe?g|webp)$' AND length(data) > 150000 AND optimized IS NOT TRUE ORDER BY length(data) DESC");
    // photos of the kiosk welcome slideshow fill the whole screen: keep them at 1920px, everything else 900px
    let welcome = '';
    try { welcome = String(((await q("SELECT config FROM settings WHERE id = 1"))[0] || {}).config || ''); } catch (e) { welcome = ''; }
    let before = 0, after = 0, n = 0, failed = 0;
    for (const r of list) {
      try { // one bad file must not stop the rest
        const [f] = await q("SELECT data FROM uploaded_files WHERE name = ?", [r.name]);
        if (!f) continue;
        const px = welcome.includes(r.name) ? 1920 : 900;
        const out = await sharp(f.data).rotate().resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
        if (out.length >= f.data.length * 0.9) { await q("UPDATE uploaded_files SET optimized = TRUE WHERE name = ? RETURNING name", [r.name]); continue; }
        await q("UPDATE uploaded_files SET mime = 'image/webp', data = ?, optimized = TRUE WHERE name = ? RETURNING name", [out, r.name]);
        const c = uploadCache.get(r.name); if (c) { uploadCacheBytes -= c.data.length; uploadCache.delete(r.name); }
        before += f.data.length; after += out.length; n++;
      } catch (e) { failed++; console.error('[images] ' + r.name + ' compress fail:', e.message); try { await q("UPDATE uploaded_files SET optimized = TRUE WHERE name = ? RETURNING name", [r.name]); } catch (e2) {} }
      await new Promise(ok => setTimeout(ok, 200));
    }
    if (n || failed) console.log('[images] ' + n + ' purani images compress hui: ' + (before / 1048576).toFixed(1) + ' MB -> ' + (after / 1048576).toFixed(1) + ' MB' + (failed ? ' (' + failed + ' fail)' : ''));
  } catch (e) { console.error('[images] auto-compress fail:', e.message); }
}, 30000);
const uploadExcel = multer({ dest: 'uploads/' });

app.post('/api/upload', upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
  let ext = path.extname(req.file.originalname), mime = req.file.mimetype, buf = req.file.buffer;
  // Kiosk/website par tile chhote dikhte hain: bade photo ko 900px WebP bana do (GIF/SVG/video jaisa tha waisa)
  if (/^image\/(png|jpe?g|webp)$/i.test(mime)) {
    // kind=welcome: the kiosk welcome slideshow fills the whole screen, so it keeps 1920px (menu photos / logos stay 900px)
    const px = (req.body && req.body.kind) === 'welcome' ? 1920 : 900;
    try { buf = await sharp(buf).rotate().resize({ width: px, height: px, fit: 'inside', withoutEnlargement: true }).webp({ quality: px > 900 ? 85 : 80 }).toBuffer(); ext = '.webp'; mime = 'image/webp'; }
    catch (e) { console.error('image resize failed, original save kiya:', e.message); buf = req.file.buffer; }
  }
  const name = Date.now() + '-' + Math.round(Math.random() * 1E9) + ext;
  db.run("INSERT INTO uploaded_files (name, mime, data) VALUES (?, ?, ?) RETURNING name", [name, mime, buf], (err) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ imageUrl: '/uploads/' + name });
  });
});

// ================= EXCEL MENU IMPORT API =================
app.post('/api/menu/import-excel', uploadExcel.single('menuFile'), async (req, res) => {
  if (!req.file) return res.status(400).json({ success: false, error: 'No file uploaded' });
  try {
    const workbook = XLSX.readFile(req.file.path);
    const parsed = menuImport.parseWorkbook(workbook, XLSX);
    if (!parsed.items.length && !parsed.categories.length) {
      return res.status(400).json({ success: false, error: '"Categories" ya "Menu Items" sheet nahi mili ya khali hai' });
    }
    const replace = req.body && req.body.mode === 'replace';
    const summary = await menuImport.applyImport(db, parsed, { replace });
    console.log(`[MENU IMPORT SUCCESS] ${summary.items} items, ${summary.addonGroups} addon groups (${replace ? 'replace' : 'merge'}).`);
    res.json({
      success: true,
      message: `${summary.items} items, ${summary.categories} categories, ${summary.addonGroups} add-on groups import ho gaye`,
      summary,
      warnings: parsed.warnings
    });
  } catch (err) {
    console.error('Import error:', err.message);
    res.status(500).json({ success: false, error: err.message });
  } finally {
    try { fs.unlinkSync(req.file.path); } catch (e) {}
  }
});

// 1. CUSTOMER DISPLAY SYNC APIS
app.post('/api/display/sync', (req, res) => {
  liveCustomerCart = req.body;
  res.json({ success: true });
});

// UPI QR the POS is collecting right now (set by POS index.html while its "Scan & Pay" popup is open); expires by itself so a stuck QR never stays on screen
let liveDisplayQr = null;
app.post('/api/display/qr', (req, res) => {
  const b = req.body || {};
  const img = String(b.qrImage || '');
  liveDisplayQr = !b.clear && /^data:image\/png;base64,[A-Za-z0-9+\/=]+$/.test(img) && img.length < 200000
    ? { qrImage: img, amount: Math.round((Number(b.amount) || 0) * 100) / 100, until: Date.now() + 6 * 60 * 1000 } : null;
  res.json({ success: true });
});
app.get('/api/display/current', (req, res) => {
  if (liveDisplayQr && liveDisplayQr.until < Date.now()) liveDisplayQr = null;
  res.json(Object.assign({}, liveCustomerCart, { qr: liveDisplayQr ? { qrImage: liveDisplayQr.qrImage, amount: liveDisplayQr.amount } : null }));
});

// 2. HARDWARE ZERO-PAPER CASH DRAWER PULSE
const triggerDrawerKick = (req, res) => {
  const psCommand = `powershell -NoProfile -Command "$bytes = [byte[]](0x1B,0x70,0x01,0x19,0xFA); $path = [System.IO.Path]::Combine($env:TEMP, 'kick.bin'); [System.IO.File]::WriteAllBytes($path, $bytes); Get-Content -Path $path -Encoding Byte -Raw | Out-Printer -Name 'Posiflex PP8803 Printerrr'; Remove-Item $path -ErrorAction SilentlyContinue"`;

  exec(psCommand, (error) => {
    if (error) {
      console.error('[DRAWER ERROR]:', error.message);
      return res.status(500).json({ success: false, message: 'Drawer trigger error', error: error.message });
    }
    console.log('[DRAWER SUCCESS]: Raw pulse sent to Posiflex PP8803 Printerrr');
    res.json({ success: true });
  });
};

app.post('/api/drawer/open', triggerDrawerKick);
app.post('/api/open-drawer', triggerDrawerKick);

// ================= CLOUD PRINT QUEUE FOR LOCAL POWERSHELL AGENT =================
let cloudPrintQueue = [];

// The kitchen printer's IP comes from the KDS settings and travels with the job, so changing it there is enough (the POS exe prints to job.printer_ip).
// Only a private LAN address is accepted: the exe connects to it from the billing PC.
const lanIp = (v) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(v || '').trim());
  if (!m) return '';
  const o = m.slice(1).map(Number);
  if (o.some(x => x > 255)) return '';
  return (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) ? o.join('.') : '';
};
const PRINT_JOB_TTL_MS = 10 * 60 * 1000;   // a token not printed within 10 minutes is dropped, so old tokens never come out of a printer hours later
app.post('/api/print-ip', (req, res) => {
  const { order_id, table, qty, item_name, addons, time } = req.body;
  
  const newJob = {
    id: Date.now(),
    printer_ip: lanIp(req.body.printer_ip),
    printer_type: req.body.printer_type === 'tspl' ? 'tspl' : '',   // 'tspl' = TSC label printer (one label per unit), else the 3-inch ESC/POS token slip
    food_type: ['veg', 'nonveg', 'egg'].includes(req.body.food_type) ? req.body.food_type : '',   // label printer draws a Veg / Non-Veg / Egg mark
    order_id: order_id,
    table: table || 'Dine-In',
    qty: qty || 1,
    item_name: item_name || '',
    addons: addons || '',
    time: time || new Date().toLocaleTimeString()
  };

  cloudPrintQueue.push(newJob);
  console.log(`[PRINT QUEUE ADDED] Order #${order_id} - ${item_name} added for local agent.`);
  res.json({ success: true, message: 'Job added to queue' });
});

app.get('/api/print/pending-queue', (req, res) => {
  // A job goes to ONE poller (the POS exe or the old printer agent, whichever asks first); if it is not acknowledged within 60s it is offered again (print failed)
  const now = Date.now();
  cloudPrintQueue = cloudPrintQueue.filter(j => now - j.id < PRINT_JOB_TTL_MS);
  // A job that names its printer (KDS printer IP / type) is only handed to the POS exe that understands it (1.0.12+ asks with ?v=<version>).
  // An old exe / printer agent running somewhere else would print it on its own hardcoded printer, so it must not get those jobs.
  const verNum = (s) => String(s || '').split('.').reduce((n, x) => n * 1000 + (parseInt(x, 10) || 0), 0);
  const smart = verNum(req.query.v) >= verNum('1.0.12');
  const jobs = cloudPrintQueue.filter(j => (!j.claimedAt || now - j.claimedAt > 60000) && (smart || !(j.printer_ip || j.printer_type)));
  jobs.forEach(j => { j.claimedAt = now; console.log(`[PRINT] job #${j.id} (order ${j.order_id}) -> poller v=${req.query.v || 'old'} from ${req.ip}, printer ${j.printer_ip || '(poller default)'}${j.printer_type ? ' ' + j.printer_type : ''}`); });
  res.json({ success: true, jobs });
});

// Local printer jobs (cash drawer kick / bill print): the POS page posts here (staff login required) and the printer agent on the billing PC
// polls /local-queue, so nothing depends on the browser being allowed to reach http://127.0.0.1 (Chrome blocks that unless the user grants "local network access").
let localPrintJobs = [], localPrintSeq = 0;
const pruneLocalJobs = () => { const old = Date.now() - 120000; localPrintJobs = localPrintJobs.filter(j => j.at > old).slice(-30); };
app.post('/api/print/local', (req, res) => {
  const type = String((req.body || {}).type || '');
  if (type !== 'drawer' && type !== 'bill') return res.status(400).json({ success: false });
  const html = type === 'bill' ? String(req.body.html || '') : '';
  if (type === 'bill' && (!html || html.length > 1500000)) return res.status(400).json({ success: false });
  pruneLocalJobs();
  const id = crypto.randomBytes(12).toString('hex') + (++localPrintSeq); // unguessable: the agent fetches the bill html by this id without a login
  localPrintJobs.push({ id, type, html, at: Date.now() });
  res.json({ success: true });
});
app.get('/api/print/local-queue', (req, res) => {
  pruneLocalJobs();
  res.json({ success: true, jobs: localPrintJobs.map(j => ({ id: j.id, type: j.type })) });
  localPrintJobs = localPrintJobs.filter(j => j.type === 'bill'); // drawer kicks are handed out once; bills stay until fetched (see local-job)
});
app.get('/api/print/local-job/:id', (req, res) => {
  const job = localPrintJobs.find(j => j.id === req.params.id && j.type === 'bill');
  if (!job) return res.status(404).json({ success: false });
  localPrintJobs = localPrintJobs.filter(j => j !== job);
  res.json({ success: true, html: job.html });
});

app.post('/api/print/acknowledge', (req, res) => {
  const { jobId } = req.body;
  cloudPrintQueue = cloudPrintQueue.filter(job => job.id !== jobId);
  res.json({ success: true });
});

// 3. INTERACTIVE FLOOR PLAN APIS
app.get('/api/floor-tables', (req, res) => {
  db.all("SELECT * FROM floor_tables ORDER BY id ASC", [], async (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!rows || rows.length === 0) {
      for (let i = 1; i <= 8; i++) {
        await new Promise((resolve) => {
          db.run(
            "INSERT INTO floor_tables (table_no, x, y, seats) VALUES (?, ?, ?, ?)",
            [`T-${i}`, ((i - 1) % 4) * 120 + 20, Math.floor((i - 1) / 4) * 100 + 20, 4],
            () => resolve()
          );
        });
      }
      db.all("SELECT * FROM floor_tables ORDER BY id ASC", [], (err2, rows2) => res.json(rows2 || []));
    } else {
      res.json(rows);
    }
  });
});

app.post('/api/floor-tables/save-positions', async (req, res) => {
  const { tables } = req.body;
  if (Array.isArray(tables)) {
    for (const t of tables) {
      await new Promise((resolve) => {
        db.run("UPDATE floor_tables SET x = ?, y = ? WHERE id = ?", [t.x, t.y, t.id], () => resolve());
      });
    }
  }
  res.json({ success: true });
});

app.post('/api/floor-tables', (req, res) => {
  const { table_no, seats, x, y } = req.body;
  db.all(
    "INSERT INTO floor_tables (table_no, seats, x, y) VALUES (?, ?, ?, ?) RETURNING id",
    [table_no, seats || 4, x || 20, y || 20],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      const id = result && result[0] ? result[0].id : null;
      res.json({ success: true, id });
    }
  );
});

app.delete('/api/floor-tables/:id', (req, res) => {
  db.run("DELETE FROM floor_tables WHERE id = ?", [req.params.id], () => res.json({ success: true }));
});

// ================= CATEGORIES APIS =================
app.get('/api/categories', (req, res) => {
  db.all("SELECT * FROM categories ORDER BY COALESCE(sort_order, 0), id ASC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/categories', (req, res) => {
  const { name, image } = req.body;
  if (!name) return res.status(400).json({ error: 'Category name is required' });
  db.run("INSERT INTO categories (name, image) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET image = COALESCE(NULLIF(excluded.image, ''), categories.image)", [name.trim(), image || ''], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true, id: this.lastID });
  });
});

app.put('/api/categories/:id', (req, res) => {
  const b = req.body || {};
  const image = typeof b.image === 'string' ? b.image : null;
  const vis = b.is_visible === undefined ? null : (Number(b.is_visible) ? 1 : 0);
  const oos = b.out_of_stock === undefined ? null : (Number(b.out_of_stock) ? 1 : 0);
  db.run("UPDATE categories SET image = COALESCE(?, image), is_visible = COALESCE(?, is_visible), out_of_stock = COALESCE(?, out_of_stock) WHERE id = ?", [image, vis, oos, req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

app.delete('/api/categories/:id', (req, res) => {
  db.run("DELETE FROM categories WHERE id = ?", [req.params.id], function(err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ================= GLOBAL ADD-ON GROUPS APIS (ROBUST & SAFE) =================
// Admin > Upsells "Cross-sell" rules behave like add-ons: each active rule becomes a virtual add-on group (negative id = -rule id) holding the
// suggested item or every item of the suggested category, and that id is appended to the source item's assigned_addon_groups in /api/menu.
// Kiosk / website / table QR / POS / KDS and the online price validation then treat it exactly like a normal add-on group. Admin (?admin=1) never sees them.
// Menu rows + category flags, rebuilt only when the menu cache is cleared (any write)
async function menuSnapshot() {
  const hit = menuCache.snap;
  if (hit && hit.version === menuCache.version) return hit.data;
  const version = menuCache.version;
  const [menu, cats] = await Promise.all([
    dbAllAsync('SELECT id, name, category, price, image, variations, status, food_type, is_visible, extra_categories, included_items FROM menu ORDER BY COALESCE(sort_order, 0), id', []),
    dbAllAsync('SELECT name, is_visible, out_of_stock FROM categories', [])
  ]);
  const catRow = {}; cats.forEach(c => { catRow[String(c.name).trim()] = c; });
  const data = { menu, catRow };
  if (version === menuCache.version) menuCache.snap = { version, data };
  return data;
}
// Items that come with a free item (Admin > Menu > Included items, e.g. a dip): every such unit gets a Rs.0 "<name> (Included)" line, so the kitchen sees it and the bill lists it.
// Rebuilt from scratch on every create / edit, so changing the quantity (or removing the item) keeps them in step.
const INCLUDED_RE = /\s\(Included\)$/i;
async function withIncludedLines(items) {
  const list = (Array.isArray(items) ? items : []).filter(i => !(i && INCLUDED_RE.test(String(i.name || ''))));
  const snap = await menuSnapshot();
  const byId = new Map(snap.menu.map(m => [Number(m.id), m])), byName = new Map(snap.menu.map(m => [String(m.name).trim().toLowerCase(), m]));
  // A line's name is "<menu name> (size)(add-ons)", and some menu names end in brackets themselves ("Nuggets(8 Pcs)"): try the full name first, then peel one trailing "(...)" at a time.
  // The line's id is only trusted when that menu item's name starts the line's name: lines loaded back from an order (POS edit) carry the order_items row id, not the menu id.
  const menuOf = it => {
    let x = String((it && it.name) || '').trim().toLowerCase();
    for (let n = 0; n < 6 && x; n++) {
      if (byName.has(x)) return byName.get(x);
      const y = x.replace(/\s*\([^()]*\)$/, '').trim();
      if (y === x) break;
      x = y;
    }
    const m = it && it.id ? byId.get(Number(it.id)) : null;
    return m && String(it.name || '').trim().toLowerCase().startsWith(String(m.name).trim().toLowerCase()) ? m : null;
  };
  // each included item goes right after its own item (one line per parent), so the KDS / POS can show it under that item like an add-on
  const out = [];
  list.forEach(it => {
    out.push(it);
    const m = menuOf(it);
    if (!m) return;
    const inc = parseJsonSafe(m.included_items, []);
    if (!Array.isArray(inc)) return;
    inc.forEach(n => { n = String(n || '').trim(); if (n) out.push({ name: n + ' (Included)', qty: Number(it.qty) || 1, price: 0, notes: '', is_exempt: 1 }); });
  });
  return out;
}
// Add-on options built from menu items: one named item, or every item of a category (visible, in stock; same name only once). Price = menu price (lowest size if it has sizes).
function pickMenuAddons(snap, itemName, category, excludeName) {
  const want = String(category || '').trim();
  const seen = new Set(), items = [];
  snap.menu.forEach(m => {
    if (m.name === excludeName || seen.has(m.name)) return;
    if (itemName ? m.name !== itemName : !(String(m.category || '').trim() === want || parseJsonSafe(m.extra_categories, []).map(c => String(c).trim()).includes(want))) return;
    const cr = snap.catRow[String(m.category || '').trim()];
    if (m.status === 'Out of Stock' || m.status === 'unavailable' || (cr && Number(cr.out_of_stock))) return;
    if (!itemName && (Number(m.is_visible) === 0 || (cr && Number(cr.is_visible) === 0))) return;
    const vars = parseJsonSafe(m.variations, []).filter(v => v && v.active !== false);
    const price = vars.length ? Math.min(...vars.map(v => Number(v.price) || 0)) : (Number(m.price) || 0);
    seen.add(m.name);
    items.push({ name: m.name, price, image: m.image || '', food_type: m.food_type || '', available: true });
  });
  return items;
}
// Add-on groups with a source_category (Admin > Add-ons > "Items from category") get their items from that category live
async function expandSourceGroups(rows) {
  if (!(rows || []).some(r => r.source_category)) return rows || [];
  const snap = await menuSnapshot();
  return rows.map(r => r.source_category ? { ...r, items: JSON.stringify(pickMenuAddons(snap, '', r.source_category, '')) } : r);
}

async function crossSellData() {
  const hit = menuCache.cross;
  if (hit && hit.version === menuCache.version) return hit.data;
  const version = menuCache.version;
  const [ups, snap] = await Promise.all([
    dbAllAsync("SELECT * FROM upsells WHERE COALESCE(is_active, 1) = 1 AND COALESCE(as_addon, 0) = 1 AND COALESCE(upsell_type, 'cross_sell') <> 'upgrade' ORDER BY COALESCE(sort_order, 0), id", []),
    menuSnapshot()
  ]);
  const data = { groups: [], byItem: {} };
  ups.forEach(u => {
    const want = String(u.suggested_category || '').trim();
    const items = pickMenuAddons(snap, u.suggested_item, want, u.item_name);
    if (!items.length) return;
    data.groups.push({ id: -Number(u.id), name: u.label || want || u.suggested_item, min_selection: 0, max_selection: Math.max(1, items.length), is_mandatory: 0, sort_order: Number(u.sort_order) || 0, items: JSON.stringify(items) });
    (data.byItem[u.item_name] = data.byItem[u.item_name] || []).push(-Number(u.id));
  });
  if (version === menuCache.version) menuCache.cross = { version, data };
  return data;
}
function applyCrossSell(rows, cs) {
  (rows || []).forEach(r => {
    const ids = cs.byItem[r.name];
    if (!ids || !ids.length) return;
    const add = list => list.concat(ids.filter(id => !list.map(Number).includes(id)));
    r.assigned_addon_groups = JSON.stringify(add(parseJsonSafe(r.assigned_addon_groups, [])));
    const vars = parseJsonSafe(r.variations, []);
    if (vars.some(v => Array.isArray(v.addon_groups) && v.addon_groups.length)) {   // a size with its own add-on groups replaces the item's, so it needs the cross-sell group too
      vars.forEach(v => { if (Array.isArray(v.addon_groups) && v.addon_groups.length) v.addon_groups = add(v.addon_groups); });
      r.variations = JSON.stringify(vars);
    }
  });
}

app.get('/api/addon-groups', (req, res) => {
  db.all("SELECT * FROM addon_groups ORDER BY COALESCE(sort_order, 0), id DESC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    expandSourceGroups(rows).catch(() => rows || []).then(list => {
      if (req.query.admin === '1') return res.json(list);
      crossSellData().then(cs => res.json(list.concat(cs.groups)), () => res.json(list));
    });
  });
});

app.post('/api/addon-groups', (req, res) => {
  const { name, min_selection, max_selection, is_mandatory, selection_type, items, source_category } = req.body;
  
  db.run(
    `INSERT INTO addon_groups (name, min_selection, max_selection, is_mandatory, items, source_category) VALUES (?, ?, ?, ?, ?, ?)`,
    [
      name || 'New Group', 
      min_selection !== undefined ? min_selection : 0, 
      max_selection !== undefined ? max_selection : 5, 
      is_mandatory ? 1 : 0, 
      JSON.stringify(source_category ? [] : (items || [])),
      String(source_category || '').trim() || null
    ],
    function (err) {
      if (err) {
        console.error('Addon group insert error:', err.message);
        return res.status(500).json({ error: err.message });
      }
      res.json({ success: true, id: this.lastID || 1 });
    }
  );
});

app.put('/api/addon-groups/:id', (req, res) => {
  const { name, min_selection, max_selection, is_mandatory, items, source_category } = req.body;
  db.run(
    `UPDATE addon_groups SET name = ?, min_selection = ?, max_selection = ?, is_mandatory = ?, items = ?, source_category = ? WHERE id = ?`,
    [name || 'New Group', min_selection || 0, max_selection || 5, is_mandatory ? 1 : 0, JSON.stringify(source_category ? [] : (items || [])), String(source_category || '').trim() || null, req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

app.delete('/api/addon-groups/:id', (req, res) => {
  db.run("DELETE FROM addon_groups WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// 5. VARIATION SETS MASTER APIS
app.get('/api/variation-masters', (req, res) => {
  db.all("SELECT * FROM variation_masters ORDER BY COALESCE(sort_order, 0), id DESC", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/variation-masters', (req, res) => {
  const { name, options } = req.body;
  db.all(
    "INSERT INTO variation_masters (name, options) VALUES (?, ?) RETURNING id",
    [name, JSON.stringify(options || [])],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      const id = result && result[0] ? result[0].id : null;
      res.json({ success: true, id });
    }
  );
});

app.put('/api/variation-masters/:id', (req, res) => {
  const { name, options } = req.body;
  db.run(
    "UPDATE variation_masters SET name = ?, options = ? WHERE id = ?",
    [name, JSON.stringify(options || []), req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

app.delete('/api/variation-masters/:id', (req, res) => {
  db.run("DELETE FROM variation_masters WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

app.post('/api/menu/assign-variations-category', (req, res) => {
  const { category, variations } = req.body;
  db.run(
    "UPDATE menu SET variations = ? WHERE category = ?",
    [JSON.stringify(variations || []), category],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

// 6. MENU APIS
app.get('/api/menu', (req, res) => {
  const key = req.query.admin === '1' ? 'admin' : 'public';
  const hit = menuCache.entries[key];
  if (hit && Date.now() - hit.at < MENU_CACHE_TTL_MS) return res.type('json').send(hit.body);
  const version = menuCache.version;
  db.all('SELECT name, sort_order FROM categories', [], (cErr, catRows) => {
  const catRank = {};
  (catRows || []).forEach(c => { catRank[c.name] = c.sort_order == null ? 0 : Number(c.sort_order); });
  db.all(`SELECT m.* FROM menu m LEFT JOIN categories c ON c.name = m.category
          ORDER BY COALESCE(c.sort_order, 9999), m.category, COALESCE(m.sort_order, 0), m.name`, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    // Inactive ("Off") variants are hidden from POS/kiosk/QR; admin asks for everything with ?admin=1.
    if (key !== 'admin') {
      // An item with extra categories also appears under each of them (same id, other category) on POS / kiosk / QR menus.
      const extra = [];
      (rows || []).forEach(r => {
        try {
          const cats = JSON.parse(r.extra_categories || '[]');
          if (Array.isArray(cats)) cats.forEach(c => { if (c && c !== r.category) extra.push({ ...r, category: c }); });
        } catch (e) {}
      });
      if (extra.length) {
        // same order as the SQL above, so the extra copies land under their category's rank (not at the end of the list)
        const rank = c => (c in catRank ? catRank[c] : 9999);
        rows = rows.concat(extra).sort((a, b) =>
          rank(a.category) - rank(b.category) || String(a.category).localeCompare(String(b.category)) ||
          (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0) || String(a.name).localeCompare(String(b.name)));
      }
      (rows || []).forEach(r => {
        try {
          const vars = JSON.parse(r.variations || '[]');
          if (vars.some(v => v.active === false)) r.variations = JSON.stringify(vars.filter(v => v.active !== false));
        } catch (e) {}
      });
    }
    const finish = cs => {
      if (cs) applyCrossSell(rows, cs);
      const body = JSON.stringify(rows || []);
      if (version === menuCache.version) menuCache.entries[key] = { at: Date.now(), body };
      res.type('json').send(body);
    };
    if (key === 'admin') return finish(null);
    crossSellData().then(finish, () => finish(null));
  });
  });
});

// food_type: 'veg' | 'nonveg' | 'egg' (anything else = not set, no icon shown)
function cleanExtraCats(v, primary) {
  const list = Array.isArray(v) ? v : [];
  return [...new Set(list.map(c => String(c || '').trim()).filter(c => c && c !== primary))];
}
function cleanFoodType(v) {
  const t = String(v || '').toLowerCase();
  return ['veg', 'nonveg', 'egg'].includes(t) ? t : null;
}

app.post('/api/menu', (req, res) => {
  const { name, category, price, stock, image, variations, assigned_addon_groups, is_exempt, is_visible, food_type, extra_categories } = req.body;
  db.all(
    `INSERT INTO menu (name, category, price, stock, image, variations, assigned_addon_groups, is_exempt, is_visible, food_type, extra_categories) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
    [name, category || 'General', price, stock || 50, image || '', JSON.stringify(variations || []), JSON.stringify(assigned_addon_groups || []), is_exempt ? 1 : 0, is_visible === undefined ? 1 : (is_visible ? 1 : 0), cleanFoodType(food_type), JSON.stringify(cleanExtraCats(extra_categories, category || 'General'))],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      const id = result && result[0] ? result[0].id : null;
      res.json({ success: true, id });
    }
  );
});

app.put('/api/menu/:id', (req, res) => {
  const { name, category, price, stock, image, variations, assigned_addon_groups, is_exempt, is_visible,
          description, tags, allergens, is_featured, send_to_kds, status, food_type, extra_categories, included_items } = req.body;
  // Fields that are not sent stay as they are (the POS edit form only sends name/category/price/stock).
  const opt = v => (v === undefined ? null : v);
  const optJson = v => (v === undefined ? null : JSON.stringify(v || []));
  const optFlag = v => (v === undefined ? null : (v ? 1 : 0));
  db.run(
    `UPDATE menu SET name = COALESCE(?, name), category = COALESCE(?, category), price = COALESCE(?, price), stock = COALESCE(?, stock),
       image = COALESCE(?, image), variations = COALESCE(?, variations), assigned_addon_groups = COALESCE(?, assigned_addon_groups),
       is_exempt = COALESCE(?, is_exempt), is_visible = COALESCE(?, is_visible),
       description = COALESCE(?, description), tags = COALESCE(?, tags), allergens = COALESCE(?, allergens),
       is_featured = COALESCE(?, is_featured), send_to_kds = COALESCE(?, send_to_kds), status = COALESCE(?, status),
       food_type = CASE WHEN ? THEN ? ELSE food_type END,
       extra_categories = CASE WHEN ? THEN ? ELSE extra_categories END,
       included_items = CASE WHEN ? THEN ? ELSE included_items END,
       updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [opt(name), opt(category), opt(price), opt(stock), opt(image), optJson(variations), optJson(assigned_addon_groups), optFlag(is_exempt), optFlag(is_visible),
     opt(description), optJson(tags), optJson(allergens), optFlag(is_featured), optFlag(send_to_kds), opt(status), food_type !== undefined, cleanFoodType(food_type),
     extra_categories !== undefined, JSON.stringify(cleanExtraCats(extra_categories, category)),
     included_items !== undefined, JSON.stringify((Array.isArray(included_items) ? included_items : []).map(n => String(n || '').trim().slice(0, 80)).filter(Boolean).slice(0, 5)), req.params.id],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true });
    }
  );
});

// Sales stats for one menu item (matched by order_item name; variant names are stored as "Item (Variant)").
app.get('/api/menu/:id/performance', (req, res) => {
  db.all("SELECT name FROM menu WHERE id = ?", [req.params.id], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    if (!rows || !rows[0]) return res.status(404).json({ error: 'Item not found' });
    const name = rows[0].name;
    const stat = (since) => new Promise(resolve => {
      db.all(`SELECT COUNT(DISTINCT oi.order_id) AS orders, COALESCE(SUM(oi.qty), 0) AS qty, COALESCE(SUM(oi.qty * oi.price), 0) AS revenue
              FROM order_items oi JOIN orders o ON o.id = oi.order_id
              WHERE (oi.name = ? OR oi.name LIKE ?) AND o.created_at >= ${since} AND COALESCE(o.status, '') NOT IN ('CANCELLED', 'HOLD')`,
        [name, name + ' (%'], (e, r) => resolve(e || !r || !r[0] ? { orders: 0, qty: 0, revenue: 0 } : r[0]));
    });
    Promise.all([stat("date_trunc('week', CURRENT_TIMESTAMP)"), stat("date_trunc('month', CURRENT_TIMESTAMP)")])
      .then(([week, month]) => res.json({ week, month }));
  });
});

app.delete('/api/menu/:id', (req, res) => {
  db.run("DELETE FROM menu WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ================= REORDER (drag & drop / arrows) =================
// Body: { table, ids: [id, id, ...] } - sort_order becomes the position in ids (1-based).
const REORDERABLE = ['menu', 'categories', 'addon_groups', 'variation_masters', 'upsells'];
app.post('/api/reorder', async (req, res) => {
  const { table, ids } = req.body || {};
  if (!REORDERABLE.includes(table) || !Array.isArray(ids)) return res.status(400).json({ error: 'Invalid reorder request' });
  try {
    for (let i = 0; i < ids.length; i++) {
      await new Promise((resolve, reject) => db.run(`UPDATE ${table} SET sort_order = ? WHERE id = ?`, [i + 1, Number(ids[i])], e => (e ? reject(e) : resolve())));
    }
    res.json({ success: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ================= UPSELLS =================
app.get('/api/upsells', (req, res) => {
  db.all("SELECT * FROM upsells ORDER BY sort_order, id", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/upsells', (req, res) => {
  const { item_name, upsell_type, suggested_item, suggested_category, label, sort_order, is_active, as_addon } = req.body;
  const type = upsell_type === 'upgrade' ? 'upgrade' : 'cross_sell';
  if (!item_name) return res.status(400).json({ error: 'Item name zaroori hai' });
  if (!!suggested_item === !!suggested_category) return res.status(400).json({ error: 'Suggested item ya suggested category me se sirf ek do' });
  if (type === 'upgrade' && !suggested_item) return res.status(400).json({ error: 'Upgrade ke liye suggested item chahiye' });
  db.run(
    "INSERT INTO upsells (item_name, upsell_type, suggested_item, suggested_category, label, sort_order, is_active, as_addon) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [item_name, type, suggested_item || '', suggested_category || '', label || '', sort_order || 0, is_active === undefined ? 1 : (is_active ? 1 : 0), type === 'cross_sell' && as_addon ? 1 : 0],
    function (err) {
      if (err) return res.status(500).json({ error: err.message });
      res.json({ success: true, id: this.lastID });
    }
  );
});

app.put('/api/upsells/:id', (req, res) => {
  const active = req.body.is_active === undefined ? null : (req.body.is_active ? 1 : 0);
  const addon = req.body.as_addon === undefined ? null : (req.body.as_addon ? 1 : 0);
  db.run("UPDATE upsells SET is_active = COALESCE(?, is_active), as_addon = COALESCE(?, as_addon) WHERE id = ?", [active, addon, req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

app.delete('/api/upsells/:id', (req, res) => {
  db.run("DELETE FROM upsells WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ================= KIOSK "CAN WE SUGGEST?" ITEMS =================
app.get('/api/kiosk-suggestions', (req, res) => {
  db.all("SELECT * FROM kiosk_suggestions ORDER BY sort_order, id", [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});

app.post('/api/kiosk-suggestions', (req, res) => {
  const name = String((req.body || {}).item_name || '').trim();
  if (!name) return res.status(400).json({ error: 'Item name zaroori hai' });
  db.run("INSERT INTO kiosk_suggestions (item_name) VALUES (?) ON CONFLICT (item_name) DO NOTHING", [name], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

app.delete('/api/kiosk-suggestions/:id', (req, res) => {
  db.run("DELETE FROM kiosk_suggestions WHERE id = ?", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ success: true });
  });
});

// ================= INVENTORY & RECIPES (read-only, filled by Excel import) =================
const listTable = (path, sql) => app.get(path, (req, res) => {
  db.all(sql, [], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json(rows || []);
  });
});
listTable('/api/inventory/ingredients', "SELECT * FROM ingredients ORDER BY name");
listTable('/api/inventory/units', "SELECT * FROM units ORDER BY name");
listTable('/api/inventory/suppliers', "SELECT * FROM suppliers ORDER BY name");

app.get('/api/inventory/recipes', (req, res) => {
  db.all("SELECT * FROM recipes ORDER BY item_name", [], (err, recipes) => {
    if (err) return res.status(500).json({ error: err.message });
    db.all("SELECT * FROM recipe_ingredients ORDER BY item_name, line_order, id", [], (err2, lines) => {
      if (err2) return res.status(500).json({ error: err2.message });
      const byItem = {};
      (lines || []).forEach(l => { (byItem[l.item_name] = byItem[l.item_name] || []).push(l); });
      res.json((recipes || []).map(r => Object.assign({}, r, { lines: byItem[r.item_name] || [] })));
    });
  });
});

// TODAY STATS API FOR POS DASHBOARD
app.get('/api/orders/today-stats', (req, res) => {
  const query = `
    SELECT 
      COUNT(*) AS total_orders,
      COALESCE(SUM(total), 0) AS total_sales,
      COALESCE(SUM(CASE WHEN UPPER(status) = 'COMPLETED' THEN 1 ELSE 0 END), 0) as completed_today,
      COALESCE(SUM(CASE WHEN UPPER(order_type) LIKE '%DELIVERY%' THEN 1 ELSE 0 END), 0) as delivery_count,
      COALESCE(SUM(CASE WHEN UPPER(status) LIKE '%VOID%' THEN 1 ELSE 0 END), 0) as void_count
    FROM orders 
    WHERE created_at::date = CURRENT_DATE OR DATE(created_at) = CURRENT_DATE
  `;

  db.get(query, [], (err, row) => {
    if (err) {
      console.error('Today stats error:', err.message);
      return res.json({ total_orders: 0, total_sales: 0, completed_today: 0, delivery_count: 0, void_count: 0 });
    }
    res.json(row || { total_orders: 0, total_sales: 0, completed_today: 0, delivery_count: 0, void_count: 0 });
  });
});

// ================= NEEDS APPROVAL (PENDING ORDERS) APIS =================
app.get('/api/orders/needs-approval', (req, res) => {
  const query = `
    SELECT id, token_no, order_type, table_no, customer_name, customer_phone, total, subtotal, discount, discount_reason, is_complimentary, gst, payment_mode, status, source, via_app, COALESCE(paid_amount, 0) as paid_amount, created_at, delivery_address, delivery_lat, delivery_lng,
           -- which order of this customer (same phone) in the last 30 days this is, like on the live order cards
           (CASE WHEN COALESCE(customer_phone, '') <> '' THEN (SELECT COUNT(*) FROM orders o2 WHERE o2.customer_phone = orders.customer_phone AND o2.id <= orders.id AND o2.created_at >= orders.created_at - INTERVAL '30 days' AND UPPER(COALESCE(o2.status, '')) NOT IN ('VOID', 'CANCELLED')) ELSE 0 END) AS order_no_30d
    FROM orders 
    WHERE UPPER(status) = 'NEEDS_APPROVAL'
    ORDER BY id DESC
  `;

  db.all(query, [], async (err, orders) => {
    if (err) {
      console.error('Needs approval fetch error:', err.message);
      return res.status(500).json({ error: err.message });
    }
    if (!orders || orders.length === 0) return res.json([]);

    try {
      const rl = (await getSettingsConfig()).location;   // restaurant pin: distance shown on the approval card
      const kmOf = o => (rl && rl.lat != null && rl.lng != null && o.delivery_lat != null && o.delivery_lat !== '' && o.delivery_lng != null)
        ? Math.round(distKm(rl, { lat: Number(o.delivery_lat), lng: Number(o.delivery_lng) }) * 10) / 10 : null;
      const fullOrders = await Promise.all(
        orders.map(order => {
          return new Promise((resolve) => {
            db.all('SELECT id, name, qty, price, notes, user_note, pack_flip, is_exempt FROM order_items WHERE order_id = ?', [order.id], (err2, items) => {
              resolve({ ...order, delivery_km: kmOf(order), rest_lat: rl && rl.lat != null ? Number(rl.lat) : null, rest_lng: rl && rl.lng != null ? Number(rl.lng) : null, items: items || [] });
            });
          });
        })
      );
      res.json(fullOrders);
    } catch (e) {
      res.json(orders.map(o => ({ ...o, items: [] })));
    }
  });
});

app.post('/api/orders/:id/approve', (req, res) => {
  const orderId = req.params.id;
  
  db.get("SELECT order_type, table_no FROM orders WHERE id = ?", [orderId], (err, order) => {
    if (err || !order) return res.status(404).json({ error: 'Order not found' });

    let type = (order.order_type || '').toLowerCase();
    let newTableNo = order.table_no || '';
    let newStatus = 'RUNNING_TABLE';

    if (type.includes('delivery')) {
      newTableNo = 'Delivery';
    } else if (type.includes('takeaway') || type.includes('pickup')) {
      newTableNo = 'Takeaway';
    } else {
      // Dine-in ke liye agar table pehle se nahi hai, toh khali chhod do taaki POS active queue / 'Needs Table' mein dikhe
      if (!newTableNo || newTableNo.toUpperCase() === 'KIOSK') {
        newTableNo = ''; 
      }
    }

    db.run(
      `UPDATE orders 
       SET status = ?, 
           table_no = ?,
           accepted_at = COALESCE(accepted_at, CURRENT_TIMESTAMP),
           kds_at = CURRENT_TIMESTAMP
       WHERE id = ?`, 
      [newStatus, newTableNo, orderId], 
      (err2) => {
        if (err2) return res.status(500).json({ error: err2.message });
        console.log(`[ORDER APPROVED] Order #${orderId} accepted with table/queue '${newTableNo}'.`);
        if (app.locals.waBillAuto) app.locals.waBillAuto(Number(orderId));   // paid website orders: bill + feedback link on WhatsApp (Settings > WhatsApp bill)
        // Table QR orders: if the table already has a running bill, add these items to it instead of a second order
        if (newTableNo && !/delivery|takeaway|pickup/i.test(type)) {
          const fake = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json: (d) => res.status(fake.statusCode).json(d) };
          return assignTableHandler({ params: { id: orderId }, body: { table_no: newTableNo } }, fake);
        }
        res.json({ success: true });
      }
    );
  });
});
app.post('/api/orders/:id/reject', (req, res) => {
  const orderId = req.params.id;
  db.run("UPDATE orders SET status = 'VOID' WHERE id = ?", [orderId], async (err) => {
    if (err) return res.status(500).json({ error: err.message });
    console.log(`[ORDER REJECTED] Order #${orderId} rejected.`);
    // paid online via Razorpay: refund the customer automatically
    let refund = null, refundError = '';
    try { refund = app.locals.razorpayRefund ? await app.locals.razorpayRefund(Number(orderId)) : null; }
    catch (e) { refundError = e.message || 'refund failed'; }
    res.json({ success: true, refund, refund_error: refundError });
  });
});

// Cancel (void) an order. Running orders: a reason is enough. Settled orders (COMPLETED / DISPATCHED): reason + owner password.
// Voided orders drop out of every report, so cash disappears from the day's sales by itself. Razorpay payments are refunded automatically;
// any other paid order comes back with refund_needed so staff refund the customer themselves.
app.post('/api/orders/:id/cancel', async (req, res) => {
  try {
    const orderId = Number(req.params.id);
    const reason = String((req.body || {}).reason || '').trim().slice(0, 300);
    if (reason.length < 2) return res.status(400).json({ error: 'Cancel karne ka reason likhein' });
    const order = (await dbAllAsync('SELECT id, status, payment_mode, paid_amount, total FROM orders WHERE id = ?', [orderId]))[0];
    if (!order) return res.status(404).json({ error: 'Order nahi mila' });
    const st = String(order.status || '').toUpperCase();
    if (st === 'VOID') return res.status(400).json({ error: 'Order pehle se cancel hai' });
    if (st === 'MERGED') return res.status(400).json({ error: 'Ye order doosre bill me merge ho chuka hai' });
    const settled = ['COMPLETED', 'DISPATCHED', 'BILLED'].includes(st);
    if (settled) {
      const ip = req.ip || 'x';
      const f = discountFails.get(ip);
      if (f && f.until > Date.now()) return res.status(429).json({ error: 'Bahut galat password. Thodi der baad try karein.' });
      if (!discountPasswordOk((req.body || {}).password)) {
        const n = (f && !(f.until && f.until <= Date.now()) ? f.n : 0) + 1;
        discountFails.set(ip, { n, until: n >= 8 ? Date.now() + 60000 : 0 });
        return res.status(403).json({ error: 'Settled order cancel karne ke liye sahi password chahiye' });
      }
      discountFails.delete(ip);
    }
    await dbAllAsync("UPDATE orders SET status = 'VOID', cancel_reason = ?, cancelled_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING id", [reason, orderId]);
    console.log(`[ORDER CANCELLED] Order #${orderId} (${settled ? 'settled' : 'running'}): ${reason}`);

    const mode = String(order.payment_mode || '').toUpperCase();
    const paid = Math.min(Number(order.paid_amount) || 0, Number(order.total) || 0);
    let refund = null, refundError = '', refundNeeded = false;
    try { refund = app.locals.razorpayRefund ? await app.locals.razorpayRefund(orderId) : null; }
    catch (e) { refundError = e.message || 'refund failed'; }
    if (!refund && paid > 0 && mode !== 'CASH' && mode !== 'DUE' && !UNPAID_PAYMENT_MODES.includes(mode)) refundNeeded = true;
    res.json({ success: true, settled, paid, payment_mode: mode, refund, refund_error: refundError, refund_needed: refundNeeded });
  } catch (e) {
    console.error('Cancel order error:', e.message);
    res.status(500).json({ error: 'Order cancel nahi hua' });
  }
});

// Remembers how a SPLIT order was paid (e.g. Cash 1 + UPI 1) so every bill print can list it
// Fix a wrongly picked payment mode (Cash / UPI / Card / Split) on a settled order. Only TODAY's orders, never gateway (Razorpay) payments, and it needs the staff password.
// The total is not touched (turning an order into Due / part Due is the exception: it moves to the Due list with what is still unpaid); every change is written to payment_changes.
app.post('/api/orders/:id/change-payment', async (req, res) => {
  try {
    const orderId = Number(req.params.id), body = req.body || {};
    const ip = req.ip || 'x', f = discountFails.get(ip);
    if (f && f.until > Date.now()) return res.status(429).json({ error: 'Bahut galat password. Thodi der baad try karein.' });
    if (!discountPasswordOk(body.password)) {
      const n = (f && !(f.until && f.until <= Date.now()) ? f.n : 0) + 1;
      discountFails.set(ip, { n, until: n >= 8 ? Date.now() + 60000 : 0 });
      return res.status(403).json({ error: 'Sahi password chahiye' });
    }
    discountFails.delete(ip);
    const o = (await dbAllAsync('SELECT id, status, payment_mode, split_details, total, paid_amount, customer_phone, (created_at::date = CURRENT_DATE) AS is_today FROM orders WHERE id = ?', [orderId]))[0];
    if (!o) return res.status(404).json({ error: 'Order nahi mila' });
    const st = String(o.status || '').toUpperCase(), oldMode = String(o.payment_mode || '').toUpperCase();
    if (['VOID', 'MERGED', 'HOLD'].includes(st)) return res.status(400).json({ error: 'Is order ka payment nahi badal sakte' });
    if (!o.is_today) return res.status(403).json({ error: 'Payment sirf aaj ke orders ka badal sakte hain' });
    const gateway = oldMode === 'RAZORPAY' || (await dbAllAsync("SELECT 1 FROM razorpay_payments WHERE pos_order_id = ? AND status IN ('PAID', 'REFUNDING', 'REFUNDED') LIMIT 1", [orderId]).catch(() => [])).length > 0;
    if (gateway) return res.status(403).json({ error: 'Razorpay / online payment wale order ka payment nahi badal sakte' });
    if (!['CASH', 'UPI', 'CARD', 'SPLIT', 'PAID'].includes(oldMode)) return res.status(400).json({ error: 'Sirf paid (Cash / UPI / Card / Split) order ka payment badal sakte hain' });
    const MODES = { CASH: 'Cash', UPI: 'UPI', CARD: 'Card', DUE: 'DUE' };
    let newMode = String(body.mode || '').toUpperCase();
    let split = null, paidNow = Number(o.paid_amount) || Number(o.total) || 0, newStatus = null;
    if (newMode === 'SPLIT') {
      split = (Array.isArray(body.split) ? body.split : []).slice(0, 4).map(r => ({ mode: MODES[String(r && r.mode).toUpperCase()] || '', amount: Math.round((Number(r && r.amount) || 0) * 100) / 100 })).filter(r => r.mode && r.amount > 0);
      const sum = split.reduce((t, r) => t + r.amount, 0);
      if (split.length < 2) return res.status(400).json({ error: 'Split me kam se kam 2 modes chahiye' });
      if (Math.abs(sum - Number(o.total)) > 1) return res.status(400).json({ error: 'Split ka total ₹' + Number(o.total) + ' hona chahiye (abhi ₹' + sum + ')' });
      if (split.some(r => r.mode === 'DUE')) { newMode = 'DUE'; paidNow = Math.round(split.filter(r => r.mode !== 'DUE').reduce((t, r) => t + r.amount, 0) * 100) / 100; }   // "Cash 50 + Due 43" is stored as a DUE order, like the POS does
    } else if (newMode === 'DUE') {
      paidNow = 0;
    } else if (!MODES[newMode]) return res.status(400).json({ error: 'Payment mode galat hai' });
    if (newMode === 'DUE') {
      // khata needs the customer's phone, and a payment confirmed by the Paytm gateway cannot be turned into due
      if (!hasValidPhone(o.customer_phone)) return res.status(400).json({ error: DUE_PHONE_ERROR });
      if ((await dbAllAsync("SELECT 1 FROM upi_payments WHERE status = 'PAID' AND (pos_order_id = ? OR payload LIKE ? OR payload LIKE ?) LIMIT 1", [orderId, `%"order_id":${orderId},%`, `%"order_id":${orderId}}%`]).catch(() => [])).length) return res.status(403).json({ error: 'Gateway se confirm hue UPI payment ko Due nahi bana sakte' });
      // an order the kitchen is still cooking (RUNNING_TABLE) must stay on the KDS: only the payment mode changes now, and it becomes DUE_PENDING when the kitchen marks it done
      newStatus = st === 'RUNNING_TABLE' ? null : 'DUE_PENDING';
    }
    await dbAllAsync('UPDATE orders SET payment_mode = ?, split_details = ?, paid_amount = ?, status = COALESCE(?, status) WHERE id = ? RETURNING id', [newMode, split ? JSON.stringify(split) : null, paidNow, newStatus, orderId]);
    await dbAllAsync('INSERT INTO payment_changes (order_id, old_mode, new_mode, old_split, new_split) VALUES (?, ?, ?, ?, ?) RETURNING id', [orderId, oldMode, newMode, o.split_details || null, split ? JSON.stringify(split) : null]).catch(() => {});
    console.log(`[PAYMENT CHANGED] Order #${orderId}: ${oldMode} -> ${newMode}`);
    res.json({ success: true });
  } catch (e) {
    console.error('Change payment error:', e.message);
    res.status(500).json({ error: 'Payment badla nahi' });
  }
});

app.post('/api/orders/:id/split-details', async (req, res) => {
  try {
    const rows = Array.isArray((req.body || {}).split) ? req.body.split : [];
    const clean = rows.slice(0, 6).map(r => ({ mode: String(r.mode || '').slice(0, 12), amount: Math.max(0, Number(r.amount) || 0) })).filter(r => r.mode && r.amount > 0);
    await dbAllAsync('UPDATE orders SET split_details = ? WHERE id = ? RETURNING id', [clean.length ? JSON.stringify(clean) : null, Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Save nahi hua' }); }
});

// Table Assign API Route
// If the chosen table already has a running dine-in order, this order's items (and any amount already paid)
// are merged into that bill instead of creating a second order on the same table.
const assignTableHandler = async (req, res) => {
  const run = (sql, params) => new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
  try {
    const orderId = Number(req.params.id);
    const tableNo = String((req.body || {}).table_no || '').trim();
    const src = (await dbAllAsync('SELECT * FROM orders WHERE id = ?', [orderId]))[0];
    if (!src) return res.status(404).json({ error: 'Order nahi mila' });

    const target = tableNo ? (await dbAllAsync(
      `SELECT * FROM orders WHERE id <> ? AND LOWER(order_type) LIKE '%dine%' AND UPPER(status) IN ('RUNNING_TABLE', 'KOT_DONE') AND UPPER(table_no) = ? ORDER BY id LIMIT 1`,
      [orderId, tableNo.toUpperCase()]))[0] : null;

    if (!target) {
      await run("UPDATE orders SET table_no = ?, status = 'RUNNING_TABLE' WHERE id = ?", [tableNo, orderId]);
      console.log(`[TABLE ASSIGNED] Order #${orderId} assigned to Table ${tableNo} and moved to active queue.`);
      return res.json({ success: true });
    }

    // merge into the running bill (identical lines are combined)
    const sameLine = (i, j) => i.name === j.name && Number(i.price) === Number(j.price) && String(i.user_note || '') === String(j.user_note || '') && (Number(i.pack_flip) ? 1 : 0) === (Number(j.pack_flip) ? 1 : 0);
    const tItems = await dbAllAsync('SELECT * FROM order_items WHERE order_id = ?', [target.id]);
    const sItems = await dbAllAsync('SELECT * FROM order_items WHERE order_id = ?', [orderId]);
    for (const it of sItems) {
      const twin = tItems.find(t => sameLine(t, it));
      if (twin) { await run('UPDATE order_items SET qty = qty + ? WHERE id = ?', [it.qty, twin.id]); twin.qty = Number(twin.qty) + Number(it.qty); }
      else await run('INSERT INTO order_items (order_id, name, qty, price, notes, user_note, pack_flip, is_exempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [target.id, it.name, it.qty, it.price, it.notes || '', it.user_note || '', Number(it.pack_flip) ? 1 : 0, Number(it.is_exempt) ? 1 : 0]);
    }
    const rows = await dbAllAsync('SELECT name, price, qty, is_exempt FROM order_items WHERE order_id = ?', [target.id]);
    const subtotal = rows.reduce((sum, i) => sum + Number(i.price) * Number(i.qty), 0);
    const gst = Math.round(taxableSubtotal(rows) * 5 / 100);
    const paid = (Number(target.paid_amount) || 0) + (Number(src.paid_amount) || 0);
    // new items need cooking, so the merged bill goes back to the kitchen (RUNNING_TABLE)
    await run(`UPDATE orders SET subtotal = ?, gst = ?, total = ?, paid_amount = ?, status = 'RUNNING_TABLE', kds_at = CURRENT_TIMESTAMP,
        customer_name = COALESCE(NULLIF(customer_name, ''), ?), customer_phone = COALESCE(NULLIF(customer_phone, ''), ?),
        payment_mode = CASE WHEN ?::numeric > 0 AND COALESCE(payment_mode, '') IN ('', 'UNPAID') THEN ? ELSE payment_mode END
      WHERE id = ?`,
      [subtotal, gst, Math.round(subtotal + gst), paid, src.customer_name || '', src.customer_phone || '', Number(src.paid_amount) || 0, src.payment_mode || 'UNPAID', target.id]);
    // keep the original row for the record, but out of every list and total
    await run("DELETE FROM order_items WHERE order_id = ?", [orderId]);
    await run("UPDATE orders SET status = 'MERGED', payment_mode = 'MERGED', subtotal = 0, gst = 0, total = 0, paid_amount = 0, table_no = ?, merged_into = ? WHERE id = ?", [tableNo, target.id, orderId]);
    console.log(`[TABLE MERGED] Order #${orderId} merged into order #${target.id} on Table ${tableNo}.`);
    res.json({ success: true, merged_into: target.id });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
};
app.post('/api/orders/:id/assign-table', assignTableHandler);

// ---------- Delivery riders ----------
app.get('/api/riders', async (req, res) => {
  try {
    const rows = await dbAllAsync("SELECT id, name, phone, token FROM riders WHERE active = TRUE ORDER BY name", []);
    for (const r of rows) {
      if (!r.token) {
        r.token = crypto.randomBytes(12).toString('hex');
        await new Promise(ok => db.run("UPDATE riders SET token = ? WHERE id = ?", [r.token, r.id], () => ok()));
      }
    }
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/riders', (req, res) => {
  const name = String((req.body || {}).name || '').trim().slice(0, 60);
  const phone = String((req.body || {}).phone || '').trim().slice(0, 20);
  if (!name) return res.status(400).json({ error: 'Rider ka naam daalein' });
  db.get("SELECT id, token FROM riders WHERE active = TRUE AND LOWER(name) = ?", [name.toLowerCase()], (e0, dup) => {
    if (dup) {
      const keep = async () => { // same name again: keep that rider, fill in the number if it was missing, hand back the link token
        let tk = dup.token;
        if (!tk) { tk = crypto.randomBytes(12).toString('hex'); await dbAllAsync('UPDATE riders SET token = ? WHERE id = ? RETURNING id', [tk, dup.id]).catch(() => {}); }
        if (phone) await dbAllAsync("UPDATE riders SET phone = ? WHERE id = ? AND COALESCE(phone, '') = '' RETURNING id", [phone, dup.id]).catch(() => {});
        res.json({ success: true, id: dup.id, token: tk });
      };
      return keep();
    }
    const token = crypto.randomBytes(12).toString('hex');
    db.run("INSERT INTO riders (name, phone, token) VALUES (?, ?, ?)", [name, phone, token], function (err) {
      if (err) return res.status(500).json({ error: err.message });
      db.get("SELECT id FROM riders WHERE token = ?", [token], (e2, row) => res.json({ success: true, id: row ? row.id : undefined, token }));
    });
  });
});
// Save / change a rider's WhatsApp number (the POS asks for it once when it sends the rider link)
app.put('/api/riders/:id', async (req, res) => {
  try {
    const phone = String((req.body || {}).phone || '').replace(/[^0-9]/g, '').slice(-10);
    if (phone.length !== 10) return res.status(400).json({ error: 'Number 10 digit ka hona chahiye' });
    await dbAllAsync('UPDATE riders SET phone = ? WHERE id = ? RETURNING id', [phone, Number(req.params.id)]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.delete('/api/riders/:id', (req, res) => {
  db.run("UPDATE riders SET active = FALSE WHERE id = ?", [req.params.id], (err) => err ? res.status(500).json({ error: err.message }) : res.json({ success: true }));
});
// Mark a delivery order as delivered from the POS (no rider link needed)
app.post('/api/orders/:id/mark-delivered', (req, res) => {
  db.run("UPDATE orders SET delivered_at = COALESCE(delivered_at, NOW()) WHERE id = ? AND LOWER(order_type) = 'delivery'", [req.params.id], function (err) {
    if (err) return res.status(500).json({ error: err.message });
    console.log(`[DELIVERY] Order #${req.params.id} marked delivered from POS`);
    res.json({ success: true });
  });
});
// Assign (or change / clear with an empty name) the rider of an order
app.post('/api/orders/:id/assign-rider', async (req, res) => {
  try {
    const rider = String((req.body || {}).rider_name || '').trim().slice(0, 60);
    const r = rider ? (await dbAllAsync("SELECT id FROM riders WHERE active = TRUE AND name = ? LIMIT 1", [rider]))[0] : null;
    await new Promise((ok, no) => db.run("UPDATE orders SET rider_name = ?, rider_id = ?, delivered_at = NULL WHERE id = ?", [rider, r ? r.id : null, req.params.id], e => e ? no(e) : ok()));
    console.log(`[RIDER] Order #${req.params.id} -> ${rider || '(none)'}`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ---------- Rider phone interface (rider.html) ----------
// Each rider has a private token link. It only exposes the orders assigned to that rider.
async function riderByToken(token) {
  const t = String(token || '');
  if (t.length < 16) return null;
  return (await dbAllAsync("SELECT id, name, phone FROM riders WHERE active = TRUE AND token = ?", [t]))[0] || null;
}
app.get('/api/rider/:token/orders', async (req, res) => {
  try {
    const rider = await riderByToken(req.params.token);
    if (!rider) return res.status(401).json({ error: 'Invalid rider link' });
    const history = req.query.history === '1';
    const orders = await dbAllAsync(`SELECT id, token_no, customer_name, customer_phone, total, COALESCE(paid_amount, 0) AS paid_amount, payment_mode, status,
        delivery_address, delivery_lat, delivery_lng, created_at, delivered_at, rider_cash_received, rider_cash_change, payment_split FROM orders
      WHERE rider_id = ? AND UPPER(status) NOT IN ('VOID', 'MERGED')
        AND ${history ? "delivered_at IS NOT NULL AND delivered_at >= NOW() - INTERVAL '7 days'" : 'delivered_at IS NULL'}
      ORDER BY ${history ? 'delivered_at DESC' : 'id DESC'} LIMIT 100`, [rider.id]);
    for (const o of orders) {
      o.items = await dbAllAsync("SELECT name, qty, user_note FROM order_items WHERE order_id = ? AND name <> 'Delivery Charge'", [o.id]);
      o.to_collect = Math.max(0, Number(o.total) - Number(o.paid_amount));
    }
    res.json({ rider: { name: rider.name }, orders });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// Rider split with a UPI part: like the POS, the cash / card part is recorded on the order first (the rider holds that cash) and the order stays
// undelivered until the UPI part is confirmed. `plan` is the full breakdown (incl. UPI) kept for the bill.
app.post('/api/rider/:token/orders/:id/record-part', async (req, res) => {
  try {
    const rider = await riderByToken(req.params.token);
    if (!rider) return res.status(401).json({ error: 'Invalid rider link' });
    const id = Number(req.params.id);
    const o = (await dbAllAsync("SELECT total, COALESCE(paid_amount, 0) AS paid_amount, delivered_at FROM orders WHERE id = ? AND rider_id = ?", [id, rider.id]))[0];
    if (!o) return res.status(404).json({ error: 'Order nahi mila' });
    if (o.delivered_at) return res.status(400).json({ error: 'Order pehle se deliver ho chuka hai' });
    const clean = (arr) => (Array.isArray(arr) ? arr : []).slice(0, 4).map(s => ({ mode: String((s && s.mode) || '').toUpperCase(), amount: Math.round((Number(s && s.amount) || 0) * 100) / 100 }))
      .filter(s => ['CASH', 'UPI', 'CARD'].includes(s.mode) && s.amount > 0);
    const parts = clean((req.body || {}).parts), plan = clean((req.body || {}).plan);
    const sum = Math.round(parts.reduce((t, s) => t + s.amount, 0) * 100) / 100;
    const due = Math.max(0, Number(o.total) - Number(o.paid_amount));
    if (!parts.length || sum > due + 0.01) return res.status(400).json({ error: `Payment ₹${sum} hai, lene hain ₹${due}` });
    const cash = Math.round(parts.filter(s => s.mode === 'CASH').reduce((t, s) => t + s.amount, 0) * 100) / 100;
    const planJson = plan.length > 1 ? JSON.stringify(plan) : null;
    await dbAllAsync(`UPDATE orders SET paid_amount = LEAST(total, COALESCE(paid_amount, 0) + ?::numeric), payment_mode = 'SPLIT',
        rider_cash_received = COALESCE(rider_cash_received, 0) + ?::numeric, payment_split = COALESCE(?::text, payment_split), split_details = COALESCE(?::text, split_details)
      WHERE id = ? RETURNING id`, [sum, cash, planJson, planJson, id]);
    console.log(`[RIDER] Order #${id} split part recorded by ${rider.name}: Rs.${sum} (cash Rs.${cash}); UPI part still pending`);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/rider/:token/orders/:id/delivered', async (req, res) => {
  try {
    const rider = await riderByToken(req.params.token);
    if (!rider) return res.status(401).json({ error: 'Invalid rider link' });
    const id = Number(req.params.id);
    const o = (await dbAllAsync("SELECT total, COALESCE(paid_amount, 0) AS paid_amount, status, delivered_at, payment_mode, COALESCE(rider_cash_received, 0) AS prev_cash FROM orders WHERE id = ? AND rider_id = ?", [id, rider.id]))[0];
    if (!o) return res.status(404).json({ error: 'Order nahi mila' });
    if (o.delivered_at) return res.json({ success: true });
    const due = Math.max(0, Number(o.total) - Number(o.paid_amount));
    const run = (sql, params) => new Promise((ok, no) => db.run(sql, params, e => e ? no(e) : ok()));
    if (due <= 0) {
      await run("UPDATE orders SET delivered_at = NOW() WHERE id = ?", [id]);
      return res.json({ success: true, change: 0 });
    }
    // Payment still pending: the rider collects it now
    const mode = String((req.body || {}).mode || '').trim().toUpperCase();
    if (!['CASH', 'UPI', 'CARD', 'SPLIT'].includes(mode)) return res.status(400).json({ error: 'Payment mode chunein' });
    let received = due, change = 0, splitJson = null;
    if (mode === 'SPLIT') {
      // Split between cash / UPI / card: parts must add up to exactly what is due
      const raw = Array.isArray((req.body || {}).splits) ? req.body.splits : [];
      const parts = raw.map(s => ({ mode: String((s && s.mode) || '').toUpperCase(), amount: Math.round((Number(s && s.amount) || 0) * 100) / 100 })).filter(s => s.amount > 0);
      if (parts.length < 2 || parts.length > 4) return res.status(400).json({ error: 'Split me kam se kam 2 payment hone chahiye' });
      if (parts.some(s => !['CASH', 'UPI', 'CARD'].includes(s.mode))) return res.status(400).json({ error: 'Split me sirf Cash, UPI ya Card chal sakta hai' });
      const sum = Math.round(parts.reduce((t, s) => t + s.amount, 0) * 100) / 100;
      if (Math.abs(sum - due) > 0.01) return res.status(400).json({ error: `Split ka total ₹${sum} hai, lene hain ₹${due}` });
      splitJson = JSON.stringify(parts);
      received = Math.round(parts.filter(s => s.mode === 'CASH').reduce((t, s) => t + s.amount, 0) * 100) / 100; // cash the rider is holding
    } else if (mode === 'CASH') {
      received = Number((req.body || {}).received);
      if (!isFinite(received) || received < due) return res.status(400).json({ error: 'Cash kam hai. ₹' + due + ' lene hain' });
      change = Math.round((received - due) * 100) / 100;
    }
    // A split whose cash / card part was already recorded earlier (record-part below) stays a SPLIT and keeps the full breakdown it saved then
    const wasSplit = String(o.payment_mode || '').toUpperCase() === 'SPLIT';
    await run(`UPDATE orders SET payment_mode = ?, paid_amount = total, delivered_at = NOW(), rider_cash_received = ?, rider_cash_change = ?,
        payment_split = CASE WHEN ?::boolean THEN payment_split ELSE ?::text END, split_details = CASE WHEN ?::boolean THEN split_details ELSE COALESCE(?::text, split_details) END,
        status = CASE WHEN UPPER(status) = 'KOT_DONE' THEN 'DISPATCHED' ELSE status END WHERE id = ?`,
      [wasSplit ? 'SPLIT' : mode, wasSplit ? Number(o.prev_cash) + ((mode === 'UPI' || mode === 'CARD') ? 0 : received) : received, change, wasSplit, splitJson, wasSplit, splitJson, id]);
    console.log(`[RIDER] Order #${id} delivered by ${rider.name}: ${mode} ₹${received} received, ₹${change} change, due was ₹${due}`);
    if (app.locals.waBillAuto) app.locals.waBillAuto(id);   // COD / UPI taken at the door: now the order is paid, so the e-bill + Rate us goes out (once)
    res.json({ success: true, change });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Move a running table's orders to another (free) table
app.post('/api/tables/move', (req, res) => {
  const from = String((req.body || {}).from || '').trim().toUpperCase();
  const to = String((req.body || {}).to || '').trim().toUpperCase();
  if (!from || !to || from === to) return res.status(400).json({ error: 'Invalid tables' });
  const live = "LOWER(order_type) LIKE '%dine%' AND UPPER(status) IN ('RUNNING_TABLE', 'KOT_DONE')";
  db.get(`SELECT COUNT(*) AS n FROM orders WHERE ${live} AND UPPER(table_no) = ?`, [to], (err, row) => {
    if (err) return res.status(500).json({ error: err.message });
    if (row && Number(row.n) > 0) return res.status(409).json({ error: 'Target table is already occupied' });
    db.run(`UPDATE orders SET table_no = ? WHERE ${live} AND UPPER(table_no) = ?`, [to, from], function (err2) {
      if (err2) return res.status(500).json({ error: err2.message });
      console.log(`[TABLE MOVED] ${from} -> ${to} (${this.changes} order(s))`);
      res.json({ success: true, changes: this.changes });
    });
  });
});

// Move (part of) one item line from a running table's order to another table (existing running order or a new one).
// Bill totals of both orders are recalculated (5% GST, same as the POS cart). The kitchen is NOT re-notified.
app.post('/api/orders/:id/move-item', async (req, res) => {
  const run = (sql, params) => new Promise((resolve, reject) => db.run(sql, params, function (e) { e ? reject(e) : resolve(this); }));
  try {
    const srcId = Number(req.params.id);
    const { name, price, user_note, pack_flip } = req.body || {};
    const toTable = String((req.body || {}).to_table || '').trim().toUpperCase();
    const reqQty = Math.floor(Number((req.body || {}).qty) || 1);
    if (!srcId || !name || !toTable || reqQty < 1) return res.status(400).json({ error: 'Invalid request' });

    const src = (await dbAllAsync('SELECT * FROM orders WHERE id = ?', [srcId]))[0];
    if (!src || !['RUNNING_TABLE', 'KOT_DONE'].includes(String(src.status).toUpperCase())) return res.status(404).json({ error: 'Running order nahi mila' });
    if (String(src.table_no || '').trim().toUpperCase() === toTable) return res.status(400).json({ error: 'Same table select kiya hai' });
    if (Number(src.paid_amount) > 0) return res.status(409).json({ error: 'Is order ka payment ho chuka hai, item move nahi ho sakta' });

    const srcItems = await dbAllAsync('SELECT * FROM order_items WHERE order_id = ? ORDER BY id', [srcId]);
    const sameLine = (i) => i.name === name && Number(i.price) === Number(price) && String(i.user_note || '') === String(user_note || '') && (Number(i.pack_flip) ? 1 : 0) === (pack_flip ? 1 : 0);
    const line = srcItems.find(sameLine);
    if (!line) return res.status(404).json({ error: 'Item abhi save nahi hua - pehle order save karein' });
    const moveQty = Math.min(reqQty, Number(line.qty));
    const srcLeft = srcItems.reduce((s, i) => s + Number(i.qty), 0) - moveQty;
    if (srcLeft < 1) return res.status(409).json({ error: 'Aakhri item move nahi ho sakta - poora table move karne ke liye "Move" table button use karein' });

    const live = "LOWER(order_type) LIKE '%dine%' AND UPPER(status) IN ('RUNNING_TABLE', 'KOT_DONE')";
    let target = (await dbAllAsync(`SELECT * FROM orders WHERE ${live} AND UPPER(table_no) = ? ORDER BY id LIMIT 1`, [toTable]))[0];
    let targetId;
    if (target) {
      targetId = target.id;
    } else {
      const ins = await dbAllAsync(`INSERT INTO orders (order_type, table_no, status, payment_mode, subtotal, discount, gst, total, paid_amount, accepted_at, ready_at, token_no)
        VALUES ('Dine-In', ?, ?, 'UNPAID', 0, 0, 0, 0, 0, ?, ?, next_token_no()) RETURNING id`,
        [toTable, src.status, src.accepted_at, src.ready_at]);
      targetId = ins[0].id;
    }

    // take from source
    if (moveQty >= Number(line.qty)) await run('DELETE FROM order_items WHERE id = ?', [line.id]);
    else await run('UPDATE order_items SET qty = qty - ? WHERE id = ?', [moveQty, line.id]);
    // add to target (merge into an identical line)
    const tItems = await dbAllAsync('SELECT * FROM order_items WHERE order_id = ?', [targetId]);
    const twin = tItems.find(sameLine);
    if (twin) await run('UPDATE order_items SET qty = qty + ? WHERE id = ?', [moveQty, twin.id]);
    else await run('INSERT INTO order_items (order_id, name, qty, price, notes, user_note, pack_flip, is_exempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [targetId, line.name, moveQty, line.price, line.notes || '', line.user_note || '', Number(line.pack_flip) ? 1 : 0, Number(line.is_exempt) ? 1 : 0]);

    for (const oid of [srcId, targetId]) {
      const rows = await dbAllAsync('SELECT name, price, qty, is_exempt FROM order_items WHERE order_id = ?', [oid]);
      const subtotal = rows.reduce((s, i) => s + Number(i.price) * Number(i.qty), 0);
      const gst = Math.round(taxableSubtotal(rows) * 5 / 100);
      await run('UPDATE orders SET subtotal = ?, gst = ?, total = ? WHERE id = ?', [subtotal, gst, Math.round(subtotal + gst), oid]);
    }
    console.log(`[ITEM MOVED] ${moveQty} x ${name}: order #${srcId} -> table ${toTable} (order #${targetId})`);
    res.json({ success: true, target_order_id: targetId });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// 7. ACTIVE ORDERS
app.get('/api/orders/active', (req, res) => {
  const query = `
    SELECT id, token_no, order_type, table_no, customer_name, customer_phone, delivery_address, rider_name, delivered_at, total, subtotal, discount, discount_reason, is_complimentary, gst, payment_mode, split_details, status, source, via_app, COALESCE(paid_amount, 0) as paid_amount,
           GREATEST(0, total - COALESCE(paid_amount, 0)) as remaining_balance,
           -- Order timers: kitchen time = accepted (or placed) -> KDS done; still running while the kitchen works on it
           GREATEST(0, EXTRACT(EPOCH FROM ((CASE WHEN ready_at IS NOT NULL AND UPPER(status) = 'KOT_DONE' THEN ready_at ELSE NOW() END) - COALESCE(accepted_at, created_at)))) AS kitchen_sec,
           (ready_at IS NOT NULL AND UPPER(status) = 'KOT_DONE') AS kitchen_done,
           (CASE WHEN COALESCE(customer_phone, '') <> '' THEN (SELECT COUNT(*) FROM orders o2 WHERE o2.customer_phone = orders.customer_phone AND o2.id <= orders.id AND o2.created_at >= orders.created_at - INTERVAL '30 days' AND UPPER(COALESCE(o2.status, '')) NOT IN ('VOID', 'CANCELLED')) ELSE 0 END) AS order_no_30d
    FROM orders 
    WHERE (UPPER(status) = 'RUNNING_TABLE' OR UPPER(status) = 'KOT_DONE'
           -- Delivery stays active (even if paid / kitchen done) until it is marked delivered
           OR (UPPER(status) = 'DISPATCHED' AND LOWER(order_type) = 'delivery' AND delivered_at IS NULL))
      AND status != 'COMPLETED'
      AND status != 'VOID'
    ORDER BY id DESC
  `;

  db.all(query, [], async (err, orders) => {
    if (err) {
      console.error('Active orders error:', err.message);
      return res.status(500).json({ error: err.message });
    }
    
    if (!orders || orders.length === 0) {
      return res.json([]);
    }

    try {
      const fullOrders = await Promise.all(
        orders.map(order => {
          return new Promise((resolve) => {
            db.all('SELECT id, name, qty, price, notes, user_note, pack_flip, is_exempt, COALESCE(done_qty, 0) AS done_qty FROM order_items WHERE order_id = ?', [order.id], (err2, items) => {
              let paid = Number(order.paid_amount) || 0;
              let tot = Number(order.total) || 0;
              let mode = (order.payment_mode || '').toUpperCase();
              
              // Paid = the money received covers the order. A paid-mode label alone counts only for old records that saved paid_amount as 0;
              // otherwise items added after the payment (total > paid_amount) must show the balance on the tile, not 0.
              let isPaid = (paid >= tot && tot > 0) || (paid <= 0 && (mode === 'CASH' || mode === 'UPI' || mode === 'CARD' || mode === 'PAID'));

              // FIX: 
              // 1. Agar paid hai, toh bahar tile ke liye effectiveTotal ko 0 rakho.
              // 2. Lekin agar koi frontend ya cart screen pure order object ko padhti hai, 
              //    toh hum asli totals (subtotal, gst, total) aur items ke prices bhej rahe hain taaki andar item list aur Grand Total zero na ho!
              let tileDisplayTotal = isPaid ? 0 : Number(order.remaining_balance);

              resolve({ 
                ...order, 
                subtotal: Number(order.subtotal),
                gst: Number(order.gst),
                total: tileDisplayTotal, // Bahar tile ke liye zero, par andar ke liye original total bhej sakte hain agar frontend `grand_total` ya alag field use kare
                actual_total: Number(order.total),
                items: items || [] 
              });
            });
          });
        })
      );
      res.json(fullOrders);
    } catch (e) {
      console.error('Items fetch error:', e.message);
      res.json(orders.map(o => {
        let paid = Number(o.paid_amount) || 0;
        let tot = Number(o.total) || 0;
        let mode = (o.payment_mode || '').toUpperCase();
        let isPaid = (paid >= tot && tot > 0) || (paid <= 0 && (mode === 'CASH' || mode === 'UPI' || mode === 'CARD' || mode === 'PAID'));

        return { 
          ...o, 
          subtotal: o.subtotal,
          gst: o.gst,
          total: isPaid ? 0 : o.remaining_balance, 
          actual_total: o.total,
          items: [] 
        };
      }));
    }
  });
});
// ================= DEDICATED DUE (KHATA) APIS =================

app.get('/api/due/orders', (req, res) => {
  // STRICT FIX: Due mein sirf wahi orders aayenge jinka payment_mode 'DUE' hai ya status 'DUE_PENDING' hai. 
  // RUNNING_TABLE ya naye UNPAID orders yahan kabhi nahi aayenge!
  const query = `
    SELECT 
      id, token_no, order_type, table_no, customer_name, customer_phone, delivery_address, rider_name, delivered_at,
      subtotal, discount, discount_reason, is_complimentary, gst,
      total, COALESCE(paid_amount, 0) as paid_amount,
      GREATEST(0, total - COALESCE(paid_amount, 0)) as due_amount,
      payment_mode, status, created_at
    FROM orders
    WHERE status != 'COMPLETED'
      AND status != 'DISPATCHED'
      AND status != 'VOID'
      AND (
        UPPER(payment_mode) = 'DUE' 
        OR status = 'DUE_PENDING'
        OR (UPPER(payment_mode) LIKE '%PARTIAL%' AND (total - COALESCE(paid_amount, 0)) > 0)
      )
    ORDER BY id DESC
  `;

  db.all(query, [], async (err, rows) => {
    if (err) {
      console.error('Due orders fetch error:', err.message);
      return res.json([]);
    }
    // Items are needed so View / Settle can open the order in the cart screen
    try {
      await Promise.all((rows || []).map(r => new Promise(resolve => {
        db.all('SELECT id, name, qty, price, notes, user_note, pack_flip, is_exempt FROM order_items WHERE order_id = ?', [r.id], (e2, items) => {
          r.items = items || [];
          resolve();
        });
      })));
    } catch (e) { console.error('Due items fetch error:', e.message); }
    const now = new Date();
    const formatted = (rows || []).map(r => {
      const orderDate = r.created_at ? new Date(r.created_at) : now;
      const diffMs = Math.max(0, now - orderDate);
      const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
      const diffDays = Math.floor(diffHours / 24);
      const remainingDue = Math.max(0, Number(r.total) - Number(r.paid_amount || 0));

      return {
        ...r,
        due_days: diffDays,
        due_hours: diffHours,
        due_amount: remainingDue > 0 ? remainingDue : Number(r.total)
      };
    });
    res.json(formatted);
  });
});

app.get('/api/due/customers', (req, res) => {
  const query = `
    SELECT 
      COALESCE(NULLIF(customer_phone, ''), 'WALK-IN') as phone,
      COALESCE(NULLIF(MAX(customer_name), ''), 'Valued Guest') as name,
      SUM(CASE WHEN UPPER(payment_mode) = 'DUE' OR status = 'DUE_PENDING'
                    THEN (CASE WHEN total - COALESCE(paid_amount, 0) > 0 THEN total - COALESCE(paid_amount, 0) ELSE total END)
                    ELSE GREATEST(0, total - COALESCE(paid_amount, 0)) END) as total_due,
      COUNT(id) as total_orders,
      STRING_AGG(id::text, ',') as order_ids,
      MIN(created_at) as oldest_order_date
    FROM orders
    WHERE status != 'COMPLETED'
      AND status != 'DISPATCHED'
      AND status != 'VOID'
      AND (
        UPPER(payment_mode) = 'DUE' 
        OR status = 'DUE_PENDING'
        OR (UPPER(payment_mode) LIKE '%PARTIAL%' AND (total - COALESCE(paid_amount, 0)) > 0)
      )
    GROUP BY COALESCE(NULLIF(customer_phone, ''), 'WALK-IN')
    HAVING SUM(CASE WHEN UPPER(payment_mode) = 'DUE' OR status = 'DUE_PENDING'
                    THEN (CASE WHEN total - COALESCE(paid_amount, 0) > 0 THEN total - COALESCE(paid_amount, 0) ELSE total END)
                    ELSE GREATEST(0, total - COALESCE(paid_amount, 0)) END) > 0
    ORDER BY total_due DESC
  `;

  db.all(query, [], (err, rows) => {
    if (err) {
      console.error('Due customers fetch error:', err.message);
      return res.json([]);
    }
    const now = new Date();
    const formatted = (rows || []).map(r => {
      const oldestDate = r.oldest_order_date ? new Date(r.oldest_order_date) : now;
      const diffDays = Math.floor(Math.max(0, now - oldestDate) / (1000 * 60 * 60 * 24));

      return {
        phone: r.phone,
        name: r.name,
        total_orders: Number(r.total_orders) || 1,
        total_due: Number(r.total_due) || 0,
        oldest_days: diffDays,
        order_ids: r.order_ids ? r.order_ids.split(',').map(s => s.trim()) : []
      };
    });
    res.json(formatted);
  });
});

// A customer pays all of their khata (due) or only a part of it. The money goes to their due bills oldest first: a bill that is covered completely is settled,
// the next one (if the money runs out) just gets the part paid, so it stays in the Due list with the remaining amount. amount == null: pay everything.
async function settleCustomerDue(phone, amount, mode, opts = {}) {
  mode = String(mode || 'CASH').toUpperCase();
  const rows = await dbAllAsync(`SELECT id, total, COALESCE(paid_amount, 0) AS paid FROM orders
    WHERE COALESCE(NULLIF(customer_phone, ''), 'WALK-IN') = ? AND status NOT IN ('COMPLETED', 'DISPATCHED', 'VOID')
      AND (UPPER(payment_mode) = 'DUE' OR status = 'DUE_PENDING' OR (UPPER(payment_mode) LIKE '%PARTIAL%' AND (total - COALESCE(paid_amount, 0)) > 0))
    ORDER BY created_at, id`, [phone]);
  // what is still owed on a bill (same rule as the Due list: a due bill that shows paid >= total counts as fully due)
  const dueOf = (r) => { const t = Number(r.total) || 0, p = Number(r.paid) || 0; return t - p > 0 ? t - p : t; };
  const totalDue = Math.round(rows.reduce((s, r) => s + dueOf(r), 0) * 100) / 100;
  if (!rows.length || !(totalDue > 0)) return { applied: 0, remaining: 0, orders: 0, totalDue: 0 };
  if (amount != null && opts.strict && Number(amount) > totalDue + 0.5) throw Object.assign(new Error(`Amount due (₹${totalDue}) se zyada nahi ho sakta`), { userFacing: true });
  let left = amount == null ? totalDue : Math.min(Math.round((Number(amount) || 0) * 100) / 100, totalDue);
  const applied = left;
  let touched = 0;
  for (const r of rows) {
    if (left <= 0.004) break;
    const due = dueOf(r), pay = Math.min(due, left), t = Number(r.total) || 0, p = Number(r.paid) || 0;
    if (pay >= due - 0.004) await dbAllAsync("UPDATE orders SET status = 'COMPLETED', payment_mode = ?, paid_amount = total WHERE id = ? RETURNING id", [mode, r.id]);
    else await dbAllAsync('UPDATE orders SET paid_amount = ? WHERE id = ? RETURNING id', [Math.round(((t - p > 0 ? p : 0) + pay) * 100) / 100, r.id]); // part payment: the bill stays due for the rest
    left -= pay; touched++;
  }
  // a small record of every khata payment (when, how much, how), for the owner's own checking
  try {
    await dbAllAsync('CREATE TABLE IF NOT EXISTS due_payments (id SERIAL PRIMARY KEY, phone TEXT, amount NUMERIC, mode TEXT, orders_touched INTEGER, remaining_after NUMERIC, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP)', []);
    await dbAllAsync('INSERT INTO due_payments (phone, amount, mode, orders_touched, remaining_after) VALUES (?, ?, ?, ?, ?) RETURNING id', [phone, applied, mode, touched, Math.round((totalDue - applied) * 100) / 100]);
  } catch (e) { console.error('due_payments log:', e.message); }
  return { applied: Math.round(applied * 100) / 100, remaining: Math.round((totalDue - applied) * 100) / 100, orders: touched, totalDue };
}

app.post('/api/due/settle-customer', async (req, res) => {
  const { phone, payment_mode } = req.body;
  if (!phone) return res.status(400).json({ error: 'Customer phone required' });

  const mode = (payment_mode || 'CASH').toUpperCase();
  if (!['CASH', 'UPI', 'CARD'].includes(mode)) return res.status(400).json({ error: 'Invalid payment mode' });
  const hasAmount = req.body.amount !== undefined && req.body.amount !== null && req.body.amount !== '';
  const amount = hasAmount ? Math.round((Number(req.body.amount) || 0) * 100) / 100 : null;
  if (hasAmount && !(amount >= 1)) return res.status(400).json({ error: 'Amount sahi nahi hai' });
  try {
    const r = await settleCustomerDue(phone, amount, mode, { strict: true });
    if (!r.orders) return res.status(404).json({ error: 'Is customer ke koi due orders nahi mile' });
    console.log(`[DUE SETTLE] Customer ${phone}: Rs.${r.applied} received via ${mode}, Rs.${r.remaining} still due`);
    res.json({ success: true, applied: r.applied, remaining: r.remaining, message: r.remaining > 0 ? `₹${r.applied} jama hua, ₹${r.remaining} abhi baaki hai` : `All bills cleared successfully via ${mode}` });
  } catch (e) { res.status(e.userFacing ? 400 : 500).json({ error: e.message }); }
});

app.get('/api/orders/history', (req, res) => {
  const { date } = req.query;
  const filterDate = date ? date : new Date().toISOString().slice(0, 10);

  const query = `
    SELECT id, token_no, order_type, table_no, customer_name, customer_phone, delivery_address, payment_mode, status, subtotal, discount, gst, total, COALESCE(paid_amount, total) as paid_amount, split_details, created_at
    FROM orders 
    WHERE (status = 'COMPLETED' 
       OR status = 'VOID'
       OR UPPER(payment_mode) IN ('CASH', 'UPI', 'CARD', 'PAID')
       OR COALESCE(paid_amount, 0) >= total)
      -- merged-away orders (items moved into another table's bill) are empty shells: not real sales
      AND UPPER(status) <> 'MERGED'
      -- customer left/failed the online payment screen: never a real order
      AND COALESCE(cancel_reason, '') <> 'ONLINE_PAY_ABANDONED'
      AND NOT (status <> 'VOID' AND COALESCE(total, 0) = 0 AND NOT EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = orders.id))
    ORDER BY id DESC
    LIMIT 50
  `;

  db.all(query, [], async (err, orders) => {
    if (err) {
      console.error('Order history query error:', err.message);
      return res.status(500).json({ error: err.message });
    }
    if (!orders || orders.length === 0) return res.json([]);

    try {
      const fullOrders = await Promise.all(
        orders.map(order => {
          return new Promise((resolve) => {
            db.all('SELECT name, qty, price FROM order_items WHERE order_id = ?', [order.id], (err2, items) => {
              resolve({ ...order, items: items || [] });
            });
          });
        })
      );
      res.json(fullOrders);
    } catch (e) {
      res.json(orders.map(o => ({ ...o, items: [] })));
    }
  });
});

const putOrderHandler = async (req, res) => {
  const orderId = req.params.id;
  const origItems = Array.isArray(req.body.items) ? JSON.parse(JSON.stringify(req.body.items)) : req.body.items; // kept as sent (before the included lines are added) for a deferred edit
  if (Array.isArray(req.body.items)) { try { req.body.items = await withIncludedLines(req.body.items); } catch (e) { console.error('included items:', e.message); } }
  const { order_type, table_no, customer_name, customer_phone, items, subtotal, discount, gst, total, payment_mode, paid_amount } = req.body;

  db.get("SELECT total, paid_amount, payment_mode, status, discount, is_complimentary, customer_phone FROM orders WHERE id = ?", [orderId], (errGet, currentOrder) => {
   db.all("SELECT name, qty, price, user_note, pack_flip, COALESCE(done_qty, 0) AS done_qty FROM order_items WHERE order_id = ?", [orderId], async (errItems, existingItems) => {
    // Discount badhane ya complimentary lagane ke liye password chahiye (hatane ke liye nahi)
    const putComp = !!req.body.is_complimentary;
    const putDiscount = Math.max(0, Number(discount) || 0);
    const needsAuth = (putComp && !(currentOrder && Number(currentOrder.is_complimentary))) || (!putComp && putDiscount > (currentOrder ? Number(currentOrder.discount) || 0 : 0));
    if (needsAuth && !req.promoApproved && !discountPasswordOk(req.body.auth_password)) return res.status(403).json({ error: 'Discount / Complimentary ke liye sahi password chahiye' });
    const putReason = String(req.body.discount_reason || '').trim().slice(0, 200);
    if (putComp && !putReason) return res.status(400).json({ error: 'Complimentary order ka reason likhna zaroori hai' });
    let incomingPaid = Number(paid_amount) || 0;
    let finalTotal = putComp ? 0 : (Number(total) || (currentOrder ? Number(currentOrder.total) : 0));
    
    const requestedMode = String(payment_mode || '').trim().toUpperCase();
    if (requestedMode === 'DUE' && !hasValidPhone(customer_phone || (currentOrder && currentOrder.customer_phone))) return res.status(400).json({ error: DUE_PHONE_ERROR });
    const hasPaymentSelected = requestedMode !== '' && requestedMode !== 'PAY_COUNTER' && !UNPAID_PAYMENT_MODES.includes(requestedMode);

    let finalPaid = 0;
    if (hasPaymentSelected) {
      finalPaid = incomingPaid > 0 ? incomingPaid : (FULL_PAYMENT_MODES.includes(requestedMode) ? finalTotal : 0);
    } else if (requestedMode === 'DUE') {
      finalPaid = paidBeforeDue(req.body, finalTotal);
    }
    let finalRemaining = Math.max(0, finalTotal - finalPaid);
    let finalMode = payment_mode || (currentOrder ? currentOrder.payment_mode : 'UNPAID');

    // Naye items ya badhi hui qty kitchen ko phir se bhejni hai
    const existingQty = {};
    (existingItems || []).forEach(i => { existingQty[i.name] = (existingQty[i.name] || 0) + (Number(i.qty) || 0); });
    const incomingQty = {};
    (Array.isArray(items) ? items : []).forEach(i => { incomingQty[i.name] = (incomingQty[i.name] || 0) + (Number(i.qty) || 0); });
    const hasNewItems = Object.keys(incomingQty).some(name => incomingQty[name] > (existingQty[name] || 0));

    // Payment se kitchen status nahi badalta: jab tak KDS se KOT done na ho, order RUNNING_TABLE (active + KDS par) rahega.
    // Kitchen done ho chuka ho (aur naye items na hon) tabhi final status do.
    const prevStatus = String(currentOrder ? currentOrder.status : '').toUpperCase();
    const kitchenDone = ['KOT_DONE', 'DISPATCHED', 'DUE_PENDING'].includes(prevStatus) && !hasNewItems;

    let status = 'RUNNING_TABLE';
    if (kitchenDone) {
      if (requestedMode === 'DUE') {
        status = 'DUE_PENDING';
      } else if (finalPaid >= finalTotal && (finalTotal > 0 || putComp)) {
        status = 'DISPATCHED';
      } else {
        status = 'KOT_DONE'; // Kitchen done par payment baaki: active list me rahega, KDS par nahi
      }
    }

    // POS edit whose UPI QR is not paid yet: nothing changes on the order (the KDS keeps showing what it showed) until the money is in. The edit is kept and applied by paytmUpi.js.
    const editUpiDue = Math.max(0, Math.round((Number(req.body.upi_pending_amount) || 0) * 100) / 100);
    if (!req.replayEdit && editUpiDue > 0 && currentOrder && !['VOID', 'CANCELLED', 'COMPLETED', 'MERGED', 'HOLD'].includes(String(currentOrder.status || '').toUpperCase())) {
      const stored = Object.assign({}, req.body, { items: origItems });
      delete stored.auth_password; delete stored.upi_pending_amount;
      try {
        await dbAllAsync('UPDATE orders SET pending_edit = ?, pending_edit_due = ?, pending_edit_got = 0, pending_edit_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING id', [JSON.stringify(stored), editUpiDue, orderId]);
      } catch (eStore) { return res.status(500).json({ error: eStore.message }); }
      const tk = await dbAllAsync('SELECT token_no FROM orders WHERE id = ?', [orderId]).catch(() => []);
      return res.json({ success: true, deferred: true, orderId, token_no: tk[0] ? tk[0].token_no : null, paid_amount: Number(currentOrder.paid_amount) || 0, payable_now: editUpiDue, status: currentOrder.status });
    }

    // a normal save replaces any older edit that was still waiting for a UPI payment that never came
    if (!req.replayEdit) await dbAllAsync('UPDATE orders SET pending_edit = NULL, pending_edit_due = 0, pending_edit_got = 0 WHERE id = ? AND pending_edit IS NOT NULL RETURNING id', [orderId]).catch(() => {});

    // The POS changed the order type to Dine-In but the order still carries the old "Takeaway" / "Delivery" label as its table: that is not a table, and such an order is shown nowhere on the POS. Clear it so it lands in "Dine-in - needs a table".
    const putTableNo = (/dine/i.test(String(order_type || '')) && /^(takeaway|delivery|pickup)$/i.test(String(table_no || '').trim())) ? '' : (table_no || '');
    db.run(
      `UPDATE orders SET order_type = ?, table_no = ?, customer_name = ?, customer_phone = ?, subtotal = ?, discount = ?, gst = ?, total = ?, payment_mode = ?, status = ?, paid_amount = ?, discount_reason = ?, is_complimentary = ? WHERE id = ?`,
      [order_type, putTableNo, customer_name || '', customer_phone || '', subtotal, putComp ? subtotal : putDiscount, putComp ? 0 : (gst || 0), finalTotal, finalMode, status, finalPaid, (putComp || putDiscount > 0) ? putReason : '', putComp ? 1 : 0, orderId],
      async (err) => {
        if (err) return res.status(500).json({ error: err.message });
        if (app.locals.waBillAuto) app.locals.waBillAuto(Number(orderId));   // a kiosk / website order paid at the counter: e-bill on WhatsApp once it is fully paid
        // New items / more qty sent to the kitchen: the KOT timer on the KDS starts again
        if (hasNewItems && status === 'RUNNING_TABLE') await dbAllAsync('UPDATE orders SET kds_at = CURRENT_TIMESTAMP WHERE id = ? RETURNING id', [orderId]).catch(() => {});

        // Items are rewritten on every edit: carry over how many units of each line the kitchen already finished
        const lineKey = (n, pr, un) => [n, Number(pr) || 0, String(un || '')].join('|'); // pack_flip is not part of the key: flipping Pack must not make a ready item pending again
        const doneLeft = {};
        (existingItems || []).forEach(e => { const k = lineKey(e.name, e.price, e.user_note, Number(e.pack_flip)); doneLeft[k] = (doneLeft[k] || 0) + (Number(e.done_qty) || 0); });
        db.run("DELETE FROM order_items WHERE order_id = ?", [orderId], async () => {
          if (Array.isArray(items) && items.length > 0) {
            for (const item of items) {
              const userNote = String(item.user_note || '').slice(0, 300);
              const k = lineKey(item.name, item.price, userNote, item.pack_flip);
              const doneQty = Math.min(Number(item.qty) || 0, doneLeft[k] || 0);
              doneLeft[k] = (doneLeft[k] || 0) - doneQty;
              await new Promise((resolve) => {
                db.run(
                  "INSERT INTO order_items (order_id, name, qty, price, notes, user_note, pack_flip, is_exempt, done_qty) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                  [orderId, item.name, item.qty, item.price, item.notes || '', userNote, item.pack_flip ? 1 : 0, Number(item.is_exempt) ? 1 : 0, doneQty],
                  () => resolve()
                );
              });
            }
          }
          db.all('SELECT token_no FROM orders WHERE id = ?', [orderId], (eT, rT) => {
            res.json({ success: true, orderId, token_no: (rT && rT[0]) ? rT[0].token_no : null, paid_amount: finalPaid, payable_now: finalRemaining, status });
          });
        });
      }
    );
   });
  });
};
app.put('/api/orders/:id', (req, res, next) => engagement.applyPromoToOrderEdit(req, res, next), putOrderHandler);
// A deferred edit is applied by paytmUpi.js once its UPI payment is in: same handler, already validated when it was saved (no password / promo step again)
app.locals.replayOrderEdit = (orderId, body) => new Promise((resolve, reject) => {
  const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { return this.statusCode >= 400 ? reject(new Error((b && b.error) || 'edit failed')) : resolve(b); } };
  Promise.resolve(putOrderHandler({ params: { id: orderId }, body, promoApproved: true, replayEdit: true, headers: {} }, res)).catch(reject);
});
// ---------- Server-side price validation (online orders) ----------
// The customer page is public, so prices/totals coming from it cannot be trusted. Every line is rebuilt
// from the menu table: base/variant price + add-on prices, all read from the DB.
const dbAllAsync = (sql, params) => new Promise((resolve, reject) => db.all(sql, params, (e, r) => (e ? reject(e) : resolve(r || []))));
const parseJsonSafe = (v, d) => { try { const x = JSON.parse(v || ''); return x == null ? d : x; } catch (e) { return d; } };

// A customer's note goes to user_note (the 📝 box on the KDS), never to `notes`: the KDS shows `notes` as add-ons. Older app/web builds still send "Note: ..." in notes.
function websiteLineNote(line) {
  const un = String(line.user_note || '').trim() || String(line.notes || '').replace(/^\s*Note:\s*/i, '').trim();
  return { notes: '', user_note: un.slice(0, 300) };
}
async function validateOnlineItems(items, opts = {}) {
  if (!Array.isArray(items) || !items.length) return { error: 'Cart khali hai' };
  if (items.length > 60) return { error: 'Too many items' };
  const cross = await crossSellData().catch(() => ({ groups: [], byItem: {} }));
  const groups = (await expandSourceGroups(await dbAllAsync('SELECT * FROM addon_groups', []))).concat(cross.groups);
  const out = [];
  const qtyById = {};
  let subtotal = 0;
  // Website offer free units (opts.webOffers): the customer may set up add-ons for them (they pay only the add-ons, the item itself is free). How many are allowed comes from the paid lines.
  const offerRules = opts.webOffers ? await engagement.webOfferRules(true, opts.isApp) : [];
  const paidQty = {}, paidVariant = {}, freeUsed = {};
  const usedMap = offerRules.some(r => r.once_per_day || r.once_ever) ? await engagement.webOfferUsedToday(opts.phone, offerRules) : {}; // once-a-day offers: what this phone already got today
  for (const l of items) {
    if (!l || l.offer_free) continue;
    const id = Number(l.id); paidQty[id] = (paidQty[id] || 0) + (Number(l.qty) || 0);
    if (paidVariant[id] === undefined || (!(Array.isArray(l.addons) && l.addons.length) && paidVariant[id].plain !== true)) paidVariant[id] = { v: l.variant ? String(l.variant) : '', plain: !(Array.isArray(l.addons) && l.addons.length) };
  }
  for (const line of items) {
    const qty = Number(line && line.qty);
    if (!Number.isInteger(qty) || qty < 1 || qty > 50) return { error: 'Invalid quantity' };
    const isFree = !!(line && line.offer_free);
    let lineVariant = line && line.variant;
    if (isFree) {
      const rule = offerRules.find(r => r.item_id === Number(line.id));
      if (!rule) return { error: 'Ye free item offer me nahi hai' };
      freeUsed[rule.item_id] = (freeUsed[rule.item_id] || 0) + qty;
      if (freeUsed[rule.item_id] > engagement.webOfferCount(rule, paidQty[rule.item_id] || 0, usedMap[rule.item_id])) {
        if (rule.once_per_day || rule.once_ever) continue; // the offer was already used (today / ever) (the page had a stale state): drop this free line, the order goes on without it
        return { error: 'Free items offer ki limit se zyada hain' };
      }
      lineVariant = paidVariant[rule.item_id] ? paidVariant[rule.item_id].v : ''; // the free one is the same size as the paid one
    }
    const rows = await dbAllAsync('SELECT * FROM menu WHERE id = ?', [Number(line.id)]);
    const m = rows[0];
    if (!m) return { error: 'Item available nahi hai: ' + (line.name || '') };
    const catRow = (await dbAllAsync('SELECT is_visible, out_of_stock FROM categories WHERE name = ?', [m.category]))[0];
    // Hidden item/category menu se gayab hai, par agar wo kisi active upsell ka suggestion hai toh order ho sakta hai
    if (Number(m.is_visible) === 0 || (catRow && Number(catRow.is_visible) === 0)) {
      const ups = await dbAllAsync('SELECT 1 FROM upsells WHERE COALESCE(is_active, 1) = 1 AND (suggested_item = ? OR suggested_category = ?) LIMIT 1', [m.name, m.category]);
      if (!ups.length) return { error: 'Item available nahi hai: ' + m.name };
    }
    if (catRow && Number(catRow.out_of_stock)) return { error: 'Item available nahi hai: ' + m.name };
    if (m.status === 'Out of Stock' || m.status === 'unavailable') return { error: m.name + ' sold out hai' };
    qtyById[m.id] = (qtyById[m.id] || 0) + qty;

    let name = m.name;
    let price = Number(m.price) || 0;
    let groupIds = parseJsonSafe(m.assigned_addon_groups, []);
    const variations = parseJsonSafe(m.variations, []).filter(v => v && v.active !== false);
    if (variations.length) {
      const v = variations.find(x => x.name === lineVariant);
      if (!v) return { error: m.name + ': size select karein' };
      name += ` (${v.name})`;
      price = Number(v.price) || 0;
      if (Array.isArray(v.addon_groups) && v.addon_groups.length) groupIds = v.addon_groups;
    }
    if (isFree) price = 0; // the free item itself costs nothing; only the add-ons the customer picks are charged
    groupIds = (Array.isArray(groupIds) ? groupIds : []).concat(cross.byItem[m.name] || []);

    const allowed = {};
    (Array.isArray(groupIds) ? groupIds : []).map(Number).forEach(gid => {
      const g = groups.find(x => Number(x.id) === gid);
      if (g) parseJsonSafe(g.items, []).forEach(a => { if (a && a.available !== false && allowed[a.name] === undefined) allowed[a.name] = Number(a.price) || 0; });
    });
    const addons = [];
    for (const a of (Array.isArray(line.addons) ? line.addons : [])) {
      if (!a || allowed[a.name] === undefined) return { error: m.name + ': add-on "' + (a && a.name) + '" valid nahi hai' };
      addons.push({ name: a.name, price: allowed[a.name] });
      price += allowed[a.name];
    }
    if (addons.length) name += ` (${addons.map(a => a.name).join(', ')})`;
    if (isFree) name += ' (FREE)';

    subtotal += price * qty;
    out.push({ id: m.id, name, price, qty, addons, is_exempt: Number(m.is_exempt) ? 1 : 0, ...websiteLineNote(line), offer_free: isFree });
  }
  return { items: out, subtotal };
}

// ---------- Customer profile + order tracking ----------
// Profile = phone + secret token (created on the customer's first online order, kept in their browser).
function shapeTrackOrder(o, items) {
  const st = String(o.status || '').toUpperCase();
  let step = 0, state = 'active';
  if (st === 'NEEDS_APPROVAL') step = 0;
  else if (st === 'RUNNING_TABLE') step = 1;
  else if (st === 'KOT_DONE') step = 2;
  else if (['DISPATCHED', 'COMPLETED', 'DUE_PENDING'].includes(st)) { step = 3; state = 'done'; }
  else if (['VOID', 'CANCELLED'].includes(st)) { state = 'rejected'; }
  // Delivery orders have one extra stage: rider assigned = out for delivery (step 3), delivered = step 4
  const isDelivery = /delivery/i.test(o.order_type || '');
  if (isDelivery && state !== 'rejected') {
    // "Dispatched" from the KDS only means the food is ready: delivered needs the rider (or POS) to mark it, i.e. delivered_at (COMPLETED = already settled)
    if (o.delivered_at || st === 'COMPLETED') { step = 4; state = 'done'; }
    else { state = 'active'; step = o.rider_name ? 3 : Math.min(step, 2); }
  }
  return {
    id: o.id, order_type: o.order_type, state, step, rider_name: o.rider_name || '',
    subtotal: o.subtotal, gst: o.gst, total: o.total, created_at: o.created_at,
    delivery_address: o.delivery_address || '', items: items || []
  };
}
// Finished orders carry a signed feedback link (+ whether it was already rated) so the website can show "Rate your order"
async function withFeedbackLink(shaped) {
  if (shaped.state !== 'done' || !engagement) return shaped;
  try { const f = await engagement.feedbackInfo(shaped.id); shaped.feedback_url = f.url; shaped.feedback_done = f.done; } catch (e) {}
  return shaped;
}
const ORDER_TRACK_COLS = 'id, order_type, table_no, status, subtotal, gst, total, created_at, delivery_address, customer_phone, rider_name, delivered_at';

// One order: needs order id + the phone number used while ordering.
app.get('/api/track/:id', (req, res) => {
  const id = Number(req.params.id);
  const phone = String(req.query.phone || '');
  if (!Number.isInteger(id) || !/^\d{10}$/.test(phone)) return res.status(400).json({ error: 'Invalid request' });
  db.all(`SELECT ${ORDER_TRACK_COLS} FROM orders WHERE id = ?`, [id], (err, rows) => {
    const o = rows && rows[0];
    if (err || !o || o.customer_phone !== phone) return res.status(404).json({ error: 'Order nahi mila' });
    db.all('SELECT name, qty, price FROM order_items WHERE order_id = ? ORDER BY id', [id], async (e2, items) => res.json(await withFeedbackLink(shapeTrackOrder(o, items))));
  });
});

// POS: the token of an order. A POS order that waited for its UPI QR gets its token only when it is paid, so the screen asks for it before printing the bill.
app.get('/api/orders/:id/token', (req, res) => {
  db.all('SELECT token_no, status FROM orders WHERE id = ?', [Number(req.params.id)], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ token_no: (rows && rows[0] && rows[0].token_no) || null, status: (rows && rows[0] && rows[0].status) || '' });
  });
});

// POS bill: delivery address of an order (address + landmark as typed by the customer).
app.get('/api/orders/:id/delivery-address', (req, res) => {
  db.all('SELECT delivery_address FROM orders WHERE id = ?', [Number(req.params.id)], (err, rows) => {
    if (err) return res.status(500).json({ error: err.message });
    res.json({ delivery_address: (rows && rows[0] && rows[0].delivery_address) || '' });
  });
});

// Recent orders of a profile: needs phone + profile token.
app.get('/api/my-orders', (req, res) => {
  const phone = String(req.query.phone || '');
  const token = String(req.query.token || '');
  if (!/^\d{10}$/.test(phone) || !token) return res.status(400).json({ error: 'Invalid request' });
  db.all('SELECT token FROM customer_profiles WHERE phone = ?', [phone], (err, prof) => {
    if (err || !prof || !prof[0] || prof[0].token !== token) return res.status(401).json({ error: 'Profile verify nahi hui' });
    db.all(`SELECT ${ORDER_TRACK_COLS} FROM orders WHERE customer_phone = ? AND COALESCE(status, '') <> 'HOLD' ORDER BY id DESC LIMIT 30`, [phone], async (e2, orders) => {
      if (e2) return res.status(500).json({ error: 'Orders load nahi hue' });
      try {
        const out = [];
        for (const o of (orders || [])) {
          const items = await dbAllAsync('SELECT name, qty, price FROM order_items WHERE order_id = ? ORDER BY id', [o.id]);
          out.push(await withFeedbackLink(shapeTrackOrder(o, items)));
        }
        res.json(out);
      } catch (e3) { res.status(500).json({ error: 'Orders load nahi hue' }); }
    });
  });
});

// ---------- Operating hours (Settings > Operating Hours) ----------
const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
function istNow() {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(new Date());
  const get = t => parts.find(p => p.type === t).value;
  return { day: DAY_KEYS.indexOf(get('weekday').toLowerCase().slice(0, 3)), min: (Number(get('hour')) % 24) * 60 + Number(get('minute')) };
}
const toMin = hhmm => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const fmt12 = hhmm => { const m = toMin(hhmm); const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0'); return `${((h + 11) % 12) + 1}:${mm} ${h < 12 ? 'AM' : 'PM'}`; };
function storeStatus(cfg) {
  const hours = cfg && cfg.hours; const ps = (cfg && cfg.pause) || {}; if (ps.all) return { open: false, configured: true, paused: true, message: String(ps.message || "").trim() || "Online ordering is temporarily paused. Please try again a little later." };
  if (!hours) return { open: true, configured: false };               // never saved -> do not block anyone
  const now = istNow();
  const ent = d => hours[DAY_KEYS[(d + 7) % 7]] || {};
  const t = ent(now.day), prev = ent(now.day - 1);
  const f = toMin(t.from), e = toMin(t.to), pf = toMin(prev.from), pe = toMin(prev.to);
  let open = false;
  if (t.open && f != null && e != null) open = e > f ? (now.min >= f && now.min < e) : now.min >= f;            // overnight: open till midnight...
  if (!open && prev.open && pf != null && pe != null && pe <= pf) open = now.min < pe;                          // ...and until "to" next morning
  if (open) return { open: true, configured: true };
  for (let i = 0; i < 8; i++) {
    const d = ent(now.day + i), df = toMin(d.from);
    if (d.open && df != null && (i > 0 || now.min < df)) {
      const label = i === 0 ? 'today' : i === 1 ? 'tomorrow' : 'on ' + ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][(now.day + i) % 7];
      return { open: false, configured: true, message: `The restaurant is closed right now. You can order from ${fmt12(d.from)} ${label}.` };
    }
  }
  return { open: false, configured: true, message: 'The restaurant is closed right now.' };
}
const PAUSE_LABEL = { delivery: "Delivery", takeaway: "Takeaway", dinein: "Dine-In" };
const typePausedMsg = (cfg, t) => (((cfg && cfg.pause) || {})[t] ? (String(cfg.pause.message || "").trim() || PAUSE_LABEL[t] + " is temporarily not available right now. Please choose another option.") : "");
const deliveryPincodes = cfg => (Array.isArray(cfg.delivery_pincodes) ? cfg.delivery_pincodes : []).map(p => String(p).trim()).filter(p => /^\d{6}$/.test(p));
app.get('/api/store-status', async (req, res) => { const cfg = await getSettingsConfig(); res.json(Object.assign(storeStatus(cfg), { delivery_pincodes: deliveryPincodes(cfg), pause_message: String(((cfg.pause || {}).message) || "").trim(), paused_types: { delivery: !!(cfg.pause||{}).delivery, takeaway: !!(cfg.pause||{}).takeaway, dinein: !!(cfg.pause||{}).dinein } })); });

// ---------- Delivery charges (Settings > Delivery Charges) ----------
function distKm(a, b) {
  const R = 6371, rad = x => x * Math.PI / 180;
  const dLat = rad(b.lat - a.lat), dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
function deliveryChargeFor(cfg, subtotal, km) {
  const d = (cfg && cfg.delivery_charges) || {}, model = d.model || 'free';
  const n = v => Math.max(0, Number(v) || 0);
  if (model === 'flat') return { charge: n(d.flat_fee) };
  if (model === 'free_above_min') return { charge: subtotal >= n(d.free_min) ? 0 : n(d.fee_below_min) };
  if (model === 'zone') {
    const zones = (d.zones || []).map(z => ({ up: Number(z.up_to_km), fee: n(z.fee) })).filter(z => z.up > 0).sort((a, b) => a.up - b.up);
    if (!zones.length) return { charge: 0 };
    if (km == null) return { charge: null, needLocation: true };
    const z = zones.find(x => km <= x.up);
    return z ? { charge: z.fee } : { charge: null, outside: true, maxKm: zones[zones.length - 1].up };
  }
  if (model === 'tier') {
    const tiers = (d.tiers || []).map(t => ({ min: n(t.min_amount), fee: n(t.fee) })).sort((a, b) => a.min - b.min);
    if (!tiers.length) return { charge: 0 };
    let fee = tiers[0].fee;
    tiers.forEach(t => { if (subtotal >= t.min) fee = t.fee; });
    return { charge: fee };
  }
  return { charge: 0 };
}
// Quote for the customer page (before placing the order). The order endpoint recomputes everything itself.
app.post('/api/delivery-charge', async (req, res) => {
  const cfg = await getSettingsConfig();
  const sub = Math.max(0, Number(req.body.subtotal) || 0);
  const rl = cfg.location;
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  const km = rl && rl.lat != null && req.body.lat != null && req.body.lat !== '' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 ? distKm(rl, { lat, lng }) : null;
  const r = deliveryChargeFor(cfg, sub, km);
  const out = { charge: r.charge, km: km == null ? null : Math.round(km * 10) / 10 };
  if (r.needLocation) out.message = 'Location allow karne par delivery charge dikhega';
  if (r.outside) out.message = `Aap hamare delivery area (${r.maxKm} km) se bahar hain`;
  res.json(out);
});

// GST sirf un items par lagta hai jinpe "No GST" (is_exempt) set nahi hai
const taxableSubtotal = (rows) => (rows || []).reduce((s, i) => Number(i.is_exempt) || i.name === 'Delivery Charge' ? s : s + Number(i.price) * Number(i.qty), 0);

// True when `sent` is the profile token that /api/otp/verify (or the first order) handed out for this phone
const profileTokenOk = async (phone, sent) => {
  sent = String(sent || '');
  const prof = sent ? await dbAllAsync('SELECT token FROM customer_profiles WHERE phone = ?', [String(phone)]) : [];
  const have = prof[0] ? String(prof[0].token || '') : '';
  return !!sent && !!have && have.length === sent.length && crypto.timingSafeEqual(Buffer.from(have), Buffer.from(sent));
};
const otpRequired = async () => ((await getSettingsConfig()).ordering_rules || {}).require_otp !== false;

let engagement = null; // set by require('./engagement').register(...) below
const createOrderHandler = async (req, res) => {
  console.log('[DEBUG ORDER PAYLOAD]:', req.body);
  let { order_type, table_no, customer_name, customer_phone, items, payment_mode, subtotal, discount, is_hold, paid_amount, is_kiosk } = req.body;
  let deliveryAddress = null, deliveryLat = null, deliveryLng = null;

  // Public online orders: never trust client prices/discount/payment, rebuild everything from the DB.
  const isOnlineOrder = /ONLINE/i.test(String(order_type || ''));
  if (isOnlineOrder) {
    if (!/^[6-9]\d{9}$/.test(String(customer_phone || ''))) return res.status(400).json({ error: 'Valid 10-digit mobile number daalein' });
    // Settings > Ordering rules > "Website par WhatsApp OTP login zaroori" (default ON): the browser must send the profile token that /api/otp/verify handed out for this phone
    if ((await otpRequired()) && !(await profileTokenOk(customer_phone, req.body.profile_token))) return res.status(401).json({ error: 'Pehle WhatsApp OTP se number verify karein', need_otp: true });
    const open = storeStatus(await getSettingsConfig());
    if (!open.open) return res.status(400).json({ error: open.message }); { const pm = typePausedMsg(await getSettingsConfig(), /delivery/i.test(String(order_type)) ? "delivery" : "takeaway"); if (pm) return res.status(400).json({ error: pm }); }
    try {
      const v = await validateOnlineItems(items, { webOffers: true, phone: customer_phone, isApp: isAppRequest(req) });
      if (v.error) return res.status(400).json({ error: v.error });
      items = v.items;
      subtotal = v.subtotal;
      // Settings > Storefront > Ordering rules > Minimum order value
      const minOrder = Number(((await getSettingsConfig()).ordering_rules || {}).min_order_value) || 0;
      if (minOrder > 0 && subtotal < minOrder) return res.status(400).json({ error: `Minimum order ₹${minOrder} hai (aapka cart ₹${subtotal})` });
    } catch (e) {
      console.error('Online order validation error:', e.message);
      return res.status(500).json({ error: 'Order validate nahi ho paaya' });
    }
    discount = 0;
    paid_amount = 0;
    payment_mode = 'ONLINE_PENDING';
    is_hold = false;

    if (!/DELIVERY|TAKEAWAY|PICKUP/i.test(String(order_type))) return res.status(400).json({ error: 'Online ordering sirf Delivery ya Takeaway ke liye hai' });
    if (/DELIVERY/i.test(String(order_type))) {
      deliveryAddress = String(req.body.delivery_address || '').trim().slice(0, 500);
      if (deliveryAddress.length < 8) return res.status(400).json({ error: 'Poora delivery address likhein' });
      const lat = Number(req.body.delivery_lat), lng = Number(req.body.delivery_lng);
      if (req.body.delivery_lat != null && req.body.delivery_lat !== '' && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) { deliveryLat = lat; deliveryLng = lng; }

      // Settings > General > Max Delivery Distance, and Settings > Delivery Charges
      const cfg = await getSettingsConfig();
      const okPins = deliveryPincodes(cfg);
      if (okPins.length && deliveryLat == null) { // only for a manually typed address (no location)
        const pin = String(req.body.delivery_pincode || '').trim();
        if (!/^\d{6}$/.test(pin)) return res.status(400).json({ error: 'Delivery ke liye 6-digit pincode likhein' });
        if (!okPins.includes(pin)) return res.status(400).json({ error: 'Is pincode par delivery nahi hoti' });
        deliveryAddress += ' - ' + pin;
      }
      const maxKm = Number(cfg.max_delivery_km) || 0;
      const rl = cfg.location;
      const hasRest = rl && rl.lat != null && rl.lng != null;
      const km = hasRest && deliveryLat != null ? distKm(rl, { lat: deliveryLat, lng: deliveryLng }) : null;
      if (maxKm > 0 && hasRest) {
        // no location: an address with a pincode from Settings > delivery pincodes (checked above) is accepted instead, its distance cannot be measured
        if (km == null && !okPins.length) return res.status(400).json({ error: 'Delivery ke liye apni location allow karna zaroori hai' });
        if (km != null && km > maxKm) return res.status(400).json({ error: `Aap hamare delivery area se bahar hain (${km.toFixed(1)} km door, max ${maxKm} km)` });
      }
      const dc = deliveryChargeFor(cfg, subtotal, km);
      if (dc.needLocation) return res.status(400).json({ error: 'Delivery charge ke liye apni location allow karna zaroori hai' });
      if (dc.outside) return res.status(400).json({ error: `Aap hamare delivery area (${dc.maxKm} km) se bahar hain` });
      if (dc.charge > 0) {
        items = items.concat([{ name: 'Delivery Charge', price: dc.charge, qty: 1, addons: [], is_exempt: 1, notes: '' }]);
        subtotal += dc.charge;
      }
    }
  }

  // Table QR order (see tableQr.js): table comes from the signed QR, prices are rebuilt from the DB, staff must approve
  if (req.tableQr) {
    if ((await otpRequired()) && !(await profileTokenOk(customer_phone, req.body.profile_token))) return res.status(401).json({ error: 'Pehle WhatsApp OTP se number verify karein', need_otp: true });
    const open = storeStatus(await getSettingsConfig());
    if (!open.open) return res.status(400).json({ error: open.message }); { const pm = typePausedMsg(await getSettingsConfig(), "dinein"); if (pm) return res.status(400).json({ error: pm }); }
    try {
      const v = await validateOnlineItems(items, { webOffers: /^WEB-\d{10}$/i.test(String((req.tableQr && req.tableQr.table) || '')), phone: customer_phone, isApp: isAppRequest(req) });
      if (v.error) return res.status(400).json({ error: v.error });
      items = v.items;
      subtotal = v.subtotal;
    } catch (e) {
      console.error('Table QR validation error:', e.message);
      return res.status(500).json({ error: 'Order validate nahi ho paaya' });
    }
    order_type = 'Dine-In';
    table_no = req.tableQr.table;
    discount = 0; paid_amount = 0; payment_mode = 'PAY_COUNTER'; is_hold = false;
  }

  let rawType = (order_type || 'Kiosk').trim();
  let upperType = rawType.toUpperCase();
  let normalizedOrderType = rawType;
  let finalTableNo = table_no || '';

  if (upperType.includes('DELIVERY')) {
    normalizedOrderType = 'Delivery';
    finalTableNo = 'Delivery';
  } else if (upperType.includes('TAKEAWAY') || upperType.includes('PICKUP')) {
    normalizedOrderType = 'Takeaway';
    finalTableNo = 'Takeaway';
  } else if (upperType.includes('DINE') || upperType.includes('EAT') || upperType.includes('KIOSK')) {
    normalizedOrderType = 'Dine-In';
    if (!table_no || table_no.trim() === '' || table_no.toUpperCase() === 'KIOSK') {
      finalTableNo = ''; 
    }
  }

  let calculatedSubtotal = Number(subtotal) || 0;
  if (calculatedSubtotal === 0 && Array.isArray(items)) {
    calculatedSubtotal = items.reduce((sum, i) => sum + (Number(i.price) * Number(i.qty)), 0);
  }

  const taxableBase = Array.isArray(items) && items.length ? taxableSubtotal(items) : calculatedSubtotal;
  // Discount / Complimentary (staff only, password protected). Discount is applied before GST.
  const isComp = !isOnlineOrder && !!req.body.is_complimentary;
  let finalDiscount = isOnlineOrder ? 0 : Math.min(Math.max(0, Number(discount) || 0), calculatedSubtotal);
  let discountReason = String(req.body.discount_reason || '').trim().slice(0, 200);
  // Coupon / loyalty points: the rupee discount is recomputed here from the DB, never taken from the client, so no discount password is needed.
  let couponCode = null, pointsRedeemed = 0, stampRedeemed = 0, promoApplied = false;
  // the free stamp item is only ever added here, by the server, after the stamp is verified: lines a client marks stamp_free are dropped
  if (Array.isArray(items)) items = items.filter(i => !(i && i.stamp_free));
  const addFreeLine = (it) => { items = items.concat([{ id: it.menu_id || it.id, name: it.line_name + ' (FREE)', qty: 1, price: 0, notes: '', is_exempt: it.is_exempt, stamp_free: true }]); };
  if (!isOnlineOrder && !req.tableQr && !is_kiosk && !req.autoAccept && Number(req.body.points_redeem) > 0) return res.status(400).json({ error: 'Points sirf kiosk, website ya table QR se redeem ho sakte hain' });
  if (!isOnlineOrder && !req.tableQr && !is_kiosk && !req.autoAccept && req.body.stamp_redeem) return res.status(400).json({ error: 'Free item (stamp) sirf kiosk, website ya table QR se redeem ho sakta hai' });
  if (!isOnlineOrder && !req.tableQr && !req.body.is_complimentary && (req.body.coupon_code || Number(req.body.points_redeem) > 0 || req.body.stamp_redeem)) { // table QR is handled by the profile-token block below
    try {
      const promo = await engagement.computeDiscount({ subtotal: calculatedSubtotal, phone: customer_phone, coupon_code: req.body.coupon_code, points_redeem: req.body.points_redeem,
        points_code: req.body.points_code, staff_override: discountPasswordOk(req.body.auth_password) || !!req.promoVerified, consume: true,
        stamp_redeem: req.body.stamp_redeem, items: Array.isArray(items) ? items : [] });
      if (promo.error) return res.status(400).json({ error: promo.error });
      finalDiscount = promo.discount; couponCode = promo.couponCode || null; pointsRedeemed = promo.pointsRedeemed || 0; stampRedeemed = promo.stampRedeemed || 0; if (promo.stampItem) addFreeLine(promo.stampItem);
      discountReason = promo.reason; promoApplied = true;
    } catch (e) { console.error('Promo error:', e.message); return res.status(500).json({ error: 'Coupon / points check nahi ho paaya' }); }
  }
  // Website / table QR order paying with loyalty points: the customer's profile token proves the phone is theirs (replaces the counter redeem code).
  // Only food counts towards the "max % of bill" cap, not the delivery charge.
  if ((isOnlineOrder || req.tableQr) && (Number(req.body.points_redeem) > 0 || req.body.stamp_redeem)) {
    if (!(await profileTokenOk(customer_phone, req.body.profile_token))) return res.status(401).json({ error: req.tableQr ? 'Points verify nahi ho paaye. "My Points" me check karein ya counter par redeem code use karein' : 'Points use karne ke liye pehle WhatsApp OTP se number verify karein', need_otp: true });
    // Razorpay orders sit in HOLD (not counted in the points ledger) until paid, so a second order could spend the same points: allow one pending points payment per phone
    const pend = await dbAllAsync("SELECT id FROM orders WHERE status = 'HOLD' AND (points_redeemed > 0 OR stamp_redeemed > 0) AND RIGHT(customer_phone, 10) = ? AND created_at > NOW() - INTERVAL '30 minutes' LIMIT 1", [String(customer_phone)]);
    if (pend.length) return res.status(400).json({ error: 'Points wala ek payment abhi pending hai. Use poora karein ya thodi der baad (30 min) dobara try karein.' });
    try {
      const foodSubtotal = items.reduce((sum, i) => i.name === 'Delivery Charge' ? sum : sum + Number(i.price) * Number(i.qty), 0);
      const promo = await engagement.computeDiscount({ subtotal: foodSubtotal, phone: customer_phone, points_redeem: req.body.points_redeem, staff_override: true, consume: true, stamp_redeem: req.body.stamp_redeem, items });
      if (promo.error) return res.status(400).json({ error: promo.error });
      finalDiscount = promo.discount; pointsRedeemed = promo.pointsRedeemed || 0; stampRedeemed = promo.stampRedeemed || 0; if (promo.stampItem) addFreeLine(promo.stampItem); discountReason = promo.reason; promoApplied = true;
    } catch (e) { console.error('Online points error:', e.message); return res.status(500).json({ error: 'Points check nahi ho paaya' }); }
  }
  // Website offers ("Buy 1 Get 1 FREE" on chosen items): website orders and website Dine-In only. The free line is added here; a client can never send one.
  if (Array.isArray(items) && !(isOnlineOrder || req.tableQr)) items = items.filter(i => !(i && i.offer_free)); // website / table QR lines were rebuilt by validateOnlineItems, anything else cannot carry a free line
  if (Array.isArray(items) && (isOnlineOrder || (req.tableQr && /^WEB-\d{10}$/i.test(String(req.tableQr.table || ''))))) {
    try { items = await engagement.applyWebOffers(items, customer_phone, isAppRequest(req)); } catch (e) { console.error('Web offers error:', e.message); }
  }
  if (isComp || (finalDiscount > 0 && !promoApplied)) {
    if (!discountPasswordOk(req.body.auth_password)) return res.status(403).json({ error: 'Discount / Complimentary ke liye sahi password chahiye' });
    if (isComp && !discountReason) return res.status(400).json({ error: 'Complimentary order ka reason likhna zaroori hai' });
  }
  if (isComp) finalDiscount = calculatedSubtotal;
  const taxAfterDiscount = calculatedSubtotal > 0 ? Math.max(0, taxableBase - finalDiscount * taxableBase / calculatedSubtotal) : 0;
  let calculatedGst = isComp ? 0 : Math.round((taxAfterDiscount * 5) / 100);
  let calculatedTotal = Math.round(calculatedSubtotal + calculatedGst - finalDiscount);

  // SAFE & FOOLPROOF PAYMENT LOGIC:
  let finalPaymentMode = 'UNPAID';
  let initialPaid = Number(paid_amount) || 0;

  const requestedMode = String(payment_mode || '').trim().toUpperCase();
  if (requestedMode === 'DUE' && !hasValidPhone(customer_phone)) return res.status(400).json({ error: DUE_PHONE_ERROR });

  if (requestedMode && requestedMode !== 'PAY_COUNTER') {
    finalPaymentMode = requestedMode;
    if (UNPAID_PAYMENT_MODES.includes(requestedMode)) {
      // UNPAID / DUE / ONLINE_PENDING: koi payment receive nahi hui (a split with a DUE row keeps its paid rows)
      initialPaid = requestedMode === 'DUE' ? paidBeforeDue(req.body, calculatedTotal) : 0;
    } else if (initialPaid <= 0 && FULL_PAYMENT_MODES.includes(requestedMode)) {
      // Cash/UPI/Card select hai lekin paid_amount nahi bheja, toh poora total paid man lo
      initialPaid = calculatedTotal;
    }
  } else if (initialPaid > 0) {
    // Agar paid_amount bhej diya hai par payment_mode nahi bheja, toh default CASH maan lo
    finalPaymentMode = 'CASH';
  }

  let status = 'RUNNING_TABLE';
  // POS only: the UPI amount (QR) still to be paid for this new order; website / table QR / kiosk orders have their own payment flows
  const posUpiDue = (!req.tableQr && !req.autoAccept && !isOnlineOrder && !is_kiosk) ? Math.max(0, Math.round((Number(req.body.upi_pending_amount) || 0) * 100) / 100) : 0;
  const isKioskOrOnline = is_kiosk || upperType.includes('KIOSK') || upperType.includes('ONLINE') || upperType.includes('SWIGGY') || upperType.includes('ZOMATO');
  
  if (req.tableQr) {
    status = req.tableQrPayNow ? 'HOLD' : 'NEEDS_APPROVAL'; // "Pay now": hidden until the Razorpay payment is verified, then it needs staff approval (see razorpayPay.js)
  } else if (isOnlineOrder && req.body.pay_online) {
    status = 'HOLD'; // hidden until Razorpay payment is verified (see razorpayPay.js)
  } else if (req.autoAccept) {
    status = 'RUNNING_TABLE'; // kiosk order already paid by UPI (set only by paytmUpi.js, never from a request): goes straight to the kitchen, no staff accept needed
  } else if (posUpiDue > 0) {
    status = 'HOLD'; // POS order whose UPI QR is not paid yet: hidden from the KDS until the money is in (paytmUpi.js applyCollect releases it)
  } else if (isKioskOrOnline && !is_hold) {
    status = 'NEEDS_APPROVAL';
  } else {
    status = 'RUNNING_TABLE';
  }

  // A hidden pay-online order (HOLD) gets no token yet: if the customer never pays it would waste a number. razorpayPay.js / paytmUpi.js give it one when the payment is confirmed.
  const insertOrderQuery = `
    INSERT INTO orders (order_type, table_no, customer_name, customer_phone, status, payment_mode, subtotal, discount, gst, total, paid_amount, delivery_address, delivery_lat, delivery_lng, discount_reason, is_complimentary, coupon_code, points_redeemed, stamp_redeemed, source, via_app, customer_note, token_no)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${status === 'HOLD' ? 'NULL' : 'next_token_no()'})
    RETURNING id, token_no
  `;

  const orderValues = [
    normalizedOrderType,
    finalTableNo,
    customer_name || '',
    customer_phone || '',
    status,
    finalPaymentMode,
    calculatedSubtotal,
    finalDiscount,
    calculatedGst,
    calculatedTotal,
    initialPaid,
    deliveryAddress,
    deliveryLat,
    deliveryLng,
    isComp || finalDiscount > 0 ? discountReason : '',
    isComp ? 1 : 0,
    couponCode,
    pointsRedeemed,
    stampRedeemed,
    req.tableQr ? 'TABLE_QR' : (isOnlineOrder ? 'ONLINE' : ((is_kiosk || req.autoAccept) ? 'KIOSK' : null)),
    // website order placed from our Android / iOS app (user agent, or the from_app flag order.html sends so it survives the Razorpay / UPI hand-off)
    ((isOnlineOrder || (req.tableQr && /^WEB-\d{10}$/i.test(String(req.tableQr.table || '')))) && (isAppRequest(req) || req.body.from_app === true)) ? 1 : 0,
    // the customer's note for the whole order (website / table QR), shown as a banner on the KDS
    (isOnlineOrder || req.tableQr) ? String(req.body.customer_note || '').replace(/\s+/g, ' ').trim().slice(0, 200) : ''
  ];

  db.all(insertOrderQuery, orderValues, async (err, result) => {
    if (err) {
      console.error('Order creation error:', err.message);
      return res.status(500).json({ error: err.message });
    }

    const orderId = (result && result[0]) ? result[0].id : null;
    const tokenNo = (result && result[0]) ? result[0].token_no : null;
    if (!orderId) {
      return res.status(500).json({ error: 'Failed to retrieve order id' });
    }
    if (req.autoAccept) await dbAllAsync('UPDATE orders SET accepted_at = COALESCE(accepted_at, CURRENT_TIMESTAMP) WHERE id = ? RETURNING id', [orderId]).catch(() => {});
    if (status === 'HOLD' && posUpiDue > 0) {
      await dbAllAsync('UPDATE orders SET upi_due = ? WHERE id = ? RETURNING id', [posUpiDue, orderId]).catch(() => {});
      // a QR that was never paid leaves a hidden order behind: drop the ones older than 12 hours (a payment can no longer arrive for them)
      dbAllAsync("UPDATE orders SET status = 'VOID', cancel_reason = 'UPI payment aaya nahi' WHERE UPPER(status) = 'HOLD' AND COALESCE(upi_due, 0) > 0 AND created_at < NOW() - INTERVAL '12 hours' RETURNING id", []).catch(() => {});
    }

    try {
      if (Array.isArray(items) && items.length > 0) {
        try { items = await withIncludedLines(items); } catch (e) { console.error('included items:', e.message); }
        for (const item of items) {
          await new Promise((resolve) => {
            db.run(
              'INSERT INTO order_items (order_id, name, qty, price, notes, user_note, pack_flip, is_exempt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              [orderId, item.name, item.qty, item.price, item.notes || '', String(item.user_note || '').slice(0, 300), item.pack_flip ? 1 : 0, Number(item.is_exempt) ? 1 : 0],
              () => resolve()
            );
          });

          if (item.id || item.menu_id) {
            await new Promise((resolve) => {
              db.run(
                'UPDATE menu SET stock = GREATEST(0, stock - ?) WHERE id = ?',
                [item.qty, item.id || item.menu_id],
                () => resolve()
              );
            });
          }
        }
      }

      console.log(`[ORDER CREATED] Order #${orderId} placed with status ${status}, mode ${finalPaymentMode}, and paid amount ${initialPaid}.`);
      if (req.autoAccept && app.locals.waBillAuto) app.locals.waBillAuto(orderId);   // kiosk order already paid by UPI
      // First online order of this phone creates the customer profile; the token is only handed out once.
      let profileToken = null;
      if (isOnlineOrder || req.tableQr) {
        try {
          const existing = await dbAllAsync('SELECT phone FROM customer_profiles WHERE phone = ?', [customer_phone]);
          if (!existing.length) {
            profileToken = crypto.randomBytes(16).toString('hex');
            await dbAllAsync('INSERT INTO customer_profiles (phone, name, token) VALUES (?, ?, ?) RETURNING phone', [customer_phone, customer_name || '', profileToken]);
          }
        } catch (pe) { console.error('Profile create error:', pe.message); profileToken = null; }
      }
      res.json({ success: true, orderId: orderId, token_no: tokenNo, paid_amount: initialPaid, profile_token: profileToken, total: calculatedTotal });
    } catch (itemErr) {
      console.error('Order items insert error:', itemErr.message);
      res.json({ success: true, orderId: orderId, token_no: tokenNo });
    }
  });
};
app.post('/api/orders', createOrderHandler);
// ================= FULL TABLE SETTLEMENT ROUTE (FOOLPROOF FIX) =================
// ================= FULL TABLE SETTLEMENT ROUTE (FOOLPROOF FIX) =================
app.post('/api/tables/:id/settle', (req, res) => {
  const { payment_mode } = req.body;
  const targetId = req.params.id;
  const mode = (payment_mode || 'Cash').toUpperCase();

  db.get("SELECT table_no FROM floor_tables WHERE id = ? OR table_no = ?", [targetId, targetId], async (err, tableRow) => {
    const actualTableNo = tableRow ? tableRow.table_no : targetId;

    if (mode === 'DUE') {
      try {
        const rows = await dbAllAsync("SELECT customer_phone FROM orders WHERE (table_no = ? OR id = ?) AND status != 'COMPLETED' AND status != 'VOID'", [actualTableNo, targetId]);
        if (rows.some(r => !hasValidPhone(r.customer_phone))) return res.status(400).json({ error: DUE_PHONE_ERROR });
      } catch (e) { return res.status(500).json({ error: e.message }); }
    }

    // orders this settle closes: their e-bill goes out on WhatsApp after the update (website / table-QR / kiosk orders, see waBillAuto)
    const settledIds = mode === 'DUE' ? [] : await dbAllAsync("SELECT id FROM orders WHERE (table_no = ? OR id = ?) AND status != 'COMPLETED' AND status != 'VOID'", [actualTableNo, targetId]).then(r => r.map(x => Number(x.id)), () => []);
    // FULLPROOF FIX: 
    // 1. paid_amount = total kar diya taaki table par koi payable amount (balance) na bache!
    // 2. payment_mode update ho gaya.
    // 3. table_no ko khali ('') kar diya taaki table green (free) ho jaye.
    // 4. Kitchen pending (RUNNING_TABLE) ho toh status nahi chhuda, KOT KDS par bani rahe.
    //    Kitchen done (KOT_DONE) ho toh ab order active list se hata do.
    db.run(
      `UPDATE orders 
       SET payment_mode = ?, 
           paid_amount = total,
           table_no = '',
           status = CASE WHEN UPPER(status) = 'KOT_DONE'
                         THEN (CASE WHEN ? = 'DUE' THEN 'DUE_PENDING' ELSE 'DISPATCHED' END)
                         ELSE status END
       WHERE (table_no = ? OR id = ?) 
         AND status != 'COMPLETED' 
         AND status != 'VOID'`,
      [mode, mode, actualTableNo, targetId],
      function (err2) {
        if (err2) return res.status(500).json({ error: err2.message });
        console.log(`[SETTLE SUCCESS] Table ${actualTableNo} settled via ${mode}. Paid amount updated to total. KDS KOT intact.`);
        if (app.locals.waBillAuto) settledIds.forEach(id => app.locals.waBillAuto(id));
        res.json({ success: true, changes: this.changes });
      }
    );
  });
});
// ================= TOKEN DISPLAY (counter TV) =================
// Only token numbers go out (no customer data). Ready = marked "Ready" on the KDS (kds_checks 'ready', even before dispatch); it stays 10 seconds after the KDS dispatch and then leaves the display. Preparing = the rest still on the KDS.
app.get('/api/token-display', async (req, res) => {
  try {
    await ensureKdsChecks();
    const notDelivery = "UPPER(COALESCE(o.order_type, '')) NOT LIKE '%DELIVERY%' AND o.token_no IS NOT NULL";
    const isReadyStage = "EXISTS (SELECT 1 FROM kds_checks k WHERE k.order_id = o.id AND k.ck = 'ready')";
    const preparing = await dbAllAsync(`SELECT o.token_no FROM orders o WHERE UPPER(o.status) = 'RUNNING_TABLE' AND NOT ${isReadyStage} AND o.created_at::date = CURRENT_DATE AND ${notDelivery} ORDER BY o.id ASC`, []);
    const ready = await dbAllAsync(`SELECT o.token_no FROM orders o
      WHERE ((UPPER(o.status) = 'RUNNING_TABLE' AND ${isReadyStage} AND o.created_at::date = CURRENT_DATE)
         OR (UPPER(o.status) IN ('KOT_DONE', 'DISPATCHED', 'DUE_PENDING', 'COMPLETED') AND o.dispatched_at >= NOW() - INTERVAL '10 seconds'))
        AND ${notDelivery}
      ORDER BY COALESCE(o.dispatched_at, NOW()) DESC, o.id DESC LIMIT 12`, []);
    res.json({ preparing: preparing.map(o => o.token_no), ready: ready.map(o => o.token_no) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.get('/token-display', (req, res) => res.sendFile(path.join(__dirname, 'public', 'token-display.html')));

// ================= KDS API ROUTE (STRICT FILTER) =================
// The kitchen only needs to know how many to make: "Aloo Tikki Burger x2" + the website-offer / stamp free line "Aloo Tikki Burger (FREE) x2" show as ONE row, "Aloo Tikki Burger x4"
// (the order itself keeps both lines for the bill). A free line with no paid twin (e.g. other add-ons) is shown as its own row without the "(FREE)" tag.
function mergeFreeLines(items) {
  const isFree = (i) => / \(FREE\)$/i.test(String(i.name || ''));
  const out = (items || []).filter(i => !isFree(i)).map(i => ({ ...i }));
  (items || []).filter(isFree).forEach(f => {
    const base = String(f.name).replace(/ \(FREE\)$/i, '');
    const twin = out.find(i => i.name === base); // same item AND same add-ons (the add-ons are part of the name) join one row; a different add-on set stays its own row, without the "(FREE)" tag
    if (twin) { twin.qty = (Number(twin.qty) || 0) + (Number(f.qty) || 0); twin.done_qty = (Number(twin.done_qty) || 0) + (Number(f.done_qty) || 0); }
    else out.push({ ...f, name: base });
  });
  return out;
}
app.get('/api/kot', (req, res) => {
  const query = `
    SELECT o.id, o.token_no, o.order_type, o.table_no, o.source, o.via_app, o.customer_note, o.status, o.created_at, TO_CHAR(o.created_at, 'HH12:MI AM') as time,
           COALESCE(o.kds_at, o.kds_seq_at, o.accepted_at, o.created_at) AS kds_at   -- KDS timer start
    FROM orders o 
    WHERE UPPER(o.status) = 'RUNNING_TABLE'
    ORDER BY COALESCE(o.kds_seq_at, o.accepted_at, o.created_at) ASC, o.id ASC   -- KDS shows orders in the sequence they reached the KDS, not by order number
  `;

  db.all(query, [], async (err, orders) => {
    if (err) {
      console.error('KOT fetch error:', err.message);
      return res.json([]);
    }

    if (!orders || orders.length === 0) {
      return res.json([]);
    }

    try {
      const fullOrders = await Promise.all(
        orders.map(order => {
          return new Promise((resolve) => {
            db.all("SELECT id, name, qty, price, notes, user_note, pack_flip, COALESCE(done_qty, 0) AS done_qty FROM order_items WHERE order_id = ? AND name <> 'Delivery Charge' ORDER BY id ASC", [order.id], (err2, items) => {
              resolve({ ...order, items: items || [] });
            });
          });
        })
      );
      // An order whose new items were removed again has nothing left to cook: close it on the KDS like a dispatch would
      const keep = [];
      for (const o of fullOrders) {
        const left = o.items.some(i => (Number(i.qty) || 0) - (Number(i.done_qty) || 0) > 0);
        if (!left && o.items.some(i => Number(i.done_qty) > 0)) {
          await dbAllAsync(`UPDATE orders SET status = CASE
              WHEN UPPER(COALESCE(payment_mode, '')) = 'DUE' THEN 'DUE_PENDING'
              WHEN UPPER(COALESCE(payment_mode, '')) IN ('', 'UNPAID', 'PAY_COUNTER', 'ONLINE_PENDING') OR COALESCE(paid_amount, 0) < total THEN 'KOT_DONE'
              ELSE 'DISPATCHED' END, ready_at = COALESCE(ready_at, CURRENT_TIMESTAMP) WHERE id = ? RETURNING id`, [o.id]).catch(() => {});
        } else keep.push(o);
      }
      res.json(keep.map(o => ({ ...o, items: mergeFreeLines(o.items) })));
    } catch (e) {
      res.json(orders.map(o => ({ ...o, items: [] })));
    }
  });
});
// KDS item ticks are shared between every KDS screen: a tick on one screen shows up on the others.
// Only ticked keys are stored (row_N / row_N_addon_M per order, plus 'ready' = whole order marked ready); unticking deletes the row.
let kdsChecksReady = null;
const ensureKdsChecks = () => kdsChecksReady || (kdsChecksReady = dbAllAsync('CREATE TABLE IF NOT EXISTS kds_checks (order_id INTEGER NOT NULL, ck TEXT NOT NULL, PRIMARY KEY (order_id, ck))', []).catch(e => { kdsChecksReady = null; throw e; }));
app.get('/api/kot/checks', async (req, res) => {
  try {
    await ensureKdsChecks();
    const rows = await dbAllAsync("SELECT k.order_id, k.ck FROM kds_checks k JOIN orders o ON o.id = k.order_id WHERE UPPER(o.status) NOT IN ('BILLED', 'COMPLETED', 'VOID', 'DISPATCHED')", []);
    const out = {};
    rows.forEach(r => { out[r.order_id + '_' + r.ck] = true; });
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});
// body: { changes: { "<orderId>_row_0": true, "<orderId>_row_0_addon_1": false, ... } }
app.post('/api/kot/checks', async (req, res) => {
  try {
    await ensureKdsChecks();
    const changes = (req.body && req.body.changes) || {};
    for (const key of Object.keys(changes).slice(0, 500)) {
      const m = /^(\d+)_(row_\d+(?:_addon_\d+)?|ready)$/.exec(key);
      if (!m) continue;
      if (changes[key]) await dbAllAsync('INSERT INTO kds_checks (order_id, ck) VALUES (?, ?) ON CONFLICT DO NOTHING', [Number(m[1]), m[2]]);
      else await dbAllAsync('DELETE FROM kds_checks WHERE order_id = ? AND ck = ?', [Number(m[1]), m[2]]);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/kot/:id/complete', (req, res) => {
  const orderId = req.params.id;

  // AUTO-DISPATCH REMOVED: Status sirf 'KOT_DONE' set hoga, 'COMPLETED' nahi.
  db.run("UPDATE orders SET status = 'KOT_DONE', ready_at = COALESCE(ready_at, CURRENT_TIMESTAMP) WHERE id = ?", [orderId], (err2) => {
    if (err2) {
      console.error('[KDS COMPLETE ERROR]:', err2.message);
      return res.status(500).json({ error: err2.message });
    }
    console.log(`[KDS COMPLETE] Order #${orderId} marked KOT_DONE.`);
    db.run('UPDATE order_items SET done_qty = qty WHERE order_id = ?', [orderId], () => res.json({ success: true }));
  });
});

app.post('/api/kot/:id/dispatch', (req, res) => {
  const orderId = req.params.id;

  // KDS done: order KDS se hat jayega.
  // - DUE (khata) -> DUE_PENDING taaki Due list me rahe
  // - Payment baaki -> KOT_DONE taaki active list me rahe jab tak payment na ho
  // - Poora paid -> DISPATCHED
  db.run(`UPDATE orders
          SET status = CASE
            WHEN UPPER(COALESCE(payment_mode, '')) = 'DUE' THEN 'DUE_PENDING'
            WHEN UPPER(COALESCE(payment_mode, '')) IN ('', 'UNPAID', 'PAY_COUNTER', 'ONLINE_PENDING')
              OR COALESCE(paid_amount, 0) < total THEN 'KOT_DONE'
            ELSE 'DISPATCHED'
          END,
          ready_at = COALESCE(ready_at, CURRENT_TIMESTAMP),
          dispatched_at = CURRENT_TIMESTAMP
          WHERE id = ?`, [orderId], (err) => {
    if (err) {
      console.error('[KDS DISPATCH ERROR]:', err.message);
      return res.status(500).json({ error: err.message });
    }
    console.log(`[KDS DISPATCH] Order #${orderId} manually dispatched.`);
    // everything on the order is now ready: if items are added later, the KDS only shows the new ones as pending
    db.run('UPDATE order_items SET done_qty = qty WHERE order_id = ?', [orderId], () => res.json({ success: true }));
  });
});

// KDS "Recall recent orders": orders dispatched from the KDS today (not yet settled/delivered) can be sent back to the KDS screen.
const KDS_RECALLABLE = "UPPER(status) IN ('KOT_DONE', 'DISPATCHED', 'DUE_PENDING')";
app.get('/api/kot/recent', async (req, res) => {
  try {
    const orders = await dbAllAsync(`SELECT id, token_no, order_type, table_no, status, TO_CHAR(ready_at, 'HH12:MI AM') AS dispatched_at
      FROM orders
      WHERE ${KDS_RECALLABLE} AND ready_at IS NOT NULL AND ready_at::date = CURRENT_DATE AND delivered_at IS NULL
      ORDER BY ready_at DESC, id DESC LIMIT 50`, []);
    for (const o of orders) {
      const items = await dbAllAsync("SELECT name, qty FROM order_items WHERE order_id = ? AND name <> 'Delivery Charge' ORDER BY id", [o.id]);
      o.items = items;
    }
    res.json(orders);
  } catch (e) {
    console.error('[KDS RECENT ERROR]:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/kot/:id/recall', async (req, res) => {
  try {
    const rows = await dbAllAsync(`UPDATE orders SET status = 'RUNNING_TABLE', ready_at = NULL, kds_at = CURRENT_TIMESTAMP
      WHERE id = ? AND ${KDS_RECALLABLE} AND delivered_at IS NULL RETURNING id`, [req.params.id]);
    if (!rows.length) return res.status(409).json({ error: 'Ye order ab recall nahi ho sakta (settle ho chuka ya delivered hai)' });
    await dbAllAsync('UPDATE order_items SET done_qty = 0 WHERE order_id = ? RETURNING id', [req.params.id]);
    console.log(`[KDS RECALL] Order #${req.params.id} sent back to KDS.`);
    res.json({ success: true });
  } catch (e) {
    console.error('[KDS RECALL ERROR]:', e.message);
    res.status(500).json({ error: e.message });
  }
});
// POS cart: every customer we know (saved customers, website / table QR profiles and anyone who ever placed an order) whose phone starts with,
// or name (or any word of it) starts with, what staff typed. One row per phone (last 10 digits).
app.get('/api/customer-search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase().slice(0, 30).replace(/[\\%_]/g, c => '\\' + c);
    if (!q) return res.json([]);
    const PH = (c) => `RIGHT(REGEXP_REPLACE(COALESCE(${c}, ''), '[^0-9]', '', 'g'), 10)`;
    const NM = (c) => `CASE WHEN LOWER(TRIM(COALESCE(${c}, ''))) IN ('', 'online guest', 'self kiosk guest', 'valued guest', 'walk-in', 'guest') THEN NULL ELSE TRIM(${c}) END`;
    const hit = `LENGTH(t.ph) = 10 AND (t.ph LIKE ? OR LOWER(COALESCE(t.name, '')) LIKE ? OR LOWER(COALESCE(t.name, '')) LIKE ?)`;
    const p = [q + '%', q + '%', '% ' + q + '%'];
    const rows = await dbAllAsync(`
      WITH src AS (
        SELECT * FROM (SELECT ${NM('name')} AS name, ${PH('phone')} AS ph, COALESCE(due_balance, 0) AS due, COALESCE(total_spent, 0) AS spent, 3 AS pr, 0 AS oid FROM customers) t WHERE ${hit}
        UNION ALL
        SELECT * FROM (SELECT ${NM('name')} AS name, ${PH('phone')} AS ph, 0 AS due, 0 AS spent, 2 AS pr, 0 AS oid FROM customer_profiles) t WHERE ${hit}
        UNION ALL
        SELECT * FROM (SELECT ${NM('customer_name')} AS name, ${PH('customer_phone')} AS ph, 0 AS due, 1 AS spent, 1 AS pr, id AS oid FROM orders WHERE UPPER(COALESCE(status, '')) <> 'VOID') t WHERE ${hit}
      )
      SELECT ph AS phone, (ARRAY_AGG(name ORDER BY pr DESC, oid DESC) FILTER (WHERE name IS NOT NULL))[1] AS name, MAX(due) AS due_balance
      FROM src GROUP BY ph ORDER BY SUM(spent) DESC, MAX(oid) DESC LIMIT 8`, [...p, ...p, ...p]);
    res.json(rows);
  } catch (e) { console.error('customer-search error:', e.message); res.json([]); }
});
app.get('/api/customers/:phone', (req, res) => {
  db.get("SELECT * FROM customers WHERE phone = ?", [req.params.phone], (err, row) => res.json(row || null));
});

app.get('/api/customers', (req, res) => {
  db.all("SELECT * FROM customers ORDER BY due_balance DESC, total_spent DESC LIMIT 100", [], (err, rows) => res.json(rows || []));
});

app.get('/api/expenses/today', (req, res) => {
  db.all("SELECT id, title, amount, payment_mode, TO_CHAR(created_at, 'HH12:MI AM') as time FROM expenses WHERE created_at::date = CURRENT_DATE ORDER BY id DESC", [], (err, rows) => res.json(rows || []));
});

app.post('/api/expenses', (req, res) => {
  const { title, amount, payment_mode } = req.body;
  db.all(
    "INSERT INTO expenses (title, amount, payment_mode) VALUES (?, ?, ?) RETURNING id",
    [title, amount, payment_mode || 'CASH'],
    (err, result) => {
      if (err) return res.status(500).json({ error: err.message });
      const id = result && result[0] ? result[0].id : null;
      res.json({ success: true, id });
    }
  );
});

// Owner report: every order of one customer phone number (all dates, newest first, with items). Behind the same owner PIN as the other /api/reports routes.
app.get('/api/reports/customer-orders', async (req, res) => {
  try {
    const phone = String(req.query.phone || '').replace(/\D/g, '').slice(-10);
    if (phone.length !== 10) return res.status(400).json({ error: '10 digit phone number daalein' });
    const orders = await dbAllAsync(`SELECT id, token_no, order_type, table_no, customer_name, customer_phone, payment_mode, status, subtotal, discount, gst, total, COALESCE(paid_amount, total) AS paid_amount, created_at
      FROM orders WHERE RIGHT(customer_phone, 10) = ? AND UPPER(COALESCE(status, '')) <> 'HOLD' ORDER BY id DESC LIMIT 200`, [phone]);
    if (orders.length) {
      const ids = orders.map(o => o.id);
      const items = await dbAllAsync(`SELECT order_id, name, qty, price FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`, ids);
      const by = {}; items.forEach(i => { (by[i.order_id] = by[i.order_id] || []).push({ name: i.name, qty: i.qty, price: i.price }); });
      orders.forEach(o => { o.items = by[o.id] || []; });
    }
    const real = orders.filter(o => !['VOID', 'CANCELLED'].includes(String(o.status || '').toUpperCase()));
    res.json({ phone, orders, summary: { orders: real.length, spent: real.reduce((t, o) => t + (Number(o.total) || 0), 0), last: real.length ? real[0].created_at : null, name: (orders.find(o => o.customer_name) || {}).customer_name || '' } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/reports/analytics', (req, res) => {
  const { startDate, endDate } = req.query;
  const start = startDate ? startDate : new Date().toISOString().slice(0, 10);
  const end = endDate ? endDate : new Date().toISOString().slice(0, 10);

  const summaryQuery = `
    SELECT 
      COUNT(*) AS total_orders,
      COALESCE(SUM(total), 0) AS total_sales,
      COALESCE(SUM(subtotal), 0) AS subtotal_sales,
      COALESCE(SUM(discount), 0) AS total_discount,
      COALESCE(SUM(gst), 0) AS total_gst,
      COALESCE(SUM(CASE WHEN payment_mode = 'CASH' AND status != 'DUE_PENDING' THEN total ELSE 0 END), 0) AS cash_sales,
      COALESCE(SUM(CASE WHEN payment_mode = 'UPI' AND status != 'DUE_PENDING' THEN total ELSE 0 END), 0) AS upi_sales,
      COALESCE(SUM(CASE WHEN payment_mode = 'DUE' OR status = 'DUE_PENDING' THEN total ELSE 0 END), 0) AS due_sales
    FROM orders 
    WHERE (created_at::date BETWEEN ?::date AND ?::date OR DATE(created_at) BETWEEN DATE(?) AND DATE(?))
      AND status IN ('COMPLETED', 'DISPATCHED')
  `;

  const expenseQuery = `
    SELECT 
      COALESCE(SUM(amount), 0) as total_expense,
      COALESCE(SUM(CASE WHEN payment_mode = 'CASH' THEN amount ELSE 0 END), 0) as cash_expense
    FROM expenses 
    WHERE (created_at::date BETWEEN ?::date AND ?::date OR DATE(created_at) BETWEEN DATE(?) AND DATE(?))
  `;

  const topItemsQuery = `
    SELECT oi.name, SUM(oi.qty) as total_qty, SUM(oi.price * oi.qty) as total_revenue
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE (o.created_at::date BETWEEN ?::date AND ?::date OR DATE(o.created_at) BETWEEN DATE(?) AND DATE(?))
      AND o.status IN ('COMPLETED', 'DISPATCHED')
    GROUP BY oi.name
    ORDER BY total_qty DESC
    LIMIT 10
  `;

  const ordersListQuery = `
    SELECT id, token_no, order_type, table_no, customer_name, customer_phone, payment_mode, status, subtotal, discount, gst, total, COALESCE(paid_amount, total) as paid_amount, created_at
    FROM orders 
    WHERE (created_at::date BETWEEN ?::date AND ?::date OR DATE(created_at) BETWEEN DATE(?) AND DATE(?))
      AND status IN ('COMPLETED', 'DISPATCHED')
    ORDER BY id DESC
  `;

  db.get(summaryQuery, [start, end, start, end], (err, summary) => {
    if (err) return res.status(500).json({ error: err.image });
    db.get(expenseQuery, [start, end, start, end], (err2, exp) => {
      const summaryData = summary || {};
      summaryData.total_expense = exp ? exp.total_expense : 0;
      summaryData.cash_expense = exp ? exp.cash_expense : 0;
      summaryData.net_cash_in_hand = (summaryData.cash_sales || 0) - (summaryData.cash_expense || 0);

      db.all(topItemsQuery, [start, end, start, end], (err3, topItems) => {
        db.all(ordersListQuery, [start, end, start, end], async (err4, ordersList) => {
          let fullOrdersList = [];
          if (ordersList && ordersList.length > 0) {
            fullOrdersList = await Promise.all(
              ordersList.map(ord => {
                return new Promise(resolve => {
                  db.all("SELECT name, qty, price FROM order_items WHERE order_id = ?", [ord.id], (errIt, items) => {
                    resolve({ ...ord, items: items || [] });
                  });
                });
              })
            );
          }

          res.json({
            summary: summaryData,
            topItems: topItems || [],
            orders: fullOrdersList,
            range: {start, end}
          });
        });
      });
    });
  });
});

// Discount / Complimentary approval password (override with the DISCOUNT_PASSWORD env var)
const DISCOUNT_PASSWORD = process.env.DISCOUNT_PASSWORD || '';
if (!DISCOUNT_PASSWORD) console.warn('[DISCOUNT] DISCOUNT_PASSWORD env set nahi hai. Discount/complimentary approval tab tak band rahega.');
const discountPasswordOk = (pw) => {
  const a = Buffer.from(String(pw || '')), b = Buffer.from(DISCOUNT_PASSWORD);
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
};
const discountFails = new Map(); // ip -> { n, until }
app.post('/api/verify-discount-password', (req, res) => {
  const ip = req.ip || 'x';
  const f = discountFails.get(ip);
  if (f && f.until > Date.now()) return res.status(429).json({ valid: false, error: 'Bahut galat password. Thodi der baad try karein.' });
  const ok = discountPasswordOk(req.body && req.body.password);
  if (ok) discountFails.delete(ip);
  else { const n = (f && !(f.until && f.until <= Date.now()) ? f.n : 0) + 1; discountFails.set(ip, { n, until: n >= 8 ? Date.now() + 60000 : 0 }); }
  res.json({ valid: ok });
});

app.post('/api/verify-pin', (req, res) => {
  if (pinBlocked(req)) return res.status(429).json({ valid: false, error: 'Too many wrong PIN attempts. 15 minute baad try karein.' });
  db.get("SELECT admin_pin FROM settings WHERE id = 1", [], (err, row) => {
    const valid = req.body.pin === ((row && row.admin_pin) ? row.admin_pin : '8361');
    if (valid) pinOk(req); else pinFailed(req);
    res.json({ valid });
  });
});

// Never expose the owner PIN or the JSON config (gateway secrets live there) through this public endpoint.
app.get('/api/settings', (req, res) => db.get("SELECT * FROM settings WHERE id = 1", [], (err, row) => {
  const out = Object.assign({}, row || {});
  delete out.admin_pin;
  delete out.config;
  res.json(out);
}));

app.post('/api/settings', (req, res) => {
  const { restaurant_name, tagline, address, phone, gstin, default_gst, admin_pin } = req.body;
  db.run(`
    INSERT INTO settings (id, restaurant_name, tagline, address, phone, gstin, default_gst, admin_pin)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      restaurant_name = excluded.restaurant_name, tagline = excluded.tagline, address = excluded.address,
      phone = excluded.phone, gstin = excluded.gstin, default_gst = excluded.default_gst, admin_pin = COALESCE(excluded.admin_pin, settings.admin_pin)
  `, [restaurant_name, tagline, address, phone, gstin, default_gst || 5, admin_pin || null], () => res.json({ success: true }));
});

// Extra settings (map location, delivery distance, table/order automation, phone rules...) live in settings.config (JSON).
// PUT merges the given top-level keys, so each settings card can save only its own section.
async function getSettingsConfig() {
  try {
    const rows = await dbAllAsync('SELECT config FROM settings WHERE id = 1', []);
    return parseJsonSafe(rows[0] && rows[0].config, {}) || {};
  } catch (e) { return {}; }
}
// Settings > Order Timers: the restaurant's own last-30-day numbers (minutes). Kitchen time = KDS done - accepted
// (orders that never needed approval count from order creation); awaiting = accepted - placed.
app.get('/api/order-timer-stats', async (req, res) => {
  try {
    const typeOf = t => (/delivery/i.test(t) ? 'delivery' : /takeaway|pickup/i.test(t) ? 'takeaway' : 'dine_in');
    const counts = await dbAllAsync(`SELECT order_type, COUNT(*) AS n FROM orders WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days' AND COALESCE(status, '') NOT IN ('VOID', 'CANCELLED', 'HOLD') GROUP BY order_type`, []);
    const kitchen = await dbAllAsync(`SELECT order_type, COUNT(*) AS n,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY m) AS med, percentile_cont(0.9) WITHIN GROUP (ORDER BY m) AS p90
      FROM (SELECT order_type, EXTRACT(EPOCH FROM (ready_at - COALESCE(accepted_at, created_at))) / 60 AS m FROM orders
            WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days' AND ready_at IS NOT NULL AND ready_at >= COALESCE(accepted_at, created_at)) t
      GROUP BY order_type`, []);
    const awaiting = await dbAllAsync(`SELECT COUNT(*) AS n, percentile_cont(0.5) WITHIN GROUP (ORDER BY m) AS med, percentile_cont(0.9) WITHIN GROUP (ORDER BY m) AS p90
      FROM (SELECT EXTRACT(EPOCH FROM (accepted_at - created_at)) / 60 AS m FROM orders
            WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days' AND accepted_at IS NOT NULL AND accepted_at >= created_at) t`, []);
    const stages = { dine_in: { n: 0 }, takeaway: { n: 0 }, delivery: { n: 0 }, rider: { n: 0 }, awaiting: { n: 0 }, ready_no_rider: { n: 0 } };
    counts.forEach(r => { stages[typeOf(r.order_type)].n += Number(r.n); });
    const acc = {};
    kitchen.forEach(r => {
      const k = typeOf(r.order_type), a = acc[k] || (acc[k] = { w: 0, med: 0, p90: 0 }), w = Number(r.n);
      a.w += w; a.med += Number(r.med) * w; a.p90 += Number(r.p90) * w;   // merge order_type variants, weighted by count
    });
    Object.keys(acc).forEach(k => { stages[k].usual = acc[k].med / acc[k].w; stages[k].slow = acc[k].p90 / acc[k].w; });
    const aw = awaiting[0];
    if (aw && Number(aw.n) > 0) { stages.awaiting = { n: Number(aw.n), usual: Number(aw.med), slow: Number(aw.p90) }; }
    const to = new Date(), from = new Date(Date.now() - 30 * 86400000);
    res.json({ from: from.toISOString(), to: to.toISOString(), stages });
  } catch (e) {
    console.error('Timer stats error:', e.message);
    res.status(500).json({ error: 'stats unavailable' });
  }
});

// Gateway secrets (payments_secrets) are write-only: never returned, only "is it set" flags.
function publicConfig(cfg) {
  const out = Object.assign({}, cfg);
  const sec = out.payments_secrets || {};
  delete out.payments_secrets;
  out.secrets_set = { key_secret: !!sec.key_secret, webhook_secret: !!sec.webhook_secret };
  return out;
}
app.get('/api/settings/config', async (req, res) => res.json(publicConfig(await getSettingsConfig())));
app.put('/api/settings/config', async (req, res) => {
  const patch = req.body;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return res.status(400).json({ error: 'Invalid settings' });
  const current = await getSettingsConfig();
  const next = Object.assign({}, patch);
  delete next.secrets_set;
  if (next.payments_secrets) {
    // empty value = keep the stored secret
    const merged = Object.assign({}, current.payments_secrets || {});
    ['key_secret', 'webhook_secret'].forEach(k => { if (typeof next.payments_secrets[k] === 'string' && next.payments_secrets[k].trim()) merged[k] = next.payments_secrets[k].trim(); });
    next.payments_secrets = merged;
  }
  const cfg = Object.assign(current, next);
  db.run(`INSERT INTO settings (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config`, [JSON.stringify(cfg)],
    (err) => (err ? res.status(500).json({ error: err.message }) : res.json({ success: true, config: publicConfig(cfg) })));
});


app.get('/api/system/backup', (req, res) => res.download(path.join(__dirname, 'restaurant.db'), `POS_Backup_${new Date().toISOString().slice(0, 10)}.db`));

app.post('/api/system/reset-orders', (req, res) => {
  db.run(`DELETE FROM order_items WHERE order_id IN (
    SELECT id FROM orders WHERE status IN ('COMPLETED', 'DISPATCHED') AND payment_mode != 'DUE'
  )`, [], () => {
    db.run(`DELETE FROM orders WHERE status IN ('COMPLETED', 'DISPATCHED') AND payment_mode != 'DUE'`, [], () => {
      db.run("DELETE FROM expenses", [], () => {
        db.run("DELETE FROM customers WHERE due_balance <= 0", [], () => {
          console.log("[SAFE RESET] Sales reset completed. Due orders preserved.");
          res.json({ success: { status: true }, message: "Settled sales deleted. All Due orders preserved." });
        });
      });
    });
  });
});

// ================= WHATSAPP INTEGRATION APIS =================
app.get('/api/whatsapp/status', (req, res) => {
  res.json({ connected: false, status: 'disconnected', qr: null });
});

app.post('/api/whatsapp/connect', (req, res) => {
  res.json({ success: true, message: 'WhatsApp connection initiated' });
});

app.post('/api/whatsapp/disconnect', (req, res) => {
  res.json({ success: true, message: 'Disconnected successfully' });
});

require('./staffPayroll').register(app, { dbAllAsync, checkOwnerPin });
require('./reports').register(app, { dbAllAsync });
const tableQrApi = require('./tableQr').register(app, { dbAllAsync, typePausedMsg, getSettingsConfig, saveSettingsConfig, storeStatus, createOrderHandler, profileTokenOk, taxableSubtotal, computeDiscount: (a) => engagement.computeDiscount(a) });
async function saveSettingsConfig(patch) {
  const cfg = Object.assign(await getSettingsConfig(), patch);
  await dbAllAsync(`INSERT INTO settings (id, config) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET config = excluded.config RETURNING id`, [JSON.stringify(cfg)]);
}
engagement = require('./engagement').register(app, { dbAllAsync, getSettingsConfig, saveSettingsConfig, discountPasswordOk, isAppRequest });
require('./whatsappBill').register(app, { dbAllAsync, getSettingsConfig, saveSettingsConfig, feedbackInfo: (id) => engagement.feedbackInfo(id), stampStatusAll: (ph, id) => engagement.stampStatusAll(ph, 0, id) }); // e-bill + feedback on WhatsApp (see whatsappBill.js)
require('./pushNotify').register(app, { dbAllAsync, profileTokenOk, shapeTrackOrder, stampStatus: (phone) => engagement.stampStatusAll(phone), getSettingsConfig, saveSettingsConfig });
require('./paytmUpi').register(app, { dbAllAsync, createOrderHandler, settleCustomerDue, computeDiscount: (a) => engagement.computeDiscount(a), discountPasswordOk }); require('./razorpayPay').register(app, { dbAllAsync, createOrderHandler, extraMarkPaid: tableQrApi.markBillPaid });
// Purane link (jaise TadkaTech ki installed home-screen app ka /vishal_foodiez/... ya /menu) par "Cannot GET" ki jagah customer menu kholo.
// Sirf browser page-navigation: /api, /uploads aur extension wali files (js/css/img) ko nahi chhedta.
app.use((req, res, next) => {
  if (req.method !== 'GET' || /^\/(api|uploads)(\/|$)/.test(req.path) || /\.[a-z0-9]{1,8}$/i.test(req.path)) return next();
  if (!(req.headers.accept || '').includes('text/html')) return next();
  res.redirect(302, '/');
});
const PORT = process.env.PORT || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server par port ${PORT} par chal raha hai.`);
});
