// Talks to the long-running PowerShell helper (winhelper.ps1) over JSON lines.
const { spawn } = require('child_process');
const path = require('path');
const readline = require('readline');

const SCRIPT = path.join(__dirname, 'winhelper.ps1').replace('app.asar', 'app.asar.unpacked');

let proc = null;
let nextId = 1;
const pending = new Map();
let readyPromise = null;
let restarts = 0;

function start() {
  readyPromise = new Promise((resolve) => {
    proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    proc.stdin.setDefaultEncoding('utf8');
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.id === 0 && msg.ready) { restarts = 0; resolve(msg); return; }
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      clearTimeout(p.timer);
      msg.ok ? p.resolve(msg.data) : p.reject(new Error(msg.error || 'helper error'));
    });
    proc.stderr.on('data', (d) => console.error('[winhelper]', d.toString().trim()));
    proc.on('exit', () => {
      for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('helper exited')); }
      pending.clear();
      proc = null;
      if (restarts++ < 5) setTimeout(start, 1000 * restarts);
    });
  });
  return readyPromise;
}

async function call(cmd, args = {}, timeoutMs = 8000) {
  if (!proc) start();
  await readyPromise;
  return new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(cmd + ' timed out')); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(JSON.stringify({ id, cmd, ...args }) + '\n');
  });
}

function stop() { if (proc) { try { proc.kill(); } catch {} proc = null; } restarts = 99; }

// ---------- key names -> virtual key codes ----------
const VK = {
  ctrl: 0x11, control: 0x11, shift: 0x10, alt: 0x12, win: 0x5b, meta: 0x5b, cmd: 0x5b,
  enter: 0x0d, return: 0x0d, esc: 0x1b, escape: 0x1b, tab: 0x09, space: 0x20, backspace: 0x08,
  delete: 0x2e, del: 0x2e, insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22,
  up: 0x26, down: 0x28, left: 0x25, right: 0x27, capslock: 0x14, printscreen: 0x2c, prtsc: 0x2c,
  pause: 0x13, menu: 0x5d, numlock: 0x90, scrolllock: 0x91,
  volumeup: 0xaf, volumedown: 0xae, volumemute: 0xad,
  medianext: 0xb0, mediaprev: 0xb1, mediastop: 0xb2, mediaplaypause: 0xb3,
  ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf, '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde,
  num0: 0x60, num1: 0x61, num2: 0x62, num3: 0x63, num4: 0x64, num5: 0x65, num6: 0x66, num7: 0x67, num8: 0x68, num9: 0x69,
  'num*': 0x6a, 'num+': 0x6b, 'num-': 0x6d, 'num.': 0x6e, 'num/': 0x6f,
};
for (let i = 1; i <= 24; i++) VK['f' + i] = 0x6f + i;

function keyToVk(k) {
  const key = String(k).toLowerCase();
  if (VK[key] != null) return VK[key];
  if (/^[a-z0-9]$/.test(key)) return key.toUpperCase().charCodeAt(0);
  throw new Error('Unknown key: ' + k);
}

module.exports = {
  start, stop, call,
  pressKeys: (keys) => call('keys', { vks: keys.map(keyToVk) }),
  typeText: (text) => call('type', { text }),
  getVolume: () => call('volget'),
  setVolume: (value) => call('volset', { value }),
  toggleMute: (value) => call('mute', value == null ? {} : { value }),
  nowPlaying: () => call('np', {}, 6000),
  resetNowPlaying: () => call('npreset'),
  listApps: () => call('apps', {}, 20000),
  saveIcon: (p, out, size = 256) => call('icon', { path: p, out, size }, 10000),
  micMute: (value) => call('mic', value == null ? {} : { value }),
  micState: () => call('micget'),
  windows: () => call('windows'),
  foreground: () => call('fg', {}, 3000),
  monitors: () => call('monitors'),
  place: (hwnd, mon, r, mode = 'rect') => call('place', { hwnd, mon, x: r[0], y: r[1], w: r[2], h: r[3], mode }),
  closeWindow: (hwnd) => call('wclose', { hwnd }),
  focusWindow: (hwnd) => call('focus', { hwnd }),
  windowOp: (op, hwnd) => call('wop', hwnd ? { op, hwnd } : { op }),
  audioDevices: (flow = 0) => call('audiodevs', { flow }),
  setAudioDevice: (dev) => call('audioset', { dev }),
  keyToVk,
};
