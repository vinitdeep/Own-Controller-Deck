// PhoneDeck — main process. Turns an Android phone into a Stream Deck + dashboard.
const { app, BrowserWindow, Tray, Menu, ipcMain, dialog, shell, nativeImage, desktopCapturer, session, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const QRCode = require('qrcode');

const cfg = require('./src/config');
const { createServer } = require('./src/server');
const helper = require('./src/winhelper');
const actions = require('./src/actions');
const hardware = require('./src/hardware');
const weather = require('./src/weather');
const adb = require('./src/adb');
const obs = require('./src/obs');

// PHONEDECK_DATA=<folder> runs a separate profile (own settings, own instance), handy for demos and tests.
if (process.env.PHONEDECK_DATA) app.setPath('userData', path.resolve(process.env.PHONEDECK_DATA));
// Start with Windows. Windows only matches the entry when asked with the same args.
const LOGIN_ARGS = ['--hidden'];
// The portable exe unpacks to a temp folder on every run, so register the real file instead.
const loginPath = () => process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
const loginItemOn = () => app.isPackaged && app.getLoginItemSettings({ path: loginPath(), args: LOGIN_ARGS }).openAtLogin;
function setLoginItem(on) {
  if (!app.isPackaged) return false; // never register the dev copy (electron.exe)
  app.setLoginItemSettings({ openAtLogin: !!on, path: loginPath(), args: LOGIN_ARGS });
  return loginItemOn();
}

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

let win = null;
let captureWin = null;
let tray = null;
let server = null;
let port = 8787;
let quitting = false;
let mediaDir = null;
let iconDir = null;

// ---------- live state shared with phones ----------
const live = { hw: null, weather: null, np: null, npThumb: null, obs: null, vol: null, devices: [] };

const phones = () => [...server.clients].filter((c) => c.authed && (c.role === 'phone' || c.role === 'preview'));
const realPhones = () => [...server.clients].filter((c) => c.authed && c.role === 'phone');

function lanIps() {
  const bad = /vEthernet|WSL|Hyper-V|VirtualBox|VMware|NordLynx|Loopback|Tailscale|ZeroTier|Bluetooth|vpn|tap/i;
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      out.push({ name, ip: a.address, preferred: !bad.test(name) && /^(192\.168|10\.|172\.(1[6-9]|2\d|3[01]))/.test(a.address) });
    }
  }
  return out.sort((a, b) => b.preferred - a.preferred);
}

function sendUi(channel, data) { if (win && !win.isDestroyed()) win.webContents.send(channel, data); }

function uiState() {
  const c = cfg.get();
  return {
    config: c, port, version: app.getVersion(), lanIps: lanIps(), devices: live.devices,
    obs: obs.state(), phones: realPhones().map((p) => ({ id: p.id, via: p.local ? 'usb' : 'wifi', ip: p.ip, info: p.info })),
    loginItem: loginItemOn(), mediaDir,
  };
}
function pushUiState() { sendUi('state', uiState()); }

// ---------- capture coordination (speaker audio, visualizer, mirror) ----------
let pendingCaptureKind = 'audio';
function captureNeeds() {
  const ps = phones();
  const speaker = ps.some((p) => p.subs.speaker);
  const spectrum = ps.some((p) => p.subs.spectrum);
  const mirror = ps.some((p) => p.subs.mirror);
  return { t: 'need', speaker, spectrum, mirror: mirror ? cfg.get().mirror : null };
}
function updateCapture() {
  const msg = captureNeeds();
  server.broadcast(msg, (c) => c.role === 'capture');
}

// ---------- pollers that only run while a phone is watching ----------
let npTimer = null, volTimer = null;
function updatePollers() {
  const any = phones().length > 0;
  if (any && !hardware.running()) hardware.start((d) => { live.hw = d; server.broadcast({ t: 'hw', data: d }, (c) => c.role !== 'capture'); });
  if (!any && hardware.running()) hardware.stop();
  if (any && !npTimer) {
    const tick = async () => {
      try {
        const np = await helper.nowPlaying();
        if (np.thumbChanged) live.npThumb = np.thumb || null;
        delete np.thumbChanged; delete np.thumbError; delete np.hasThumbRef;
        const changedThumb = 'thumb' in np;
        delete np.thumb;
        const out = changedThumb ? { ...np, thumb: live.npThumb } : np;
        live.np = np;
        server.broadcast({ t: 'np', data: out }, (c) => c.role !== 'capture');
      } catch {}
    };
    tick();
    npTimer = setInterval(tick, 1000);
    const vtick = async () => { try { setVol(await helper.getVolume()); } catch {} };
    vtick();
    volTimer = setInterval(vtick, 3000);
  }
  if (!any && npTimer) { clearInterval(npTimer); clearInterval(volTimer); npTimer = volTimer = null; }
}
function setVol(v) {
  if (JSON.stringify(v) === JSON.stringify(live.vol)) return;
  live.vol = v;
  server.broadcast({ t: 'vol', data: v }, (c) => c.role !== 'capture');
}

// ---------- find a button anywhere (pages + nested folders) ----------
function findButton(id) {
  const walk = (list) => {
    for (const b of list || []) {
      if (!b) continue;
      if (b.id === id) return b;
      if (b.action && b.action.type === 'folder') { const f = walk(b.action.buttons); if (f) return f; }
    }
    return null;
  };
  for (const p of cfg.get().pages) if (p.type === 'deck') { const b = walk(p.buttons); if (b) return b; }
  return null;
}

async function handleMessage(c, msg, binary) {
  if (binary) {
    if (c.role !== 'capture') return;
    const kind = binary[0];
    if (kind === 1) server.sendBinary(binary, (x) => x.subs.speaker, 256 * 1024);
    else if (kind === 2) server.sendBinary(binary, (x) => x.subs.mirror, 600 * 1024);
    else if (kind === 3) server.sendBinary(binary, (x) => x.subs.spectrum, 64 * 1024);
    return;
  }
  switch (msg.t) {
    case 'press': {
      const b = findButton(msg.id);
      const reply = (ok, error) => server.send(c, { t: 'result', id: msg.id, req: msg.req, ok, error });
      if (!b) return reply(false, 'Button not found');
      try { await actions.run(b.action); reply(true); } catch (e) { reply(false, e.message); }
      if (b.action && (b.action.type === 'media' || b.action.type === 'volume')) setTimeout(async () => { try { setVol(await helper.getVolume()); } catch {} }, 250);
      break;
    }
    case 'sub':
      c.subs = { speaker: !!msg.speaker, spectrum: !!msg.spectrum, mirror: !!msg.mirror };
      updateCapture();
      break;
    case 'volume':
      try { setVol(await helper.setVolume(Math.max(0, Math.min(100, Number(msg.value) || 0)))); } catch {}
      break;
    case 'mute':
      try { setVol(await helper.toggleMute()); } catch {}
      break;
    case 'media':
      try { await actions.run({ type: 'media', cmd: msg.cmd }); } catch {}
      break;
    case 'info':
      c.info = { ...c.info, ...msg.info };
      pushUiState();
      break;
  }
}

function onConnect(c) {
  if (c.role === 'capture') { server.send(c, captureNeeds()); return; }
  server.send(c, { t: 'config', data: cfg.publicView() });
  if (live.hw) server.send(c, { t: 'hw', data: live.hw });
  if (live.weather) server.send(c, { t: 'weather', data: live.weather });
  if (live.np) server.send(c, { t: 'np', data: { ...live.np, thumb: live.npThumb } });
  if (live.vol) server.send(c, { t: 'vol', data: live.vol });
  server.send(c, { t: 'obs', data: publicObs(obs.state()) });
  server.send(c, { t: 'server', data: { host: os.hostname(), version: app.getVersion() } });
  updatePollers();
  pushUiState();
}
function onDisconnect(c) {
  if (c.role === 'capture') return;
  updatePollers();
  updateCapture();
  pushUiState();
}

// ---------- phone screen follows the PC (shutdown / sleep / quit) ----------
// Tell the phones the PC is going away (the page drops its wake lock and goes
// black) and press the screen-off key on USB phones. `sync` = Windows is ending
// the session: there is no later tick, so adb runs blocking.
let phonesAsleep = false;
function sleepPhones(why, sync) {
  if (phonesAsleep || !server || cfg.get().adb.sleepWithPc === false) return;
  phonesAsleep = true;
  try { server.broadcast({ t: 'pc', state: 'off', why }, (c) => c.role === 'phone'); } catch {}
  try { adb.sleepAll(sync); } catch {}
  // Still running long after a shutdown request = the shutdown was cancelled.
  if (why === 'shutdown') setTimeout(() => { if (phonesAsleep) { phonesAsleep = false; try { server.broadcast({ t: 'pc', state: 'on' }, (c) => c.role === 'phone'); } catch {} } }, 90000).unref();
}
function wakePhones() {
  if (!phonesAsleep) return;
  phonesAsleep = false;
  try { server.broadcast({ t: 'pc', state: 'on' }, (c) => c.role === 'phone'); } catch {}
  if (cfg.get().adb.sleepWithPc === false) return;
  // Give USB a moment to come back after resume; a re-plugged phone is woken by openDeck.
  setTimeout(() => { try { adb.wakeAll(); } catch {} }, 2500);
}
function watchSessionEnd(w) {
  // query-session-end = Windows asks "may I shut down?" (earliest, adb still alive);
  // session-end = it is happening now. Either one is enough.
  w.on('query-session-end', () => sleepPhones('shutdown', true));
  w.on('session-end', () => sleepPhones('shutdown', true));
}

function publicObs(s) {
  return { connected: s.connected, scene: s.scene, streaming: s.streaming, recording: s.recording, recordPaused: s.recordPaused, virtualcam: s.virtualcam, replay: s.replay, mutes: s.mutes };
}

// ---------- media (uploaded images, app icons) ----------
function hashName(s) { return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16); }

async function iconFor(target, isAppId) {
  const name = hashName(target) + '.png';
  const out = path.join(iconDir, name);
  if (!fs.existsSync(out)) {
    const parsing = isAppId ? 'shell:AppsFolder\\' + target : target;
    try { await helper.saveIcon(parsing, out, 256); } catch (e) {
      // Fallback: Electron's own icon extractor (smaller, but always works for files).
      const img = await app.getFileIcon(target, { size: 'large' });
      fs.writeFileSync(out, img.toPNG());
    }
  }
  return '/u/icons/' + name;
}

const VIDEO_EXT = ['.mp4', '.webm', '.m4v', '.mov'];
// Copies a video into the media folder (streamed, so big files don't fill memory).
async function importVideo(file) {
  const ext = path.extname(file).toLowerCase();
  const st = fs.statSync(file);
  const id = crypto.createHash('sha1').update(file + ':' + st.size + ':' + st.mtimeMs).digest('hex').slice(0, 16);
  const name = id + ext;
  const dest = path.join(mediaDir, name);
  if (!fs.existsSync(dest)) await fs.promises.copyFile(file, dest);
  return { url: '/u/' + name, video: true, mb: Math.round(st.size / 1048576) };
}

function importImage(file) {
  const ext = path.extname(file).toLowerCase();
  if (!['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico'].includes(ext)) throw new Error('Choose an image file');
  const buf = fs.readFileSync(file);
  const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + ext;
  fs.writeFileSync(path.join(mediaDir, name), buf);
  return '/u/' + name;
}

// ---------- IPC for the configurator ----------
function registerIpc() {
  ipcMain.handle('state', () => uiState());
  ipcMain.handle('config:set', (_e, next) => { cfg.set(next, 'ui'); return true; });
  ipcMain.handle('apps:list', async () => {
    const list = await helper.listApps();
    return list.filter((a) => a.name && !/uninstall|readme|help|license|website/i.test(a.name)).sort((a, b) => a.name.localeCompare(b.name));
  });
  ipcMain.handle('apps:icon', (_e, id) => iconFor(id, true));
  ipcMain.handle('file:icon', (_e, p) => iconFor(p, false));
  ipcMain.handle('pick:file', async (_e, o = {}) => {
    const r = await dialog.showOpenDialog(win, { properties: [o.folder ? 'openDirectory' : 'openFile'], filters: o.filters, title: o.title });
    return r.canceled ? null : r.filePaths[0];
  });
  ipcMain.handle('pick:image', async () => {
    const r = await dialog.showOpenDialog(win, { properties: ['openFile'], filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico'] }] });
    return r.canceled ? null : importImage(r.filePaths[0]);
  });
  ipcMain.handle('image:import', (_e, file) => importImage(file));
  ipcMain.handle('pick:wallpaper', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a picture or video', properties: ['openFile'], filters: [
      { name: 'Pictures and videos', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'mp4', 'webm', 'm4v', 'mov'] },
      { name: 'Videos', extensions: ['mp4', 'webm', 'm4v', 'mov'] }, { name: 'Pictures', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }] });
    if (r.canceled) return null;
    const file = r.filePaths[0];
    return VIDEO_EXT.includes(path.extname(file).toLowerCase()) ? importVideo(file) : { url: importImage(file) };
  });
  ipcMain.handle('weather:search', (_e, q) => weather.geocode(q));
  ipcMain.handle('qr', (_e, text) => QRCode.toDataURL(text, { margin: 1, width: 360, color: { dark: '#0b1020', light: '#ffffff' } }));
  ipcMain.handle('adb:open', (_e, serial) => adb.openDeck(serial));
  ipcMain.handle('adb:reconnect', () => adb.reconnect());
  ipcMain.handle('mirror:sources', async () => {
    const s = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
    return s.filter((x) => x.name && x.name !== 'PhoneDeck capture').map((x) => ({ id: x.id, name: x.name, thumb: x.thumbnail.toDataURL(), screen: x.id.startsWith('screen') }));
  });
  ipcMain.handle('token:reset', () => { const c = cfg.get(); cfg.set({ ...c, token: crypto.randomBytes(12).toString('base64url') }, 'ui'); return cfg.get().token; });
  ipcMain.handle('action:test', async (_e, action) => { try { await actions.run(action); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('login:set', (_e, on) => setLoginItem(on));
  ipcMain.handle('open:external', (_e, url) => shell.openExternal(url));
  ipcMain.handle('capture:prepare', (_e, kind) => { pendingCaptureKind = kind; return true; });
}

// ---------- reacting to config changes ----------
cfg.onChange((c, prev) => {
  server && server.broadcast({ t: 'config', data: cfg.publicView() }, (x) => x.role !== 'capture');
  if (prev && prev.token !== c.token) {
    for (const x of server.clients) if (!x.local) { try { x.ws.close(); } catch {} }
  }
  if (!prev || JSON.stringify(prev.weather) !== JSON.stringify(c.weather)) startWeather();
  obs.configure(c.obs);
  adb.update({ autoReverse: c.adb.autoReverse, autoLaunch: c.adb.autoLaunch, stayAwake: c.adb.stayAwake });
  if (prev && prev.adb.stayAwake !== c.adb.stayAwake) adb.setStayAwake(c.adb.stayAwake);
  if (prev && JSON.stringify(prev.mirror) !== JSON.stringify(c.mirror)) updateCapture();
  pushUiState();
});

function startWeather() {
  weather.start(() => cfg.get().weather, (d) => {
    live.weather = d;
    server.broadcast({ t: 'weather', data: d }, (c) => c.role !== 'capture');
  });
}

// ---------- windows ----------
function appIcon() {
  const p = path.join(__dirname, 'assets', 'icon.png');
  return fs.existsSync(p) ? nativeImage.createFromPath(p) : nativeImage.createEmpty();
}

function createWindow(show = true) {
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 1100, minHeight: 700, show: false,
    backgroundColor: '#0b1020', title: 'PhoneDeck', icon: appIcon(), autoHideMenuBar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false },
  });
  win.setMenuBarVisibility(false);
  watchSessionEnd(win);
  win.loadURL('http://127.0.0.1:' + port + '/ui/index.html');
  win.once('ready-to-show', () => { if (show) win.show(); });
  win.on('close', (e) => {
    if (!quitting && cfg.get().app.closeToTray) { e.preventDefault(); win.hide(); }
  });
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow(true);
  else { win.show(); if (win.isMinimized()) win.restore(); win.focus(); }
}

function createCaptureWindow() {
  captureWin = new BrowserWindow({
    show: false, width: 320, height: 240, title: 'PhoneDeck capture', skipTaskbar: true,
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, backgroundThrottling: false, sandbox: false },
  });
  watchSessionEnd(captureWin);
  captureWin.loadURL('http://127.0.0.1:' + port + '/ui/capture.html');
  captureWin.on('closed', () => { captureWin = null; if (!quitting) setTimeout(createCaptureWindow, 2000); });
}

function createTray() {
  tray = new Tray(appIcon().resize({ width: 16, height: 16 }));
  tray.setToolTip('PhoneDeck');
  const menu = () => Menu.buildFromTemplate([
    { label: 'Open PhoneDeck', click: showWindow },
    { label: 'Open deck on USB phone', click: () => { for (const d of adb.list()) if (d.state === 'device') adb.openDeck(d.serial); } },
    { type: 'separator' },
    { label: 'Quit PhoneDeck', click: () => { quitting = true; app.quit(); } },
  ]);
  tray.setContextMenu(menu());
  tray.on('click', showWindow);
}

// Windows lets 0.0.0.0:P bind even when another app owns 127.0.0.1:P, so probe localhost first.
function localPortFree(p) {
  return new Promise((resolve) => {
    const s = require('net').createServer();
    s.once('error', () => resolve(false));
    s.listen(p, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function listenWithFallback(start) {
  for (let p = start; p < start + 20; p++) {
    if (!(await localPortFree(p))) continue;
    try { await server.listen(p); return p; } catch (e) { if (e.code !== 'EADDRINUSE') throw e; }
  }
  throw new Error('No free port');
}

app.on('second-instance', showWindow);

app.whenReady().then(async () => {
  const data = app.getPath('userData');
  mediaDir = path.join(data, 'media');
  iconDir = path.join(mediaDir, 'icons');
  fs.mkdirSync(iconDir, { recursive: true });
  cfg.load(data);
  // Keep Windows' startup entry in step with the setting (e.g. after reinstalling elsewhere).
  if (cfg.get().app.startWithWindows && !loginItemOn()) setLoginItem(true);

  server = createServer({
    routes: [
      { prefix: '/p/', dir: path.join(__dirname, 'phone') },
      { prefix: '/ui/', dir: path.join(__dirname, 'ui'), localOnly: true },
      { prefix: '/lucide/', dir: path.join(__dirname, 'node_modules', 'lucide-static', 'icons'), cache: true },
      { prefix: '/lucide-tags.json', handler: (req, res) => { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=86400' }); fs.createReadStream(path.join(__dirname, 'node_modules', 'lucide-static', 'tags.json')).pipe(res); } },
      { prefix: '/u/', dir: mediaDir, cache: true },
    ],
    getToken: () => cfg.get().token,
    onMessage: (c, msg, bin) => handleMessage(c, msg, bin),
    onConnect, onDisconnect,
  });
  port = await listenWithFallback(cfg.get().port);

  helper.start();
  actions.init({ shell, obs });
  obs.configure(cfg.get().obs, (s) => {
    live.obs = s;
    server.broadcast({ t: 'obs', data: publicObs(s) }, (c) => c.role !== 'capture');
    sendUi('obs', s);
  });
  startWeather();
  adb.onChange((list) => { live.devices = list; pushUiState(); });
  adb.start({ port, ...cfg.get().adb, hasUsbPhone: () => realPhones().some((p) => p.local) });

  // Screen/audio capture requests from the hidden capture window.
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const screens = sources.filter((s) => s.id.startsWith('screen'));
      if (pendingCaptureKind === 'audio') {
        callback({ video: screens[0], audio: 'loopback' });
      } else {
        const want = cfg.get().mirror.sourceId;
        callback({ video: sources.find((s) => s.id === want) || screens[0] });
      }
    } catch { callback({}); }
  });

  registerIpc();
  createTray();
  const hidden = process.argv.includes('--hidden') || cfg.get().app.startMinimized;
  createWindow(!hidden);
  createCaptureWindow();

  powerMonitor.on('suspend', () => sleepPhones('sleep', false));
  powerMonitor.on('shutdown', () => sleepPhones('shutdown', true));
  powerMonitor.on('resume', () => wakePhones());
});

app.on('window-all-closed', (e) => { /* stay in tray */ });
app.on('before-quit', () => {
  quitting = true;
  sleepPhones('quit', true);
  helper.stop();
  adb.stop(false);
  try { cfg.saveNow(); } catch {}
});
