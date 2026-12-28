// Runs a button's action on the PC.
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const helper = require('./winhelper');

let shell = null;  // electron shell (injected)
let obs = null;    // obs module (injected)
let hooks = {};    // scene runner, sound player, … (injected by main)

function init(deps) { shell = deps.shell; obs = deps.obs; hooks = deps.hooks || {}; }

function launchDetached(cmd, args = [], cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: cwd || undefined, windowsHide: false });
    child.once('error', (e) => reject(new Error(e.code === 'ENOENT' ? 'Program not found: ' + cmd : e.message)));
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

// ---------- programs we look up once ----------
const found = {};
function firstExisting(list) { return list.find((p) => p && fs.existsSync(p)) || null; }
const PF = process.env.ProgramFiles || 'C:\\Program Files';
const PF86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
const LAD = process.env.LOCALAPPDATA || '';
const BROWSERS = {
  chrome: { name: 'Google Chrome', exe: 'chrome.exe', paths: [PF + '\\Google\\Chrome\\Application\\chrome.exe', PF86 + '\\Google\\Chrome\\Application\\chrome.exe', LAD + '\\Google\\Chrome\\Application\\chrome.exe'] },
  edge: { name: 'Microsoft Edge', exe: 'msedge.exe', paths: [PF86 + '\\Microsoft\\Edge\\Application\\msedge.exe', PF + '\\Microsoft\\Edge\\Application\\msedge.exe'] },
  brave: { name: 'Brave', exe: 'brave.exe', paths: [PF + '\\BraveSoftware\\Brave-Browser\\Application\\brave.exe', LAD + '\\BraveSoftware\\Brave-Browser\\Application\\brave.exe'] },
  firefox: { name: 'Firefox', exe: 'firefox.exe', paths: [PF + '\\Mozilla Firefox\\firefox.exe', PF86 + '\\Mozilla Firefox\\firefox.exe'] },
};
function browserPath(id) {
  if (!(id in found)) found[id] = BROWSERS[id] ? firstExisting(BROWSERS[id].paths) : null;
  return found[id];
}
// wt.exe is an "app execution alias": fs.existsSync() can't see those, lstat can.
function aliasExists(p) { try { fs.lstatSync(p); return true; } catch { return false; } }
function wtPath() {
  if (!('wt' in found)) { const p = LAD + '\\Microsoft\\WindowsApps\\wt.exe'; found.wt = aliasExists(p) ? p : null; }
  return found.wt;
}
function installedBrowsers() { return Object.keys(BROWSERS).filter((k) => browserPath(k)).map((k) => ({ id: k, name: BROWSERS[k].name })); }

function normUrl(u) {
  u = String(u || '').trim();
  if (!u) return '';
  return /^[a-z][a-z0-9+.-]*:/i.test(u) ? u : 'https://' + u;
}

// Website: one or more addresses (one per line), optionally in a chosen browser / new window.
async function openWebsite(a) {
  const urls = String(a.url || '').split(/[\r\n]+/).map(normUrl).filter(Boolean);
  if (!urls.length) throw new Error('No website set');
  const b = a.browser && a.browser !== 'default' ? browserPath(a.browser) : null;
  if (a.browser && a.browser !== 'default' && !b) throw new Error(BROWSERS[a.browser] ? BROWSERS[a.browser].name + ' is not installed' : 'Unknown browser');
  if (b) {
    const args = a.newWindow ? (a.browser === 'firefox' ? ['-new-window'] : ['--new-window']) : [];
    if (a.browser === 'firefox' && a.newWindow) { await launchDetached(b, ['-new-window', urls[0]]); for (const u of urls.slice(1)) await launchDetached(b, ['-new-tab', u]); }
    else await launchDetached(b, [...args, ...urls]);
    return { exe: BROWSERS[a.browser].exe };
  }
  for (const u of urls) await shell.openExternal(u);
  return {};
}

// Terminal: a new Windows Terminal window (or a classic console) in a folder, optionally running a command.
// PowerShell gets the command base64-encoded (-EncodedCommand) so quotes, ; & | survive any launcher.
const encodePs = (cmd) => Buffer.from(cmd, 'utf16le').toString('base64');
async function openTerminal(a) {
  const dir = (a.dir || '').trim() || process.env.USERPROFILE;
  if (!fs.existsSync(dir)) throw new Error('Folder not found: ' + dir);
  const cmd = (a.command || '').trim();
  const kind = a.shell === 'cmd' ? 'cmd' : a.shell === 'pwsh' ? 'pwsh' : a.shell === 'powershell' ? 'powershell' : 'default';
  const psExe = kind === 'pwsh' ? 'pwsh.exe' : 'powershell.exe';
  // The program + arguments to run inside the terminal ([] = the terminal's default profile).
  const inner = () => {
    if (kind === 'cmd') return cmd ? ['cmd.exe', '/k', cmd] : ['cmd.exe'];
    if (cmd) return [psExe, '-NoExit', '-EncodedCommand', encodePs(cmd)];
    return kind === 'default' ? [] : [psExe];
  };
  const wt = a.app !== 'console' && wtPath();
  if (wt) {
    const args = ['-w', 'new'];
    if (a.title) args.push('--title', a.title, '--suppressApplicationTitle');
    args.push('-d', dir);
    // wt treats ";" as "next command": escape it (only cmd commands can still contain one).
    args.push(...inner().map((x) => x.replace(/;/g, '\\;')));
    await launchDetached(wt, args, dir);
    return { exe: 'WindowsTerminal.exe' };
  }
  // Classic console: "start" gives the shell its own visible console window
  // (a detached child would get no console at all and quietly exit).
  let line = inner();
  if (!line.length) line = ['powershell.exe', '-NoExit'];
  const q = (x) => (/[\s"]/.test(x) ? '"' + x.replace(/"/g, '\\"') + '"' : x);
  const esc = (x) => x.replace(/([&|<>^])/g, '^$1');
  const title = (a.title || 'Terminal').replace(/"/g, '');
  const startLine = 'start "' + title + '" /D "' + dir + '" ' + line.map((x, i) => (line[0] === 'cmd.exe' && i === 2 ? esc(x) : q(x))).join(' ');
  await new Promise((resolve, reject) => {
    const child = spawn('cmd.exe', ['/d', '/s', '/c', '"' + startLine + '"'], { stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true });
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('Could not open a console (' + code + ')'))));
  });
  return { exe: line[0] === 'cmd.exe' ? 'cmd.exe' : psExe };
}

// Window control on whatever window is in front on the PC.
const AREAS = {
  left: [0, 0, 0.5, 1], right: [0.5, 0, 0.5, 1], top: [0, 0, 1, 0.5], bottom: [0, 0.5, 1, 0.5],
  'top-left': [0, 0, 0.5, 0.5], 'top-right': [0.5, 0, 0.5, 0.5], 'bottom-left': [0, 0.5, 0.5, 0.5], 'bottom-right': [0.5, 0.5, 0.5, 0.5],
  'left-third': [0, 0, 1 / 3, 1], 'center-third': [1 / 3, 0, 1 / 3, 1], 'right-third': [2 / 3, 0, 1 / 3, 1],
  'left-two-thirds': [0, 0, 2 / 3, 1], 'right-two-thirds': [1 / 3, 0, 2 / 3, 1],
  center: [0.15, 0.1, 0.7, 0.8], full: [0, 0, 1, 1],
};
async function windowAction(a) {
  const cmd = a.cmd || 'maximize';
  if (['minimize', 'maximize', 'close', 'ontop'].includes(cmd)) return helper.windowOp(cmd);
  const active = await helper.foreground();
  if (!active) throw new Error('No window in front');
  if (cmd === 'nextscreen' || cmd === 'prevscreen') {
    const [i, n, x, y, w, h] = await helper.windowOp('frac', active.hwnd);
    if (n < 2) throw new Error('Only one screen');
    const j = cmd === 'nextscreen' ? (i + 1) % n : (i - 1 + n) % n;
    const clampR = [Math.max(0, x), Math.max(0, y), Math.min(1, w), Math.min(1, h)];
    return helper.place(active.hwnd, j, clampR, w >= 0.99 && h >= 0.99 ? 'max' : 'rect');
  }
  const r = AREAS[cmd];
  if (!r) throw new Error('Unknown window action');
  return helper.place(active.hwnd, -2, r);
}

async function openApp(a) {
  const target = a.path || a.appId;
  if (!target) throw new Error('No app chosen');
  // Start-menu apps (incl. Store apps) launch via the AppsFolder shell namespace.
  if (a.appId && !/^[a-z]:\\/i.test(a.appId)) {
    await launchDetached('explorer.exe', ['shell:AppsFolder\\' + a.appId]);
    return {};
  }
  const p = a.path || a.appId;
  const args = splitArgs(a.args || '');
  if (/\.exe$/i.test(p) && fs.existsSync(p)) {
    await launchDetached(p, args, a.dir || path.dirname(p));
    return { exe: path.basename(p) };
  }
  const err = await shell.openPath(p);
  if (err) throw new Error(err);
  return {};
}

function splitArgs(s) {
  const out = []; let cur = ''; let q = false;
  for (const ch of s) {
    if (ch === '"') { q = !q; continue; }
    if (ch === ' ' && !q) { if (cur) out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

const MEDIA_KEYS = {
  playpause: 'mediaplaypause', next: 'medianext', prev: 'mediaprev', stop: 'mediastop',
  volup: 'volumeup', voldown: 'volumedown', mute: 'volumemute',
};

async function system(cmd) {
  switch (cmd) {
    case 'lock': return launchDetached('rundll32.exe', ['user32.dll,LockWorkStation']);
    case 'sleep': return exec('rundll32.exe powrprof.dll,SetSuspendState 0,1,0');
    case 'shutdown': return launchDetached('shutdown.exe', ['/s', '/t', '5']);
    case 'restart': return launchDetached('shutdown.exe', ['/r', '/t', '5']);
    case 'signout': return launchDetached('shutdown.exe', ['/l']);
    case 'cancelshutdown': return launchDetached('shutdown.exe', ['/a']);
    case 'desktop': return helper.pressKeys(['win', 'd']);
    case 'taskmgr': return helper.pressKeys(['ctrl', 'shift', 'esc']);
    case 'snip': return helper.pressKeys(['win', 'shift', 's']);
    case 'settings': return shell.openExternal('ms-settings:');
    case 'emptybin': return exec('powershell -NoProfile -Command "Clear-RecycleBin -Force"', { windowsHide: true });
    default: throw new Error('Unknown system action');
  }
}

// Runs an action. Launching actions resolve to { exe } (what window to expect) for scenes.
async function run(action, ctx = {}) {
  if (!action || !action.type) throw new Error('This button has no action yet');
  switch (action.type) {
    case 'app': return openApp(action);
    case 'website': return openWebsite(action);
    case 'terminal': return openTerminal(action);
    case 'window': return windowAction(action);
    case 'scene':
      if (!hooks.runScene) throw new Error('Scenes are not ready');
      return hooks.runScene(action.sceneId, ctx);
    case 'phonemic':
      if (!hooks.mic) throw new Error('The microphone is not ready');
      return hooks.mic(action);
    case 'camera':
      if (!hooks.camera) throw new Error('The camera is not ready');
      return hooks.camera(action);
    case 'sound':
      if (action.cmd === 'stop') return hooks.stopSounds && hooks.stopSounds();
      if (!action.file) throw new Error('No sound chosen');
      return hooks.playSound && hooks.playSound(action);
    case 'audiodev':
      if (!action.deviceId) throw new Error('No audio device chosen');
      try { await helper.setAudioDevice(action.deviceId); } catch { throw new Error((action.deviceName || 'That device') + ' is not available'); }
      return;
    case 'wait': return new Promise((r) => setTimeout(r, Math.max(0, Math.min(120, Number(action.seconds) || 1)) * 1000));
    case 'file': {
      if (!action.path) throw new Error('No file chosen');
      const err = await shell.openPath(action.path);
      if (err) throw new Error(err);
      return;
    }
    case 'hotkey':
      if (!action.keys || !action.keys.length) throw new Error('No keys set');
      return helper.pressKeys(action.keys);
    case 'text':
      if (!action.text) throw new Error('No text set');
      await helper.typeText(action.text);
      if (action.enter) await helper.pressKeys(['enter']);
      return;
    case 'media':
      if (action.cmd === 'mute') return helper.toggleMute();
      if (action.cmd === 'micmute') return helper.micMute();
      return helper.pressKeys([MEDIA_KEYS[action.cmd] || 'mediaplaypause']);
    case 'volume':
      return helper.setVolume(Number(action.value) || 0);
    case 'system': return system(action.cmd);
    case 'command': {
      if (!action.command) throw new Error('No command set');
      // Verbatim args so quotes inside the command reach cmd.exe untouched (same as Node's shell:true).
      const child = spawn('cmd.exe', ['/d', '/s', '/c', '"' + action.command + '"'], {
        detached: true, stdio: 'ignore', windowsHide: !action.showWindow, windowsVerbatimArguments: true,
      });
      child.on('error', () => {});
      child.unref();
      return action.showWindow ? {} : null;
    }
    case 'obs': return obs.run(action);
    case 'folder': case 'page': case 'counter': case 'stopwatch': case 'timer': return; // handled on the phone
    default: throw new Error('Unknown action: ' + action.type);
  }
}

module.exports = { init, run, installedBrowsers, AREAS, BROWSERS };
