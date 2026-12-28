// Config store: one JSON file in the app's userData folder. Auto-saved.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let file = null;
let config = null;
let saveTimer = null;
const listeners = new Set();

const uid = () => crypto.randomBytes(5).toString('hex');

function btn(label, icon, action, color) {
  return { id: uid(), label, icon, action, color: color || '' };
}

function defaults() {
  return {
    version: 1,
    port: 7341,
    token: crypto.randomBytes(12).toString('base64url'),
    look: {
      theme: 'midnight', columns: 5, rows: 3, iconSize: 1, shape: 'rounded',
      showLabels: true, gap: 10, portraitSwap: true, clock24: false,
      wallpaper: '', wallPoster: '', wallOpacity: 1, wallDim: 0.55, wallBlur: 0, tileBack: 0.4,
    },
    rotate: { enabled: false, seconds: 8, transition: 'slide', resumeAfter: 20 },
    pages: [
      {
        id: uid(), type: 'deck', name: 'Main',
        buttons: [
          btn('Play / Pause', { kind: 'lucide', value: 'play' }, { type: 'media', cmd: 'playpause' }, '#22c55e'),
          btn('Previous', { kind: 'lucide', value: 'skip-back' }, { type: 'media', cmd: 'prev' }),
          btn('Next', { kind: 'lucide', value: 'skip-forward' }, { type: 'media', cmd: 'next' }),
          btn('Volume −', { kind: 'lucide', value: 'volume-1' }, { type: 'media', cmd: 'voldown' }),
          btn('Volume +', { kind: 'lucide', value: 'volume-2' }, { type: 'media', cmd: 'volup' }),
          btn('Mute', { kind: 'lucide', value: 'volume-x' }, { type: 'media', cmd: 'mute' }, '#ef4444'),
          btn('Screenshot', { kind: 'lucide', value: 'scan' }, { type: 'hotkey', keys: ['win', 'shift', 's'] }, '#8b5cf6'),
          btn('Desktop', { kind: 'lucide', value: 'monitor' }, { type: 'hotkey', keys: ['win', 'd'] }),
          btn('Task Manager', { kind: 'lucide', value: 'activity' }, { type: 'hotkey', keys: ['ctrl', 'shift', 'esc'] }),
          btn('Lock PC', { kind: 'lucide', value: 'lock' }, { type: 'system', cmd: 'lock' }, '#f59e0b'),
          btn('YouTube', { kind: 'emoji', value: '▶️' }, { type: 'website', url: 'https://www.youtube.com' }, '#dc2626'),
          btn('Explorer', { kind: 'lucide', value: 'folder-open' }, { type: 'hotkey', keys: ['win', 'e'] }, '#eab308'),
          btn('Calculator', { kind: 'lucide', value: 'calculator' }, { type: 'command', command: 'calc.exe' }),
          btn('Settings', { kind: 'lucide', value: 'settings' }, { type: 'website', url: 'ms-settings:' }, '#64748b'),
          btn('Apps', { kind: 'lucide', value: 'layout-grid' }, { type: 'folder', buttons: [] }, '#0ea5e9'),
        ],
      },
      { id: uid(), type: 'clock', name: 'Clock', style: 'digital', seconds: true, zones: [] },
      { id: uid(), type: 'nowplaying', name: 'Now Playing', style: 'big' },
      { id: uid(), type: 'hardware', name: 'Hardware', style: 'cards' },
      { id: uid(), type: 'weather', name: 'Weather' },
    ],
    weather: { city: '', lat: null, lon: null, units: 'c' },
    obs: { enabled: false, host: '127.0.0.1', port: 4455, password: '' },
    adb: { autoReverse: true, autoLaunch: true, stayAwake: true, sleepWithPc: true, autoUnlock: false, autoFullscreen: true },
    app: { startWithWindows: false, startMinimized: false, closeToTray: true },
    speaker: { latency: 0.12 },
    mirror: { sourceId: '', fps: 15, quality: 0.7, maxWidth: 1280 },
    // Phone as webcam: the "PhoneDeck Camera" device. facing user = selfie camera.
    camera: { enabled: true, autoStart: true, facing: 'user', quality: 'hd', fps: 30, fit: 'contain', mirror: false },
    // Phone as microphone: played into a virtual audio cable. output '' = find the cable by itself.
    mic: { autoStart: false, clean: true, gain: 1, output: '' },
    scenes: [],
  };
}

// Fill in keys that older config files may not have.
function merge(base, saved) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return saved === undefined ? base : saved;
  const out = { ...base };
  for (const k of Object.keys(saved || {})) {
    out[k] = (k in base && typeof base[k] === 'object' && base[k] && !Array.isArray(base[k])) ? merge(base[k], saved[k]) : saved[k];
  }
  return out;
}

function load(dir) {
  file = path.join(dir, 'phonedeck-config.json');
  try {
    config = merge(defaults(), JSON.parse(fs.readFileSync(file, 'utf8')));
    if (config.port === 8787) config.port = 7341; // 8787 clashes with the Worship Tape relay
    // 1.0.2: dashboard clocks show a second time zone and the city weather.
    for (const p of config.pages || []) {
      if (p.type !== 'dashboard') continue;
      if (p.zones === undefined) p.zones = [{ label: 'New York', tz: 'America/New_York' }];
      if (p.clockWeather === undefined) p.clockWeather = (p.preset || 'gamer') === 'gamer';
    }
  } catch {
    config = defaults();
    saveNow();
  }
  return config;
}

function saveNow() {
  clearTimeout(saveTimer);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, file);
}

function save() { clearTimeout(saveTimer); saveTimer = setTimeout(saveNow, 400); }

function get() { return config; }

function set(next, source) {
  const prev = config;
  config = next;
  save();
  for (const fn of listeners) fn(config, prev, source);
}

function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }

// What phones may see: everything except secrets.
function publicView() {
  const { token, obs, ...rest } = config;
  return { ...rest, obs: { enabled: obs.enabled } };
}

module.exports = { load, get, set, save, saveNow, onChange, publicView, uid, defaults };
