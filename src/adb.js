// USB connection: watches Android phones over ADB (USB debugging), tunnels the
// deck port with `adb reverse`, keeps the screen awake and opens the deck.
const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

let ADB = null;
let timer = null;
let devices = new Map(); // serial -> info
let opts = null;
let listeners = new Set();
let lastReverse = 0;

function findAdb() {
  const candidates = [
    path.join(__dirname, '..', 'vendor', 'platform-tools', 'adb.exe').replace('app.asar', 'app.asar.unpacked'),
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk', 'platform-tools', 'adb.exe'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'adb';
}

function adb(args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(ADB, args, { timeout, windowsHide: true }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: (stdout || '').toString(), err: (stderr || (err && err.message) || '').toString() });
    });
  });
}

const shell = (serial, cmd) => adb(['-s', serial, 'shell', cmd]);

async function describe(serial) {
  const props = ['ro.product.manufacturer', 'ro.product.model', 'ro.product.marketname', 'ro.oppo.market.name',
    'ro.vendor.oplus.market.name', 'ro.config.marketing_name', 'ro.build.version.release'];
  const r = await shell(serial, props.map((p) => 'getprop ' + p).join(';echo "|";'));
  const v = r.out.split('|').map((s) => s.trim());
  const [manu, model, market1, market2, market3, market4, android] = v;
  const market = market1 || market2 || market3 || market4;
  let name = market || [manu && manu[0].toUpperCase() + manu.slice(1), model].filter(Boolean).join(' ');
  if (/RMX1901/i.test(model)) name = 'realme X';
  return { name: name || serial, model, manufacturer: manu, android };
}

async function reverse(serial) {
  return adb(['-s', serial, 'reverse', 'tcp:' + opts.port, 'tcp:' + opts.port]);
}

// Some phones (realme/ColorOS, Xiaomi) block this from adb; then the user has to
// flip Developer options → "Stay awake" once. The deck page also holds a wake lock.
async function applyStayAwake(info) {
  await shell(info.serial, 'svc power stayon usb');
  const r = await shell(info.serial, 'settings get global stay_on_while_plugged_in');
  info.stayAwakeBlocked = r.ok && r.out.trim() === '0';
}

async function setStayAwake(on) {
  for (const d of devices.values()) {
    if (d.state !== 'device') continue;
    if (on) await applyStayAwake(d);
    else { await shell(d.serial, 'svc power stayon false'); d.stayAwakeBlocked = false; }
  }
  emit();
}

async function openDeck(serial) {
  const url = 'http://localhost:' + opts.port + '/';
  // Prefer Chrome (supports fullscreen + "Install app"); fall back to default browser.
  // The application_id extra makes Chrome reuse the tab it opened for us last time
  // instead of piling up a new PhoneDeck tab on every launch.
  const reuse = ' --es com.android.browser.application_id com.vinit.phonedeck';
  let r = await shell(serial, 'am start -a android.intent.action.VIEW -d ' + url + reuse + ' com.android.chrome');
  if (!r.ok || /Error/i.test(r.out)) r = await shell(serial, 'am start -a android.intent.action.VIEW -d ' + url);
  // Wake the screen if it was off.
  await shell(serial, 'input keyevent KEYCODE_WAKEUP');
  return r.ok;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Screen size in its natural (portrait) orientation, e.g. { w: 1080, h: 2340 }.
async function screenSize(serial) {
  const r = await shell(serial, 'wm size');
  const all = [...r.out.matchAll(/(\d+)x(\d+)/g)];
  const m = all[all.length - 1]; // "Override size" wins over "Physical size"
  return m ? { w: +m[1], h: +m[2] } : { w: 1080, h: 1920 };
}

async function screenOn(serial) {
  const r = await shell(serial, 'dumpsys power | grep -E "mWakefulness=|Display Power: state="');
  return /mWakefulness=Awake|state=ON/i.test(r.out);
}

// Is the lock screen (keyguard) showing? Different Android versions word it differently.
async function locked(serial) {
  const r = await shell(serial, 'dumpsys window | grep -E "mDreamingLockscreen=|mShowingLockscreen=|isStatusBarKeyguard=|mKeyguardShowing="; dumpsys activity activities | grep -E "mKeyguardShowing=|KeyguardShowing="');
  if (/(mDreamingLockscreen|mShowingLockscreen|isStatusBarKeyguard|mKeyguardShowing|KeyguardShowing)=true/.test(r.out)) return true;
  return false;
}

// Wake the phone and get past the lock screen: swipe up, then type the PIN /
// password if one was saved. Returns { ok, wasLocked, error }.
// The PIN only ever reaches the phone through adb (USB); it is never logged.
async function unlock(serial, pin) {
  if (!(await screenOn(serial))) { await shell(serial, 'input keyevent KEYCODE_WAKEUP'); await sleep(700); }
  if (!(await locked(serial))) return { ok: true, wasLocked: false };
  const { w, h } = await screenSize(serial);
  const x = Math.round(w / 2);
  // Swipe up from near the bottom. Done twice at most: some lock screens ignore a fast first swipe.
  for (let i = 0; i < 2; i++) {
    await shell(serial, `input swipe ${x} ${Math.round(h * 0.85)} ${x} ${Math.round(h * 0.3)} 300`);
    await sleep(900);
    if (!(await locked(serial))) return { ok: true, wasLocked: true };
    if (pin) break; // the PIN pad is up now
  }
  if (!pin) return { ok: false, wasLocked: true, error: 'The phone has a PIN or password: save it in PhoneDeck → Connect phone' };
  if (!/^[0-9A-Za-z]{4,32}$/.test(pin)) return { ok: false, wasLocked: true, error: 'The saved PIN has characters that cannot be typed' };
  await shell(serial, 'input text ' + pin);
  await sleep(250);
  await shell(serial, 'input keyevent KEYCODE_ENTER');
  await sleep(1200);
  const still = await locked(serial);
  return still ? { ok: false, wasLocked: true, error: 'The phone is still locked: check the saved PIN' } : { ok: true, wasLocked: true };
}

// A real touch on the screen. Used to give the deck page the tap Chrome needs
// before it allows full screen (the page covers itself with a tap catcher first).
// (s, s) with s = half the short side lies inside the screen in both orientations.
async function tapCenter(serial) {
  const { w, h } = await screenSize(serial);
  const s = Math.round(Math.min(w, h) / 2);
  return (await shell(serial, `input tap ${s} ${s}`)).ok;
}

// Turn the screen off on every USB phone (PC shutting down / sleeping / PhoneDeck
// quitting). `sync` blocks briefly: during Windows shutdown there is no later turn
// of the event loop. KEYCODE_SLEEP turns the screen off even with "Stay awake" on.
// close = the PC is shutting down: leave the deck for the home screen and close
// Chrome (where the deck runs) before the screen goes off, instead of a black page.
function sleepAll(sync, close) {
  if (!ADB) return;
  const serials = [...devices.values()].filter((d) => d.state === 'device').map((d) => d.serial);
  const cmd = (close ? 'input keyevent KEYCODE_HOME; am force-stop com.android.chrome; ' : '') + 'input keyevent KEYCODE_SLEEP';
  for (const s of serials) {
    const args = ['-s', s, 'shell', cmd];
    if (sync) { try { require('child_process').execFileSync(ADB, args, { timeout: close ? 4000 : 2500, windowsHide: true, stdio: 'ignore' }); } catch {} }
    else adb(args, 4000);
  }
  return serials.length;
}

function wakeAll() {
  for (const d of devices.values()) if (d.state === 'device') shell(d.serial, 'input keyevent KEYCODE_WAKEUP');
}

function emit() { const list = [...devices.values()]; for (const fn of listeners) fn(list); }

async function poll() {
  const r = await adb(['devices', '-l'], 5000);
  if (!r.ok) {
    if (devices.size) { devices.clear(); emit(); }
    return;
  }
  const seen = new Set();
  let changed = false;
  for (const line of r.out.split('\n').slice(1)) {
    const m = line.trim().match(/^(\S+)\s+(device|unauthorized|offline|no permissions|authorizing|recovery|sideload)\b(.*)$/);
    if (!m) continue;
    const [, serial, state] = m;
    seen.add(serial);
    const prev = devices.get(serial);
    if (!prev || prev.state !== state) {
      changed = true;
      const info = { serial, state, name: (prev && prev.name) || null, wireless: serial.includes(':'), ready: false };
      devices.set(serial, info);
      if (state === 'device') setup(info);
    }
  }
  for (const s of [...devices.keys()]) if (!seen.has(s)) { devices.delete(s); changed = true; }
  // Re-apply the tunnel now and then (adb server restarts drop it).
  if (Date.now() - lastReverse > 15000) {
    lastReverse = Date.now();
    for (const d of devices.values()) if (d.state === 'device' && opts.autoReverse) reverse(d.serial);
  }
  if (changed) emit();
}

async function setup(info) {
  try {
    Object.assign(info, await describe(info.serial));
    if (opts.autoReverse) {
      const rv = await reverse(info.serial);
      info.ready = rv.ok;
      info.error = rv.ok ? null : rv.err.trim();
    }
    if (opts.stayAwake) await applyStayAwake(info);
    emit();
    // main.js decides what to do (unlock, open the deck, full screen).
    if (info.ready && opts.onReady) setTimeout(() => opts.onReady(info.serial, 'plugged'), 1500);
    else if (opts.autoLaunch && info.ready) {
      setTimeout(() => { if (!opts.hasUsbPhone()) openDeck(info.serial); }, 2500);
    }
  } catch (e) {
    info.error = e.message;
    emit();
  }
}

function start(o) {
  opts = o;
  ADB = findAdb();
  adb(['start-server'], 15000).then(() => { poll(); timer = setInterval(poll, 2500); });
}

function stop(killServer) {
  clearInterval(timer); timer = null;
  if (killServer && ADB) adb(['kill-server']);
}

function update(o) { Object.assign(opts, o); }

module.exports = {
  start, stop, update, setStayAwake, openDeck, sleepAll, wakeAll, unlock, locked, screenOn, tapCenter,
  list: () => [...devices.values()],
  onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  reconnect: async () => { for (const d of devices.values()) if (d.state === 'device') { await reverse(d.serial); } },
};
