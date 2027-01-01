// Vishal Foodiez POS desktop app: shows the POS site and does what the printer agent did
// (silent bill print, ESC/POS image print, cash drawer kick, kitchen network-printer queue).
const { app, BrowserWindow, ipcMain, shell, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const net = require('net');
const { spawn } = require('child_process');

const DEFAULTS = {
  url: 'https://menu.vishalfoodiez.in/index.html',   // the POS ("/" is the customer ordering page)
  printerName: '',                 // empty = the Windows default printer (the billing printer)
  kitchenQueue: true,              // poll the cloud for "item ready" tokens and send them to the kitchen network printer
  kitchenPrinterIP: '192.168.1.87',
  kitchenPrinterPort: 9100,
  labelPrinterIP: '',              // TSC label printer (TE210, LAN): used for label jobs that arrive without an IP
  labelWidth: 50, labelHeight: 25, labelGap: 3,   // one label's size and the gap between rows of labels, in mm
  labelAcross: 2, labelColGap: 3,                 // labels side by side on the roll (2-up roll = 2) and the gap between those columns, in mm
  // bill print settings (Ctrl+Shift+P opens the settings window)
  billDots: 544,                   // printable width in dots: 384 = 58mm paper, 576 = 80mm paper full width, 544 = 80mm with small side margins
  billScale: 100,                  // bill size in % of the paper width (lower = smaller text, more margin)
  billLeft: 0,                     // shift to the right, in dots
  billBottom: 6,                   // blank rows added under the bill, in dots
  billCut: true                    // cut the paper after the bill
};
let cfg = Object.assign({}, DEFAULTS);
const cfgFile = () => path.join(app.getPath('userData'), 'config.json');
function loadConfig() {
  try { cfg = Object.assign({}, DEFAULTS, JSON.parse(fs.readFileSync(cfgFile(), 'utf8'))); }
  catch (e) { try { fs.writeFileSync(cfgFile(), JSON.stringify(DEFAULTS, null, 2)); } catch (e2) {} }
  // v1.0.0 saved "/" (customer page) as the url: fix it
  if (/^https:\/\/menu\.vishalfoodiez\.in\/?$/.test(cfg.url)) { cfg.url = DEFAULTS.url; try { fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2)); } catch (e) {} }
}
const log = (...a) => { try { fs.appendFileSync(path.join(app.getPath('userData'), 'app.log'), new Date().toISOString() + ' ' + a.join(' ') + os.EOL); } catch (e) {} console.log(...a); };

if (!app.requestSingleInstanceLock()) app.quit();

let win = null, rawProc = null, rawBuf = '', rawSeq = 0;
const rawWaiting = new Map();

// ---------- RAW printer helper (persistent powershell) ----------
function startRaw() {
  const script = app.isPackaged ? path.join(process.resourcesPath, 'raw.ps1') : path.join(__dirname, 'raw.ps1');
  rawProc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script], { windowsHide: true });
  rawProc.stdout.on('data', (d) => {
    rawBuf += d.toString();
    let i;
    while ((i = rawBuf.indexOf('\n')) >= 0) {
      const line = rawBuf.slice(0, i).trim(); rawBuf = rawBuf.slice(i + 1);
      const [id, res] = line.split('\t');
      const w = rawWaiting.get(id);
      if (w) { rawWaiting.delete(id); clearTimeout(w.t); w.resolve(res === 'OK'); }
    }
  });
  rawProc.on('exit', () => { rawProc = null; rawWaiting.forEach((w) => { clearTimeout(w.t); w.resolve(false); }); rawWaiting.clear(); });
  rawProc.on('error', (e) => log('raw helper error', e.message));
}
let printerNameCache = '';
async function billingPrinter() {
  if (cfg.printerName) return cfg.printerName;
  if (printerNameCache) return printerNameCache;
  try {
    const list = await win.webContents.getPrintersAsync();
    const p = list.find((x) => x.isDefault) || list[0];
    if (p) printerNameCache = p.name;
  } catch (e) {}
  return printerNameCache;
}
async function sendRaw(bytes) {
  const printer = await billingPrinter();
  if (!printer) { log('no printer found'); return false; }
  if (!rawProc) startRaw();
  const id = String(++rawSeq);
  const file = path.join(os.tmpdir(), 'vf-raw-' + id + '-' + Date.now() + '.bin');
  fs.writeFileSync(file, Buffer.from(bytes));
  const ok = await new Promise((resolve) => {
    const t = setTimeout(() => { rawWaiting.delete(id); resolve(false); }, 15000);
    rawWaiting.set(id, { resolve, t });
    rawProc.stdin.write(id + '\t' + printer + '\t' + file + '\n');
  });
  fs.unlink(file, () => {});
  if (!ok) { printerNameCache = ''; log('raw print failed on printer', printer); }
  return ok;
}

// ---------- ESC/POS bitmap (same as agent.ps1 Build-EscPosImage) ----------
function buildEscPosImage(job) {
  const w = job.width | 0, h = job.height | 0, img = Buffer.from(String(job.data), 'base64'), rowBytes = w / 8;
  const copies = Math.max(1, Math.min(5, job.copies | 0 || 1)), parts = [];
  for (let c = 0; c < copies; c++) {
    parts.push(Buffer.from([0x1B, 0x40, 0x1D, 0x4C, 0x00, 0x00, 0x1D, 0x57, 0x40, 0x02]));
    for (let y = 0; y < h; y += 200) {
      const band = Math.min(200, h - y);
      parts.push(Buffer.from([0x1D, 0x76, 0x30, 0x00, rowBytes & 0xFF, rowBytes >> 8, band & 0xFF, band >> 8]));
      parts.push(img.subarray(y * rowBytes, (y + band) * rowBytes));
    }
    if (job.cut !== false) parts.push(Buffer.from([0x1D, 0x56, 0x41, 0x03]));
    else parts.push(Buffer.from([0x1B, 0x64, 0x04])); // no cutter: feed 4 lines so the slip can be torn off
  }
  return Buffer.concat(parts);
}

// ---------- silent HTML print (replaces the --kiosk-printing Chrome window) ----------
async function printHtml(html) {
  // the POS page appends its own window.print() script for the browser route: remove it, we print from here
  html = String(html).replace(/<script>[^]*?window\.print\(\)[^]*?<\/script>/gi, '');
  const dir = path.join(os.tmpdir(), 'vf-print'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'bill-' + Date.now() + '.html'); fs.writeFileSync(file, html, 'utf8');
  const pw = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
  try {
    await pw.loadFile(file);
    await new Promise((r) => setTimeout(r, 400)); // let images (QR, logo) finish
    const printer = await billingPrinter();
    return await new Promise((resolve) => {
      const opts = { silent: true, printBackground: true, margins: { marginType: 'none' } };
      if (printer) opts.deviceName = printer;
      pw.webContents.print(opts, (ok, why) => { if (!ok) log('print failed:', why); resolve(!!ok); });
    });
  } catch (e) { log('printHtml error', e.message); return false; }
  finally { try { pw.destroy(); } catch (e) {} setTimeout(() => fs.unlink(file, () => {}), 60000); }
}

// ---------- bill as ESC/POS bitmap, rendered by Chromium itself (html2canvas dropped spaces / drifted lines on the Windows PCs) ----------
async function printBillBitmap(html, copies) {
  html = String(html).replace(/<script>[^]*?window\.print\(\)[^]*?<\/script>/gi, '');
  const dir = path.join(os.tmpdir(), 'vf-print'); fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'bill-' + Date.now() + '.html'); fs.writeFileSync(file, html, 'utf8');
  // frameless + enableLargerThanScreen: a long bill must not be shrunk to the screen height (that cut off the bottom / right of the slip)
  const pw = new BrowserWindow({ show: false, frame: false, enableLargerThanScreen: true, width: 420, height: 900, useContentSize: true, webPreferences: { sandbox: true, backgroundThrottling: false } });
  try {
    await pw.loadFile(file);
    await pw.webContents.insertCSS('html,body{overflow:hidden !important}'); // no scrollbar eating the right edge
    await new Promise((r) => setTimeout(r, 500)); // let images (logo, QR) finish
    const box = await pw.webContents.executeJavaScript('(function(){var b=document.body.getBoundingClientRect(),l=document.body.lastElementChild,e=l?l.getBoundingClientRect().bottom:b.bottom;return [b.left,b.width,Math.ceil(e+8)];})()');
    const x = Math.floor(box[0]), w = Math.ceil(box[1]), h = box[2];
    const DOTS = Math.max(8, (Math.round(Number(cfg.billDots) || 544) >> 3) << 3);   // paper width, multiple of 8
    const scale = Math.max(30, Math.min(100, Number(cfg.billScale) || 100)) / 100;
    const left = Math.max(0, Math.round(Number(cfg.billLeft) || 0));
    const bottom = Math.max(0, Math.round(Number(cfg.billBottom) || 0));
    const CW = Math.max(8, Math.round(DOTS * scale));                                 // bill width inside the paper
    // The bill is only ~260 px wide on screen but ~544 dots on paper: capturing it at 1x and stretching it made the text soft.
    // Zoom the page so the text is drawn (as real vector text) at paper resolution, then capture that.
    const z = Math.max(1, Math.min(4, CW / w));
    pw.webContents.setZoomFactor(z);
    pw.setContentSize(Math.ceil((x + w + 10) * z), Math.ceil((h + 10) * z));
    await new Promise((r) => setTimeout(r, 350));
    let img = await pw.webContents.capturePage({ x: Math.floor(x * z), y: 0, width: Math.round(w * z), height: Math.round(h * z) });
    const H = Math.max(1, Math.round(img.getSize().height * CW / img.getSize().width));
    img = img.resize({ width: CW, height: H, quality: 'best' });
    const px = img.toBitmap(), rowBytes = DOTS / 8, bytes = Buffer.alloc(rowBytes * H); // BGRA in, 1 bit out
    const off = Math.min(left + (cfg.billScale < 100 ? Math.round((DOTS - CW) / 2) : 0), DOTS - 1); // a scaled-down bill is centred, then shifted by "left"
    for (let y = 0; y < H; y++) for (let xx = 0; xx < CW; xx++) {
      const ox = xx + off; if (ox >= DOTS) break;
      const i = (y * CW + xx) * 4;
      if (px[i + 3] > 40 && (px[i + 2] * 0.3 + px[i + 1] * 0.59 + px[i] * 0.11) < 170) bytes[y * rowBytes + (ox >> 3)] |= (0x80 >> (ox & 7));
    }
    let last = 0;
    for (let y = H - 1; y >= 0 && !last; y--) for (let q = 0; q < rowBytes; q++) if (bytes[y * rowBytes + q]) { last = y; break; }
    const outH = Math.min(H, last + 1) + bottom, full = Buffer.concat([bytes.subarray(0, Math.min(H, last + 1) * rowBytes), Buffer.alloc(bottom * rowBytes)]);
    return await sendRaw(buildEscPosImage({ width: DOTS, height: outH, copies, cut: cfg.billCut !== false, data: full.toString('base64') }));
  } catch (e) { log('printBillBitmap error', e.message); return false; }
  finally { try { pw.destroy(); } catch (e) {} setTimeout(() => fs.unlink(file, () => {}), 60000); }
}
ipcMain.handle('print-bill', async (e, html, copies) => ({ success: await printBillBitmap(html, Math.max(1, Math.min(5, copies | 0 || 1))) }));
// ---------- printer settings window (Ctrl+Shift+P) ----------
const SETTING_KEYS = ['printerName', 'billDots', 'billScale', 'billLeft', 'billBottom', 'billCut', 'kitchenPrinterIP', 'labelPrinterIP', 'labelWidth', 'labelHeight', 'labelGap', 'labelAcross', 'labelColGap'];
let settingsWin = null;
function openSettings() {
  if (settingsWin) { settingsWin.focus(); return; }
  settingsWin = new BrowserWindow({ width: 520, height: 780, parent: win || undefined, title: 'Printer Settings', autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false } });
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.on('closed', () => { settingsWin = null; });
}
ipcMain.handle('open-settings', () => { openSettings(); return true; });
ipcMain.handle('get-settings', async () => {
  let printers = []; try { printers = (await win.webContents.getPrintersAsync()).map((p) => ({ name: p.name, isDefault: !!p.isDefault })); } catch (e) {}
  const s = {}; SETTING_KEYS.forEach((k) => { s[k] = cfg[k]; });
  return { settings: s, printers, version: app.getVersion() };
});
ipcMain.handle('save-settings', (e, s) => {
  const num = (v, lo, hi, d) => { v = Number(v); return isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : d; };
  cfg.printerName = String((s && s.printerName) || '');
  cfg.billDots = num(s && s.billDots, 64, 832, DEFAULTS.billDots);
  cfg.billScale = num(s && s.billScale, 30, 100, DEFAULTS.billScale);
  cfg.billLeft = num(s && s.billLeft, 0, 200, DEFAULTS.billLeft);
  cfg.billBottom = num(s && s.billBottom, 0, 200, DEFAULTS.billBottom);
  cfg.billCut = !(s && s.billCut === false);
  if (s && s.kitchenPrinterIP !== undefined) cfg.kitchenPrinterIP = lanIp(s.kitchenPrinterIP) || cfg.kitchenPrinterIP;   // the fallback IP; each token normally brings the IP set in the KDS settings
  if (s && s.labelPrinterIP !== undefined) cfg.labelPrinterIP = s.labelPrinterIP === '' ? '' : (lanIp(s.labelPrinterIP) || cfg.labelPrinterIP);
  cfg.labelWidth = num(s && s.labelWidth, 20, 100, DEFAULTS.labelWidth);
  cfg.labelHeight = num(s && s.labelHeight, 10, 100, DEFAULTS.labelHeight);
  cfg.labelGap = num(s && s.labelGap, 0, 10, DEFAULTS.labelGap);
  cfg.labelAcross = num(s && s.labelAcross, 1, 3, DEFAULTS.labelAcross);
  cfg.labelColGap = num(s && s.labelColGap, 0, 10, DEFAULTS.labelColGap);
  printerNameCache = '';
  try { fs.writeFileSync(cfgFile(), JSON.stringify(cfg, null, 2)); } catch (err) { log('save settings', err.message); return false; }
  return true;
});
ipcMain.handle('test-print', async () => {
  const row = (a, b, c, d) => '<tr><td class="nm">' + a + '</td><td class="q">' + b + '</td><td class="r">' + c + '</td><td class="a">' + d + '</td></tr>';
  const html = '<html><head><style>body{font-family:Arial,sans-serif;font-size:13px;color:#000;margin:0;padding:2px 6px 0;width:68mm}.c{text-align:center}.t{border:2.5px solid #000;font-size:26px;font-weight:900;text-align:center;padding:4px 0;margin:6px 0}.d{border-top:1.5px dashed #000;margin:6px 0}table{width:100%;border-collapse:collapse;table-layout:fixed}th{border-bottom:1.5px solid #000;font-size:12px}td{padding:3px 0}.nm{font-weight:700;text-align:left}.q{width:8mm;text-align:center}.r{width:13mm;text-align:right}.a{width:16mm;text-align:right}</style></head><body>' +
    '<div class="c" style="font-size:18px;font-weight:900">VISHAL FOODIEZ</div><div class="c" style="font-size:11px">TEST PRINT - left / right edge check</div><div class="t">TOKEN #1</div><div>&#9664; left edge ........ right edge &#9654;</div><div class="d"></div>' +
    '<table><thead><tr><th class="nm">Item</th><th class="q">Qty</th><th class="r">Rate</th><th class="a">Amount</th></tr></thead><tbody>' + row('Spicy Paneer Burger', 2, '89.00', '178.00') + row('Oreo Shake', 1, '99.00', '99.00') + '</tbody></table>' +
    '<div class="d"></div><div style="display:flex;justify-content:space-between;font-size:16px;font-weight:900"><span>TOTAL BILL:</span><span>&#8377;277.00</span></div><div class="c" style="font-size:11px;margin-top:4px">Thanks For Visiting Us!</div></body></html>';
  return { success: await printBillBitmap(html, 1) };
});
// Settings > "Test kitchen printer": sends one test token to the given IP (or the saved one) so the connection can be checked without the KDS
ipcMain.handle('test-kitchen', async (e, ip) => {
  const use = lanIp(ip) || cfg.kitchenPrinterIP;
  try {
    await sendToKitchen(kitchenPayload({ order_id: 'TEST', table: 'TEST', qty: 1, item_name: 'TEST TOKEN - ' + use, addons: [], time: new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) }), use);
    log('kitchen test token printed on', use);
    return { success: true, ip: use };
  } catch (err) { log('kitchen test error', use, err.message); return { success: false, ip: use, error: err.message }; }
});
// Settings: one sample label, and a gap calibration (the printer measures the label length / gap by feeding a few labels; run it once after loading a new roll)
ipcMain.handle('test-label', async (e, ip) => {
  const use = lanIp(ip) || lanIp(cfg.labelPrinterIP) || cfg.kitchenPrinterIP;
  try {
    await sendToKitchen(tsplPayload({ order_id: 'TEST', food_type: 'nonveg', table: 'Dine-In', qty: 2, item_name: 'Chicken Zinger Burger', addons: ['Cheese Slice', 'Mayo Dip'], time: new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' }) }), use);
    log('label test printed on', use);
    return { success: true, ip: use };
  } catch (err) { log('label test error', use, err.message); return { success: false, ip: use, error: err.message }; }
});
ipcMain.handle('calibrate-label', async (e, ip) => {
  const use = lanIp(ip) || lanIp(cfg.labelPrinterIP) || cfg.kitchenPrinterIP;
  try {
    await sendToKitchen(Buffer.from(`SIZE ${labelMediaWidth()} mm,${cfg.labelHeight} mm\r\nGAPDETECT\r\n`, 'latin1'), use);
    log('label gap calibration sent to', use);
    return { success: true, ip: use };
  } catch (err) { log('label calibrate error', use, err.message); return { success: false, ip: use, error: err.message }; }
});
ipcMain.handle('print-html', async (e, html) => ({ success: await printHtml(html) }));
ipcMain.handle('print-image', async (e, job) => { try { return { success: await sendRaw(buildEscPosImage(job)) }; } catch (err) { log('print-image', err.message); return { success: false }; } });
ipcMain.handle('kick-drawer', async () => ({ success: await sendRaw([0x1B, 0x70, 0x01, 0x19, 0xFA]) }));

// ---------- kitchen "item ready" queue -> network printer (same as agent.ps1) ----------
let processed = new Set(), pollBusy = false;
const historyFile = () => path.join(app.getPath('userData'), 'processed.txt');
function kitchenPayload(job) {
  const ESC = '\x1B', GS = '\x1D', n = Math.max(1, parseInt(job.qty, 10) || 1);
  let out = '';
  for (let t = 1; t <= n; t++) {
    out += ESC + '@' + ESC + 'a\x01' + ESC + 'E\x01' + `ITEM READY (${t}/${n})\n` + ESC + 'E\x00' + `Order #${job.order_id} | ${job.table}\n--------------------------------\n` +
      ESC + 'a\x00' + ESC + '!\x38' + `1 x ${job.item_name}\n` + ESC + '!\x00' +
      [].concat(job.addons || []).filter(Boolean).map((a) => `+ ${a}\n`).join('') +
      '--------------------------------\n' + ESC + 'a\x01' + `Time: ${job.time}\n\n\n` + GS + 'V\x41\x00';
  }
  return Buffer.from(out, 'latin1');
}
// the printer IP set in the KDS settings arrives with each job (private LAN addresses only); the config.json value is the fallback
const lanIp = (v) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(v || '').trim());
  if (!m) return '';
  const o = m.slice(1).map(Number);
  if (o.some((x) => x > 255)) return '';
  return (o[0] === 10 || (o[0] === 172 && o[1] >= 16 && o[1] <= 31) || (o[0] === 192 && o[1] === 168)) ? o.join('.') : '';
};
// ---- TSC label printer (TE210, TSPL): one label per unit of an item ----
// 203 dpi = 8 dots per mm. Built-in fonts: "2" = 12x20 dots, "3" = 16x24 dots.
// the printer's fonts are plain ASCII: emoji / other symbols in a menu name ("🌯Crispy Veggie Wrap") are dropped, not printed as ??
const tsplTxt = (s) => String(s == null ? '' : s).replace(/[^\x20-\x7E]/g, '').replace(/"/g, "'").replace(/\\/g, '/').replace(/\s+/g, ' ').trim();
function wrapText(s, width, maxLines) {
  const words = tsplTxt(s).split(/\s+/).filter(Boolean), lines = [];
  let cur = '';
  for (const w of words) {
    if ((cur + ' ' + w).trim().length <= width) { cur = (cur + ' ' + w).trim(); continue; }
    if (cur) lines.push(cur);
    cur = w.length > width ? w.slice(0, width) : w;
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) { lines.length = maxLines; lines[maxLines - 1] = lines[maxLines - 1].slice(0, Math.max(1, width - 1)) + '~'; }
  return lines;
}
// The printer centres a SIZE narrower than the roll, so on a 2-up roll SIZE must be the width of the WHOLE roll (both labels + the gap) and each label is drawn at its own column offset.
const labelMediaWidth = () => cfg.labelAcross * cfg.labelWidth + (cfg.labelAcross - 1) * cfg.labelColGap;
// "+Cheese Slice +Mayo Dip +Extra Onion" -> lines of whole add-ons (an add-on longer than a line is cut with ~). Too many for maxLines: the rest is counted as "+N" on the last line.
function wrapAddons(list, width, maxLines) {
  const lines = []; let cur = '', i = 0;
  for (; i < list.length; i++) {
    const t = list[i].length > width ? list[i].slice(0, width - 1) + '~' : list[i];
    if (!cur) cur = t;
    else if ((cur + ' ' + t).length <= width) cur += ' ' + t;
    else { if (lines.length === maxLines - 1) break; lines.push(cur); cur = t; }
  }
  if (cur) lines.push(cur);
  if (i < list.length && lines.length) {   // not everything fitted: say how many are left
    const suf = ' (+' + (list.length - i) + ')', last = lines[lines.length - 1];
    lines[lines.length - 1] = (last + suf).length <= width ? last + suf : last.slice(0, width - suf.length) + suf;
  }
  return lines;
}
// Veg / Non-Veg / Egg mark for a label (black & white printer, so shapes + a word instead of green / red):
// VEG = box with a filled circle, NON-VEG = box with a filled triangle, EGG = box with a ring. Drawn with BARs only (works on every TSPL firmware).
function foodMarkTspl(type, x, y) {
  const S = 40, cx = x + S / 2, cy = y + S / 2;
  let out = `BOX ${x},${y},${x + S},${y + S},3\r\n`;
  const bar = (bx, by, bw, bh) => { out += `BAR ${Math.round(bx)},${Math.round(by)},${Math.max(1, Math.round(bw))},${bh}\r\n`; };
  if (type === 'nonveg') {
    for (let r = 0; r <= 22; r += 2) { const w = 2 + (r / 22) * 22; bar(cx - w / 2, cy - 12 + r, w, 2); }
  } else {
    const R = 11, ri = 6;
    for (let dy = -R; dy < R; dy += 2) {
      const half = Math.floor(Math.sqrt(R * R - dy * dy));
      if (type === 'egg' && Math.abs(dy) < ri) { const ih = Math.floor(Math.sqrt(ri * ri - dy * dy)); bar(cx - half, cy + dy, half - ih, 2); bar(cx + ih, cy + dy, half - ih, 2); }
      else bar(cx - half, cy + dy, half * 2, 2);
    }
  }
  return out;
}
function tsplPayload(job) {
  const n = Math.max(1, Math.min(20, parseInt(job.qty, 10) || 1));
  const W = cfg.labelWidth, H = cfg.labelHeight, across = cfg.labelAcross, dotsW = W * 8, dotsH = H * 8;
  const nameChars = Math.max(8, Math.floor((dotsW - 16) / 16)), smallChars = Math.max(10, Math.floor((dotsW - 16) / 14));   // font 2 is ~14 dots per letter on the real label
  const ft = ['veg', 'nonveg', 'egg'].includes(job.food_type) ? job.food_type : '';
  const ftWord = { veg: 'VEG', nonveg: 'NON-VEG', egg: 'EGG' }[ft] || '', markX = dotsW - 8 - 40, wordW = ftWord.length * 14 + 14;   // the printer's font 2 (bold = drawn twice) is about 14 dots per letter on the real label
  const topChars = Math.max(6, Math.floor((ft ? markX - wordW - 8 : dotsW - 16) / 14));
  const head = tsplTxt(job.time), addList = [].concat(job.addons || []).map((a) => tsplTxt(a)).filter(Boolean).map((a) => '+' + a);
  let out = '';
  for (let first = 1; first <= n; first += across) {   // one feed = one row of labels: units first .. first+across-1
    out += `SIZE ${labelMediaWidth()} mm,${H} mm\r\nGAP ${cfg.labelGap} mm,0 mm\r\nDIRECTION 1\r\nCLS\r\n`;
    for (let c = 0; c < across && first + c <= n; c++) {
      const x = Math.round(c * (W + cfg.labelColGap) * 8) + 8;
      out += `TEXT ${x},6,"2",0,1,1,"${wrapText('#' + job.order_id + '  ' + (job.table || ''), ft ? topChars : smallChars, 1)[0] || ''}"\r\n`;
      if (ft) out += foodMarkTspl(ft, x + markX, 4) + `TEXT ${x + markX - wordW},14,"2",0,1,1,"${ftWord}"\r\nTEXT ${x + markX - wordW + 1},14,"2",0,1,1,"${ftWord}"\r\n`;
      // item name: big and bold. A short name (up to ~12 characters) gets the biggest font on one line, others a big font on up to 2 lines.
      // The printer has no bold, so each line is printed twice, 1 dot apart.
      const nm = tsplTxt(job.item_name), one = nm.length <= Math.floor((dotsW - 16) / 32), nameY0 = ft ? 44 : 30;   // the Veg / Non-Veg mark sits at the top right, so the name starts a bit lower
      // EVERY add-on is printed. Levels, from biggest to smallest text, until all add-ons fit between the name and the time line (the last one is the densest; "(+N)" only if even that is not enough)
      const levels = [
        { nf: one ? '5' : '4', nh: one ? 48 : 32, nc: one ? 99 : Math.floor((dotsW - 16) / 24), nl: one ? 1 : 2, af: '2', ap: 21, ac: smallChars },
        { nf: one ? '5' : '4', nh: one ? 48 : 32, nc: one ? 99 : Math.floor((dotsW - 16) / 24), nl: one ? 1 : 2, af: '1', ap: 14, ac: Math.floor((dotsW - 16) / 10) },
        { nf: '3', nh: 24, nc: Math.floor((dotsW - 16) / 19), nl: 2, af: '1', ap: 14, ac: Math.floor((dotsW - 16) / 10) },
        { nf: '3', nh: 24, nc: Math.floor((dotsW - 16) / 19), nl: 1, af: '1', ap: 13, ac: Math.floor((dotsW - 16) / 10) }
      ];
      let lv = levels[levels.length - 1], nameLines = [], addTop = 0, addRows = 1;
      for (const L of levels) {
        const nl = L.nl === 1 && L.nc === 99 ? [nm] : wrapText(nm, L.nc, L.nl), top = nameY0 + nl.length * (L.nh + 2) + 4, room = Math.max(1, Math.floor((dotsH - 34 - top) / L.ap));
        lv = L; nameLines = nl; addTop = top; addRows = room;
        if (!addList.length || wrapAddons(addList, L.ac, 99).length <= room) break;
      }
      // The printer has no bold, so each name line is printed twice, 1 dot apart.
      nameLines.forEach((l, i) => { const y = nameY0 + i * (lv.nh + 2); out += `TEXT ${x},${y},"${lv.nf}",0,1,1,"${l}"\r\nTEXT ${x + 1},${y},"${lv.nf}",0,1,1,"${l}"\r\n`; });
      wrapAddons(addList, lv.ac, addRows).forEach((l, i) => { out += `TEXT ${x},${addTop + i * lv.ap},"${lv.af}",0,1,1,"${l}"\r\n`; });
      out += `TEXT ${x},${dotsH - 26},"2",0,1,1,"${head}   ${first + c}/${n}"\r\n`;
    }
    out += 'PRINT 1,1\r\n';
  }
  return Buffer.from(out, 'latin1');
}
function sendToKitchen(buf, ip) {
  return new Promise((resolve, reject) => {
    const s = new net.Socket(); let done = false;
    const end = (err) => { if (done) return; done = true; s.destroy(); err ? reject(err) : resolve(); };
    s.setTimeout(5000, () => end(new Error('kitchen printer timeout')));
    s.on('error', end);
    s.connect(cfg.kitchenPrinterPort, ip || cfg.kitchenPrinterIP, () => s.write(buf, () => end()));
  });
}
async function pollKitchen() {
  if (pollBusy) return; pollBusy = true;
  try {
    const base = new URL(cfg.url).origin;
    const r = await fetch(base + '/api/print/pending-queue?v=' + encodeURIComponent(app.getVersion()), { signal: AbortSignal.timeout(8000) });   // the version tells the server this exe understands the printer IP / type of a job
    const j = await r.json();
    for (const job of (j && j.success && j.jobs) || []) {
      const key = String(job.id);
      if (processed.has(key)) continue;
      try {
        const label = job.printer_type === 'tspl';
        const ip = lanIp(job.printer_ip) || (label ? lanIp(cfg.labelPrinterIP) : '') || cfg.kitchenPrinterIP;
        await sendToKitchen(label ? tsplPayload(job) : kitchenPayload(job), ip);
        processed.add(key); fs.appendFileSync(historyFile(), key + '\r\n');
        log('kitchen printed order', job.order_id, 'on', ip, job.printer_type === 'tspl' ? '(label)' : '');
        fetch(base + '/api/print/acknowledge', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jobId: job.id, id: job.id }) }).catch(() => {});
      } catch (e) { log('kitchen print error', e.message); }
    }
  } catch (e) { /* network hiccup */ }
  pollBusy = false;
}

// ---------- window ----------
function createWindow() {
  win = new BrowserWindow({ width: 1366, height: 768, show: false, autoHideMenuBar: true, title: 'Vishal Foodiez POS',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false } });
  win.webContents.on('before-input-event', (e, input) => { if (input.type === 'keyDown' && input.control && input.shift && String(input.key).toLowerCase() === 'p') { e.preventDefault(); openSettings(); } });
  // the app version is shown in the window title, so it is clear which build is running
  win.on('page-title-updated', (e, t) => { e.preventDefault(); win.setTitle(t + '   |   POS app v' + app.getVersion()); });
  win.maximize(); win.show();
  win.loadURL(cfg.url);
  win.webContents.on('did-fail-load', (e, code, desc, url, isMain) => {
    if (isMain && code !== -3) win.loadFile(path.join(__dirname, 'offline.html'), { query: { u: cfg.url } });
  });
  // popups on the same site (customer display, reports) open inside the app; everything else (wa.me etc.) opens in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(new URL(cfg.url).origin)) {
      // customer display: open straight fullscreen on the 2nd monitor (no click needed; requestFullscreen from the page would need one)
      if (/\/customer(\?|$)/.test(url)) {
        const primary = screen.getPrimaryDisplay();
        const second = screen.getAllDisplays().find(d => d.id !== primary.id);
        if (second) return { action: 'allow', overrideBrowserWindowOptions: { x: second.bounds.x, y: second.bounds.y, width: second.bounds.width, height: second.bounds.height, fullscreen: true, autoHideMenuBar: true, webPreferences: { backgroundThrottling: false } } };
      }
      return { action: 'allow' };
    }
    shell.openExternal(url); return { action: 'deny' };
  });
  // customer display: never throttle it while it is not the focused window, and bring it to the front on its own
  win.webContents.on('did-create-window', (child, details) => {
    if (!/\/customer(\?|$)/.test(details.url)) return;
    try { child.webContents.setBackgroundThrottling(false); } catch (e) {}
    child.once('ready-to-show', () => { try { child.showInactive(); } catch (e) {} });
  });
  win.on('closed', () => { win = null; });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
// notification beeps (Web Audio) must start without the staff clicking anything first
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// bill capture: Windows ClearType (coloured edge pixels) and fractional glyph positions turn into soft, blurry strokes once the bill is thresholded to 1 bit
app.commandLine.appendSwitch('disable-lcd-text');
app.commandLine.appendSwitch('disable-font-subpixel-positioning');
app.whenReady().then(() => {
  loadConfig();
  try { processed = new Set(fs.readFileSync(historyFile(), 'utf8').split(/\r?\n/).filter(Boolean)); } catch (e) {}
  session.defaultSession.setPermissionRequestHandler((wc, perm, cb) => cb(true)); // window-management (2nd screen), notifications, etc.
  session.defaultSession.setPermissionCheckHandler(() => true);
  app.setLoginItemSettings({ openAtLogin: true });
  createWindow();
  startRaw();
  if (cfg.kitchenQueue) setInterval(pollKitchen, 2000);
});
app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => { try { if (rawProc) rawProc.kill(); } catch (e) {} });
