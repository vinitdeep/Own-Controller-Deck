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
  let r = await shell(serial, 'am start -a android.intent.action.VIEW -d ' + url + ' com.android.chrome');
  if (!r.ok || /Error/i.test(r.out)) r = await shell(serial, 'am start -a android.intent.action.VIEW -d ' + url);
  // Wake the screen if it was off.
  await shell(serial, 'input keyevent KEYCODE_WAKEUP');
  return r.ok;
}

// Turn the screen off on every USB phone (PC shutting down / sleeping / PhoneDeck
// quitting). `sync` blocks briefly: during Windows shutdown there is no later turn
// of the event loop. KEYCODE_SLEEP turns the screen off even with "Stay awake" on.
function sleepAll(sync) {
  if (!ADB) return;
  const serials = [...devices.values()].filter((d) => d.state === 'device').map((d) => d.serial);
  for (const s of serials) {
    const args = ['-s', s, 'shell', 'input keyevent KEYCODE_SLEEP'];
    if (sync) { try { require('child_process').execFileSync(ADB, args, { timeout: 2500, windowsHide: true, stdio: 'ignore' }); } catch {} }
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
    if (opts.autoLaunch && info.ready) {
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
  start, stop, update, setStayAwake, openDeck, sleepAll, wakeAll,
  list: () => [...devices.values()],
  onChange: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  reconnect: async () => { for (const d of devices.values()) if (d.state === 'device') { await reverse(d.serial); } },
};
