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
const scenes = require('./src/scenes');
const camera = require('./src/camera');
const secret = require('./src/secret');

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
const live = { hw: null, weather: null, np: null, npThumb: null, obs: null, vol: null, devices: [], scenes: {}, toggles: {}, fg: null, cam: null };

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
    unlock: { hasPin: secret.has(), last: lastBringUp }, loginItem: loginItemOn(), mediaDir, home: os.homedir(), camera: camUiState(), mic: micUiState(),
    projectsDir: ['Projects', 'source/repos', 'Documents/GitHub', 'code', 'dev'].map((d) => path.join(os.homedir(), d)).find((d) => fs.existsSync(d)) || os.homedir(),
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
  return { t: 'need', speaker, spectrum, mirror: mirror ? cfg.get().mirror : null, cam: camNeed(), mic: micNeed() };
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
    const vtick = () => refreshVol();
    vtick();
    volTimer = setInterval(vtick, 3000);
  }
  if (!any && npTimer) { clearInterval(npTimer); clearInterval(volTimer); npTimer = volTimer = null; }
  updateFgPoll();
}
// Speaker volume/mute plus the microphone's mute light.
async function refreshVol() {
  try {
    const v = await helper.getVolume();
    let mic = null;
    try { mic = (await helper.micState()).muted; } catch {}
    setVol({ ...v, mic });
  } catch {}
}
// Smart pages: tell phones which program is in front, only while some page asks for it.
let fgTimer = null;
function wantsFg() { return cfg.get().pages.some((p) => Array.isArray(p.autoApps) && p.autoApps.length); }
function updateFgPoll() {
  const on = phones().length > 0 && wantsFg();
  if (on && !fgTimer) {
    fgTimer = setInterval(async () => {
      try {
        const f = await helper.foreground();
        const exe = f && f.exe ? path.basename(f.exe).toLowerCase() : '';
        if (exe && exe !== live.fg) { live.fg = exe; server.broadcast({ t: 'fg', exe }, (c) => c.role === 'phone' || c.role === 'preview'); }
      } catch {}
    }, 800);
  }
  if (!on && fgTimer) { clearInterval(fgTimer); fgTimer = null; live.fg = null; }
}
function setVol(v) {
  if (JSON.stringify(v) === JSON.stringify(live.vol)) return;
  live.vol = v;
  server.broadcast({ t: 'vol', data: v }, (c) => c.role !== 'capture');
}

// ---------- phone as webcam ("PhoneDeck Camera") ----------
// The phone streams H.264 (binary type 4) -> capture window decodes it -> NV12 (type 5)
// -> src/camera.js -> the driver, which only connects while some app has the camera open.
let camPreviewOn = false;   // configurator's Camera tab is showing the preview
let camAuto = false;        // we started the phone camera because an app opened ours
let camStopTimer = null;
let camLastUse = 0;
let camHeld = false;        // the user stopped the phone camera themselves
const camStreamer = () => realPhones().find((p) => p.cam && p.cam.on) || null;
// Phones (tabs) that can film, best first: on screen, then USB. A phone can have several PhoneDeck tabs open.
const camCapable = () => realPhones().filter((p) => p.info && p.info.camera).sort((a, b) => (b.info.visible !== false) - (a.info.visible !== false) || b.local - a.local);
function camNeed() {
  const feed = camera.inUse() > 0;
  if (!camStreamer() || (!feed && !camPreviewOn)) return null;
  const c = cfg.get().camera;
  return { feed, preview: camPreviewOn, fit: c.fit === 'cover' ? 'cover' : 'contain', mirror: !!c.mirror };
}
function camOpts() { const c = cfg.get().camera; return { facing: c.facing, quality: c.quality, fps: c.fps }; }
function camUiState() {
  const s = camStreamer();
  return {
    driver: live.cam, settings: cfg.get().camera, previewing: camPreviewOn,
    phone: s ? { id: s.id, via: s.local ? 'usb' : 'wifi', name: s.info && (s.info.model || ''), ...s.cam } : null,
    capable: camCapable().map((p) => ({ id: p.id, via: p.local ? 'usb' : 'wifi' })),
    wifiOnly: realPhones().filter((p) => !(p.info && p.info.camera)).length,
  };
}
function camStatusText() {
  const s = camStreamer();
  if (s) return s.cam.error ? 'Phone camera: ' + s.cam.error : 'Starting your phone camera\u2026';
  const capable = camCapable();
  if (capable.length && !capable.some((p) => p.info.visible !== false)) return 'Unlock your phone and open PhoneDeck on it';
  if (capable.length) return cfg.get().camera.autoStart ? 'Starting your phone camera\u2026' : 'Tap \u201cCamera\u201d on your phone to start';
  if (realPhones().length) return 'Your phone is connected over Wi-Fi. Plug it in with a USB cable to use its camera';
  return 'Connect your phone with a USB cable and open PhoneDeck on it';
}
function camSend(p, msg) { if (p) server.send(p, msg); }
function camStart(p) {
  p = p || camStreamer() || camCapable()[0];
  if (!p) return false;
  camSend(p, { t: 'cam', on: true, opts: camOpts() });
  return true;
}
function camStop() { const s = camStreamer(); if (s) camSend(s, { t: 'cam', on: false }); camAuto = false; }
// Something changed (an app opened/closed the camera, a phone came or went, the phone camera started/stopped).
function camUpdate() {
  const use = camera.inUse();
  const c = cfg.get().camera;
  if (use > 0) {
    clearTimeout(camStopTimer); camStopTimer = null;
    const ready = camCapable().filter((p) => p.info.visible !== false);
    if (!camStreamer() && c.autoStart && !camHeld && ready.length && Date.now() - (camUpdate.tried || 0) > 4000) {
      camUpdate.tried = Date.now();
      if (camStart(ready[0])) camAuto = true;
    }
  } else if (camAuto && camLastUse > 0 && !camStopTimer) {
    // The app closed the camera: stop the phone camera too (unless it comes back quickly).
    camStopTimer = setTimeout(() => { camStopTimer = null; if (camera.inUse() === 0 && camAuto) camStop(); }, 5000);
  }
  if (use === 0) camHeld = false;
  camLastUse = use;
  camera.setStatus(camStatusText());
  const s = camStreamer();
  if (s) camSend(s, { t: 'cam:use', apps: use, want: !!camNeed() }); // want = encode and send frames
  updateCapture();
  sendUi('camera', camUiState());
}
async function camCommand(cmd, value) {
  const s = camStreamer();
  if (cmd === 'start') { if (!camStart()) throw new Error('Connect your phone with a USB cable first'); camAuto = false; camHeld = false; return; }
  if (cmd === 'stop') { camStop(); return; }
  if (cmd === 'toggle') { if (s) camStop(); else return camCommand('start'); return; }
  if (!s) throw new Error('The phone camera is off');
  camSend(s, { t: 'cam:cmd', cmd, value });
}

// ---------- phone as microphone ----------
// Phone mic -> PCM s16 mono 48k (binary type 7) -> capture window -> virtual audio cable,
// whose other end ("CABLE Output") is the microphone people pick in their apps.
let micOut = { devices: [], device: '', error: '' }; // reported by the capture window
let micError = '';
let micHeld = false;   // the user switched it off themselves: autoStart leaves it off
const micStreamer = () => realPhones().find((p) => p.mic && p.mic.on) || null;
const micCapable = () => realPhones().filter((p) => p.info && p.info.mic).sort((a, b) => (b.info.visible !== false) - (a.info.visible !== false) || b.local - a.local);
function micNeed() {
  if (!micStreamer()) return null;
  const c = cfg.get().mic;
  return { gain: c.gain, output: c.output };
}
function micUiState() {
  const s = micStreamer();
  return { phone: s ? { via: s.local ? 'usb' : 'wifi', muted: s.mic.muted } : null, error: micError, out: micOut,
    capable: micCapable().length, wifiOnly: realPhones().filter((p) => !(p.info && p.info.mic)).length };
}
function micUpdate() { updateCapture(); sendUi('mic', micUiState()); }
function micStart(p) {
  p = p || micCapable()[0];
  if (!p) return false;
  micError = '';
  server.send(p, { t: 'mic', on: true, clean: cfg.get().mic.clean });
  return true;
}
function micAuto() {
  const p = micCapable().find((x) => x.info.visible !== false);
  if (cfg.get().mic.autoStart && !micHeld && !micStreamer() && p) micStart(p);
}
function micCommand(cmd) {
  const s = micStreamer();
  if (cmd === 'toggle') cmd = s ? 'stop' : 'start';
  if (cmd === 'start') { micHeld = false; if (!s && !micStart()) throw new Error('Connect your phone with a USB cable first'); return; }
  if (cmd === 'stop') { micHeld = true; if (s) server.send(s, { t: 'mic', on: false }); return; }
  if (!s) throw new Error('The phone microphone is off');
  if (cmd === 'mute') server.send(s, { t: 'mic:mute' });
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
    const kind = binary[0];
    if (c.role === 'phone') {
      // Camera packets go to the capture window only while someone needs them.
      if (kind === 4 && c.cam && c.cam.on && camNeed()) server.sendBinary(binary, (x) => x.role === 'capture', 6 * 1024 * 1024);
      else if (kind === 7 && c.mic && c.mic.on) server.sendBinary(binary, (x) => x.role === 'capture', 6 * 1024 * 1024);
      return;
    }
    if (c.role !== 'capture') return;
    if (kind === 1) server.sendBinary(binary, (x) => x.subs.speaker, 256 * 1024);
    else if (kind === 2) server.sendBinary(binary, (x) => x.subs.mirror, 600 * 1024);
    else if (kind === 3) server.sendBinary(binary, (x) => x.subs.spectrum, 64 * 1024);
    else if (kind === 5) camera.sendFrame(binary.subarray(4));
    else if (kind === 6) sendUi('cam:frame', 'data:image/jpeg;base64,' + binary.subarray(4).toString('base64'));
    return;
  }
  switch (msg.t) {
    case 'press': {
      const b = findButton(msg.id);
      const reply = (ok, error, extra) => server.send(c, { t: 'result', id: msg.id, req: msg.req, ok, error, ...extra });
      if (!b) return reply(false, 'Button not found');
      // Key logic: tap / double press / press and hold. A toggle button runs its second
      // action while it is "on" and flips after every tap.
      const which = msg.which === 'hold' || msg.which === 'double' ? msg.which : 'tap';
      const on = !!live.toggles[b.id];
      const action = which === 'hold' ? b.hold : which === 'double' ? b.double : (b.toggle && on && b.toggle.action ? b.toggle.action : b.action);
      try {
        const r = await actions.run(action);
        if (which === 'tap' && b.toggle) setToggle(b.id, !on);
        reply(true, null, r && r.closed ? { note: 'Closed ' + r.closed + ' window' + (r.closed > 1 ? 's' : '') } : null);
      } catch (e) { reply(false, e.message); }
      if (action && (action.type === 'media' || action.type === 'volume')) setTimeout(refreshVol, 250);
      break;
    }
    case 'toggle':
      if (findButton(msg.id)) setToggle(msg.id, !!msg.on);
      break;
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
    case 'fs:armed':
      c.fsArmed = true;
      break;
    case 'info':
      if (msg.info && msg.info.visible === true && c.info.visible === false) camUpdate.tried = 0; // came on screen: start now if an app waits
      c.info = { ...c.info, ...msg.info };
      pushUiState();
      camUpdate();
      if (msg.info && msg.info.visible) micAuto();
      break;
    case 'mic:state':
      if (c.role !== 'phone') return;
      c.mic = { on: !!msg.on, muted: !!msg.muted };
      micError = msg.error || '';
      if (msg.user) micHeld = !msg.on;
      // Only one phone (or tab) at a time.
      if (c.mic.on) for (const p of realPhones()) if (p !== c && p.mic && p.mic.on) server.send(p, { t: 'mic', on: false });
      micUpdate();
      break;
    case 'mic:out':
      if (c.role !== 'capture') return;
      micOut = { devices: msg.devices || [], device: msg.device || '', error: msg.error || '' };
      sendUi('mic', micUiState());
      break;
    case 'mic:level':
      if (c.role === 'capture') sendUi('mic:level', msg.v);
      break;
    case 'cam:state':
      if (c.role !== 'phone') return;
      c.cam = { on: !!msg.on, facing: msg.facing, w: msg.w, h: msg.h, codec: msg.codec, error: msg.error || '', caps: msg.caps || {}, torch: !!msg.torch, zoom: msg.zoom, adj: msg.adj || null, grid: !!msg.grid };
      // Stopped by hand on the phone: don't start it again until the app lets go of the camera.
      if (!c.cam.on) { camAuto = false; if (msg.user) camHeld = true; }
      // A background tab declined: let the next try (a visible tab) go ahead right away.
      if (msg.hidden) { c.info = { ...c.info, visible: false }; camUpdate.tried = 0; }
      camUpdate();
      pushUiState();
      break;
    case 'cam:facing': // switched camera on the phone or the PC: remember it as the choice
      if (c.role === 'phone' && (msg.facing === 'user' || msg.facing === 'environment') && cfg.get().camera.facing !== msg.facing) {
        const cur = cfg.get();
        cfg.set({ ...cur, camera: { ...cur.camera, facing: msg.facing } }, 'phone');
      }
      break;
    case 'cam:key':
      if (c.role === 'capture') camSend(camStreamer(), { t: 'cam:key' });
      break;
  }
}

function setToggle(id, on) {
  if (on) live.toggles[id] = true; else delete live.toggles[id];
  server.broadcast({ t: 'toggles', data: live.toggles }, (x) => x.role !== 'capture');
}

// ---------- sounds (soundboard) ----------
function playSound(a) {
  if (a.on === 'phone') return; // the phone plays it itself
  server.broadcast({ t: 'play', url: a.file, volume: a.volume == null ? 1 : Number(a.volume), id: a.file }, (x) => x.role === 'capture');
}
function stopSounds() { server.broadcast({ t: 'stopsounds' }, (x) => x.role === 'capture' || x.role === 'phone'); }

function onConnect(c) {
  if (c.role === 'capture') { server.send(c, captureNeeds()); return; }
  server.send(c, { t: 'config', data: cfg.publicView() });
  if (live.hw) server.send(c, { t: 'hw', data: live.hw });
  if (live.weather) server.send(c, { t: 'weather', data: live.weather });
  if (live.np) server.send(c, { t: 'np', data: { ...live.np, thumb: live.npThumb } });
  if (live.vol) server.send(c, { t: 'vol', data: live.vol });
  server.send(c, { t: 'obs', data: publicObs(obs.state()) });
  server.send(c, { t: 'scenes', data: live.scenes });
  server.send(c, { t: 'toggles', data: live.toggles });
  if (live.fg) server.send(c, { t: 'fg', exe: live.fg });
  if (c.role === 'phone') setTimeout(camUpdate, 300); // an app may be waiting for a camera
  if (c.role === 'phone') setTimeout(micAuto, 1200);
  server.send(c, { t: 'server', data: { host: os.hostname(), version: app.getVersion() } });
  updatePollers();
  pushUiState();
}
function onDisconnect(c) {
  if (c.role === 'capture') return;
  if (c.role === 'phone') camUpdate();
  updatePollers();
  updateCapture();
  pushUiState();
}

// ---------- bring the phone up: unlock → deck in front → full screen ----------
// Runs when a USB phone shows up (PC start, plugged in) and when the PC wakes.
const waitFor = async (fn, ms, step = 300) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, step)); } };
const usbPhones = () => realPhones().filter((p) => p.local);
const visibleUsbPhone = () => usbPhones().find((p) => p.info && p.info.visible !== false);
const bringingUp = new Set();
let lastBringUp = { at: 0, steps: [] };
async function bringUpPhone(serial, why) {
  if (bringingUp.has(serial)) return lastBringUp;
  bringingUp.add(serial);
  const a = cfg.get().adb;
  const steps = [];
  const note = (s) => { steps.push(s); console.log('[bringUp ' + why + '] ' + s); };
  try {
    if (a.autoUnlock) {
      const r = await adb.unlock(serial, secret.get());
      note(r.ok ? (r.wasLocked ? 'unlocked' : 'was not locked') : 'unlock failed: ' + r.error);
      if (!r.ok) { lastBringUp = { at: Date.now(), why, ok: false, error: r.error, steps }; pushUiState(); return lastBringUp; }
    }
    // An open deck tab behind the lock screen reports itself as hidden; give it a moment to come on screen.
    let p = await waitFor(visibleUsbPhone, usbPhones().length ? 2500 : 0);
    if (!p && (a.autoLaunch || why === 'manual')) {
      await adb.openDeck(serial); // also wakes the screen; behind a lock screen it shows after unlocking
      note('opened the deck');
      p = await waitFor(visibleUsbPhone, 15000);
    }
    if (!p) note('deck not on screen');
    else if (a.autoFullscreen !== false && !p.info.fs && !p.info.standalone) {
      // The page covers itself with a tap catcher and answers fs:armed; then a real
      // touch from adb gives Chrome the user gesture it needs for full screen.
      p.fsArmed = false;
      server.send(p, { t: 'fs:arm' });
      if (await waitFor(() => p.fsArmed, 3000, 100)) {
        await adb.tapCenter(serial);
        const ok = await waitFor(() => p.info.fs, 2500, 150);
        note(ok ? 'full screen' : 'full screen did not take');
      } else note('page did not arm full screen');
    } else if (p) note(p.info.fs || p.info.standalone ? 'already full screen' : 'full screen off');
    lastBringUp = { at: Date.now(), why, ok: true, steps };
  } catch (e) {
    note('error: ' + e.message);
    lastBringUp = { at: Date.now(), why, ok: false, error: e.message, steps };
  } finally {
    bringingUp.delete(serial);
    pushUiState();
  }
  return lastBringUp;
}
function bringUpAll(why) { for (const d of adb.list()) if (d.state === 'device') bringUpPhone(d.serial, why); }

// ---------- phone screen follows the PC (shutdown / sleep / quit) ----------
// Tell the phones the PC is going away (the page drops its wake lock and goes
// black) and press the screen-off key on USB phones. `sync` = Windows is ending
// the session: there is no later tick, so adb runs blocking.
let phonesAsleep = false;
function sleepPhones(why, sync) {
  if (phonesAsleep || !server || cfg.get().adb.sleepWithPc === false) return;
  phonesAsleep = true;
  try { server.broadcast({ t: 'pc', state: 'off', why }, (c) => c.role === 'phone'); } catch {}
  // Shutdown: the deck closes on USB phones (Chrome closed, home screen, screen off).
  try { adb.sleepAll(sync, why === 'shutdown'); } catch {}
  // Still running long after a shutdown request = the shutdown was cancelled: bring the deck back.
  if (why === 'shutdown') setTimeout(() => { if (phonesAsleep) { phonesAsleep = false; try { server.broadcast({ t: 'pc', state: 'on' }, (c) => c.role === 'phone'); } catch {} if (cfg.get().adb.autoLaunch) bringUpAll('shutdown cancelled'); } }, 90000).unref();
}
function wakePhones() {
  if (!phonesAsleep) return;
  phonesAsleep = false;
  try { server.broadcast({ t: 'pc', state: 'on' }, (c) => c.role === 'phone'); } catch {}
  if (cfg.get().adb.sleepWithPc === false) return;
  // Give USB a moment to come back after resume; a re-plugged phone is woken by openDeck.
  setTimeout(() => { try { cfg.get().adb.autoUnlock ? bringUpAll('resume') : adb.wakeAll(); } catch {} }, 2500);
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

// ---------- backup / restore ----------
// The setup file carries every picture, icon and sound it uses (as base64) so it
// works on another PC. Videos over 25 MB are left out. The Wi-Fi key is never saved.
function exportSetup(file) {
  const c = JSON.parse(JSON.stringify(cfg.get()));
  delete c.token; delete c.port;
  if (c.obs) c.obs.password = '';
  const used = new Set((JSON.stringify(c).match(/\/u\/[A-Za-z0-9._\/-]+/g) || []).map((u) => u.slice(3)));
  const media = {};
  let skipped = 0;
  for (const rel of used) {
    const f = path.join(mediaDir, rel);
    if (!f.startsWith(mediaDir) || !fs.existsSync(f)) continue;
    if (fs.statSync(f).size > 25 * 1048576) { skipped++; continue; }
    media[rel] = fs.readFileSync(f).toString('base64');
  }
  fs.writeFileSync(file, JSON.stringify({ phonedeck: 1, app: app.getVersion(), saved: new Date().toISOString(), config: c, media }));
  return { file, files: Object.keys(media).length, skipped };
}
function importSetup(file) {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('That file is not a PhoneDeck setup'); }
  const c = data && data.config;
  if (!c || !Array.isArray(c.pages)) throw new Error('That file is not a PhoneDeck setup');
  let files = 0;
  for (const [rel, b64] of Object.entries(data.media || {})) {
    const f = path.join(mediaDir, rel);
    if (!f.startsWith(mediaDir) || /\.\./.test(rel)) continue;
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (!fs.existsSync(f)) fs.writeFileSync(f, Buffer.from(b64, 'base64'));
    files++;
  }
  const cur = cfg.get();
  const next = { ...cfg.defaults(), ...c, token: cur.token, port: cur.port, obs: { ...cur.obs, ...(c.obs || {}), password: (c.obs && c.obs.password) || cur.obs.password } };
  cfg.set(next, 'import');
  return { pages: c.pages.length, scenes: (c.scenes || []).length, files };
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
  ipcMain.handle('adb:open', (_e, serial) => bringUpPhone(serial, 'manual'));
  ipcMain.handle('unlock:status', () => ({ hasPin: secret.has(), last: lastBringUp }));
  ipcMain.handle('unlock:setPin', (_e, pin) => {
    pin = (pin || '').trim();
    if (pin && !/^[0-9A-Za-z]{4,32}$/.test(pin)) throw new Error('Use 4–32 letters or numbers');
    secret.set(pin); pushUiState(); return secret.has();
  });
  ipcMain.handle('unlock:test', async () => { const d = adb.list().find((x) => x.state === 'device'); if (!d) return { ok: false, error: 'No phone plugged in' }; return bringUpPhone(d.serial, 'manual'); });
  ipcMain.handle('adb:reconnect', () => adb.reconnect());
  ipcMain.handle('mirror:sources', async () => {
    const s = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 } });
    return s.filter((x) => x.name && x.name !== 'PhoneDeck capture').map((x) => ({ id: x.id, name: x.name, thumb: x.thumbnail.toDataURL(), screen: x.id.startsWith('screen') }));
  });
  ipcMain.handle('token:reset', () => { const c = cfg.get(); cfg.set({ ...c, token: crypto.randomBytes(12).toString('base64url') }, 'ui'); return cfg.get().token; });
  ipcMain.handle('action:test', async (_e, action) => { try { const r = await actions.run(action); return { ok: true, closed: r && r.closed }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('scene:run', async (_e, id) => { try { const r = await scenes.run(id); return { ok: true, ...r }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('scenes:state', () => live.scenes);
  ipcMain.handle('browsers', () => actions.installedBrowsers());
  ipcMain.handle('monitors', () => helper.monitors());
  ipcMain.handle('audio:devices', (_e, flow) => helper.audioDevices(flow || 0));
  ipcMain.handle('windows:apps', async () => {
    // Programs with a window open right now (for "switch page when this app is in front").
    const list = await helper.windows();
    const seen = new Map();
    for (const w of list) {
      const exe = path.basename(w.exe || '').toLowerCase();
      if (!exe || /phonedeck|electron|explorer\.exe|textinputhost|applicationframehost/.test(exe)) continue;
      if (!seen.has(exe)) seen.set(exe, { exe, title: w.title, path: w.exe });
    }
    return [...seen.values()];
  });
  ipcMain.handle('pick:sound', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Choose a sound', properties: ['openFile'], filters: [{ name: 'Sounds', extensions: ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'opus', 'webm'] }] });
    if (r.canceled) return null;
    const file = r.filePaths[0];
    const ext = path.extname(file).toLowerCase();
    const buf = fs.readFileSync(file);
    const name = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16) + ext;
    fs.writeFileSync(path.join(mediaDir, name), buf);
    return { url: '/u/' + name, name: path.basename(file).replace(/\.[^.]+$/, '') };
  });
  ipcMain.handle('setup:export', async () => {
    const r = await dialog.showSaveDialog(win, { title: 'Save a backup of your PhoneDeck setup', defaultPath: 'PhoneDeck setup ' + new Date().toISOString().slice(0, 10) + '.phonedeck.json', filters: [{ name: 'PhoneDeck setup', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    return exportSetup(r.filePath);
  });
  ipcMain.handle('setup:import', async () => {
    const r = await dialog.showOpenDialog(win, { title: 'Restore a PhoneDeck setup', properties: ['openFile'], filters: [{ name: 'PhoneDeck setup', extensions: ['json'] }] });
    if (r.canceled) return null;
    return importSetup(r.filePaths[0]);
  });
  ipcMain.handle('login:set', (_e, on) => setLoginItem(on));
  ipcMain.handle('open:external', (_e, url) => shell.openExternal(url));
  ipcMain.handle('capture:prepare', (_e, kind) => { pendingCaptureKind = kind; return true; });
  ipcMain.handle('cam:state', () => camUiState());
  ipcMain.handle('cam:install', () => camera.install());
  ipcMain.handle('cam:uninstall', () => camera.uninstall());
  ipcMain.handle('cam:cmd', async (_e, cmd, value) => { try { await camCommand(cmd, value); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('mic:cmd', (_e, cmd) => { try { micCommand(cmd); return { ok: true }; } catch (e) { return { ok: false, error: e.message }; } });
  ipcMain.handle('cam:preview', (_e, on) => { camPreviewOn = !!on; camUpdate(); if (on) camera.refresh(); return true; });
}

// ---------- reacting to config changes ----------
cfg.onChange((c, prev, source) => {
  server && server.broadcast({ t: 'config', data: cfg.publicView() }, (x) => x.role !== 'capture');
  if (prev && prev.token !== c.token) {
    for (const x of server.clients) if (!x.local) { try { x.ws.close(); } catch {} }
  }
  if (!prev || JSON.stringify(prev.weather) !== JSON.stringify(c.weather)) startWeather();
  obs.configure(c.obs);
  adb.update({ autoReverse: c.adb.autoReverse, autoLaunch: c.adb.autoLaunch, stayAwake: c.adb.stayAwake });
  if (prev && prev.adb.stayAwake !== c.adb.stayAwake) adb.setStayAwake(c.adb.stayAwake);
  if (prev && JSON.stringify(prev.mirror) !== JSON.stringify(c.mirror)) updateCapture();
  if (prev && JSON.stringify(prev.camera) !== JSON.stringify(c.camera)) {
    if (prev.camera.enabled !== c.camera.enabled) camera.setEnabled(c.camera.enabled);
    const s = camStreamer();
    if (s && source !== 'phone' && (prev.camera.facing !== c.camera.facing || prev.camera.quality !== c.camera.quality || prev.camera.fps !== c.camera.fps)) camSend(s, { t: 'cam', on: true, opts: camOpts() });
    camUpdate();
  }
  if (prev && JSON.stringify(prev.mic) !== JSON.stringify(c.mic)) {
    if (prev.mic && prev.mic.clean !== c.mic.clean && micStreamer()) micStart(micStreamer()); // reopen with the new setting
    if (c.mic.autoStart && !(prev.mic && prev.mic.autoStart)) { micHeld = false; micAuto(); }
    micUpdate();
  }
  updateFgPoll();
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
    // PHONEDECK_NO_THROTTLE=1 (tests only): keep drawing while covered, so automated screenshots work.
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: false, backgroundThrottling: !process.env.PHONEDECK_NO_THROTTLE },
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
    { label: 'Open deck on USB phone', click: () => bringUpAll('manual') },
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
  actions.init({ shell, obs, hooks: { runScene: (id, ctx) => scenes.run(id, ctx), playSound, stopSounds, camera: (a) => camCommand(a.cmd || 'toggle'), mic: (a) => micCommand(a.cmd || 'toggle') } });
  camera.start({ enabled: cfg.get().camera.enabled, onChange: (st) => { const before = live.cam; live.cam = st; if (!before || before.inUse !== st.inUse || before.host !== st.host || before.installed !== st.installed) { camUpdate(); pushUiState(); } else sendUi('camera', camUiState()); } });
  scenes.init({
    getScenes: () => cfg.get().scenes || [],
    onState: (st) => { live.scenes = st; server.broadcast({ t: 'scenes', data: st }, (x) => x.role !== 'capture'); sendUi('scenes', st); },
  });
  setInterval(() => scenes.refresh(), 4000);
  obs.configure(cfg.get().obs, (s) => {
    live.obs = s;
    server.broadcast({ t: 'obs', data: publicObs(s) }, (c) => c.role !== 'capture');
    sendUi('obs', s);
  });
  startWeather();
  adb.onChange((list) => { live.devices = list; pushUiState(); });
  secret.init(data);
  adb.start({ port, ...cfg.get().adb, hasUsbPhone: () => realPhones().some((p) => p.local), onReady: (serial, why) => bringUpPhone(serial, why) });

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
  camera.stop(true);
  adb.stop(false);
  try { cfg.saveNow(); } catch {}
});
