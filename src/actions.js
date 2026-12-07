// Runs a button's action on the PC.
const { spawn, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const helper = require('./winhelper');

let shell = null; // electron shell (injected)
let obs = null;   // obs module (injected)

function init(deps) { shell = deps.shell; obs = deps.obs; }

function launchDetached(cmd, args = [], cwd) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: cwd || undefined, windowsHide: false });
  child.on('error', () => {});
  child.unref();
}

async function openApp(a) {
  const target = a.path || a.appId;
  if (!target) throw new Error('No app chosen');
  // Start-menu apps (incl. Store apps) launch via the AppsFolder shell namespace.
  if (a.appId && !/^[a-z]:\\/i.test(a.appId)) {
    launchDetached('explorer.exe', ['shell:AppsFolder\\' + a.appId]);
    return;
  }
  const p = a.path || a.appId;
  const args = splitArgs(a.args || '');
  if (/\.exe$/i.test(p) && fs.existsSync(p)) {
    launchDetached(p, args, path.dirname(p));
  } else {
    const err = await shell.openPath(p);
    if (err) throw new Error(err);
  }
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

async function run(action) {
  if (!action || !action.type) throw new Error('This button has no action yet');
  switch (action.type) {
    case 'app': return openApp(action);
    case 'website': {
      let url = (action.url || '').trim();
      if (!url) throw new Error('No website set');
      if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = 'https://' + url;
      return shell.openExternal(url);
    }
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
      return;
    }
    case 'obs': return obs.run(action);
    case 'folder': case 'page': return; // handled on the phone
    default: throw new Error('Unknown action: ' + action.type);
  }
}

module.exports = { init, run };
