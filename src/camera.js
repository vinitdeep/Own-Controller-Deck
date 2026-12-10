// Phone as webcam, PC side.
//  - Driver: PhoneDeckCam.dll is a Windows 11 virtual camera media source. It has to be
//    registered once under HKLM (one admin prompt) from a folder Windows' camera
//    service can read: %ProgramFiles%\PhoneDeck Camera.
//  - Host: PhoneDeckCamHost.exe creates the "PhoneDeck Camera" device while PhoneDeck
//    runs (it disappears when PhoneDeck quits).
//  - Feed: the driver runs inside the Frame Server service and connects here over
//    localhost (7340-7344) when an app opens the camera; we push NV12 frames to it.
//    See native/cam/source/Feed.h for the protocol.
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const CLSID = '{9d16a1cf-fbdd-4f55-9c29-a25b39ae8c86}';
const REG_KEY = 'HKLM\\SOFTWARE\\Classes\\CLSID\\' + CLSID + '\\InprocServer32';
const VENDOR = path.join(__dirname, '..', 'vendor', 'cam').replace('app.asar', 'app.asar.unpacked');
const DLL = path.join(VENDOR, 'PhoneDeckCam.dll');
const HOST = path.join(VENDOR, 'PhoneDeckCamHost.exe');
const INSTALL_DIR = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PhoneDeck Camera');
const HELLO = Buffer.from('PDCAM001');
const WIDTH = 1280, HEIGHT = 720, FRAME_BYTES = WIDTH * HEIGHT * 3 / 2;
const magic = (s) => s.charCodeAt(0) | (s.charCodeAt(1) << 8) | (s.charCodeAt(2) << 16) | (s.charCodeAt(3) << 24);

let onChange = () => {};
let feedServer = null;
let feedPort = 0;
const consumers = new Set();
let status = '';
let lastFrameAt = 0;
let heartbeat = null;
let host = null;
let hostState = 'off'; // off | starting | ready | error
let hostError = '';
let hostRestarts = 0;
let wanted = false;
let busy = false; // install/uninstall running

const sha1 = (f) => { try { return crypto.createHash('sha1').update(fs.readFileSync(f)).digest('hex'); } catch { return null; } };
const supported = () => process.platform === 'win32' && Number(os.release().split('.')[2] || 0) >= 22000; // Windows 11

function reg() {
  return new Promise((resolve) => execFile('reg.exe', ['query', REG_KEY, '/ve'], { windowsHide: true }, (err, out) => {
    if (err) return resolve(null);
    const m = /REG_SZ\s+(.+)/.exec(out || '');
    resolve(m ? m[1].trim() : null);
  }));
}

async function driverInfo() {
  const registered = await reg();
  const installed = !!registered && fs.existsSync(registered);
  const shipped = fs.existsSync(DLL);
  return {
    supported: supported(), shipped, installed, busy,
    upToDate: installed && shipped ? sha1(registered) === sha1(DLL) : false,
    path: registered,
  };
}

async function state() {
  return {
    ...(await driverInfo()),
    host: hostState, hostError, inUse: consumers.size, feedPort, live: Date.now() - lastFrameAt < 1500,
  };
}
const changed = async () => { try { onChange(await state()); } catch {} };

// ---------- install / remove (elevated PowerShell, one UAC prompt) ----------
function runElevated(body) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-cam-'));
  const script = path.join(tmp, 'cam.ps1');
  const result = path.join(tmp, 'result.txt');
  fs.writeFileSync(script, "$ErrorActionPreference = 'Stop'\n$result = '" + result.replace(/'/g, "''") + "'\ntry {\n" + body + "\n  'ok' | Set-Content -LiteralPath $result\n} catch { ('error ' + $_.Exception.Message) | Set-Content -LiteralPath $result }\n", 'utf8');
  const outer = `Start-Process -FilePath powershell.exe -Verb RunAs -WindowStyle Hidden -Wait -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','"${script.replace(/'/g, "''")}"'`;
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', outer], { windowsHide: true }, (err) => {
      let text = '';
      try { text = fs.readFileSync(result, 'utf8').trim(); } catch {}
      fs.rmSync(tmp, { recursive: true, force: true });
      if (text === 'ok') return resolve({ ok: true });
      if (!text && err) return resolve({ ok: false, error: 'Windows did not get permission (the admin prompt was cancelled)' });
      resolve({ ok: false, error: text.replace(/^error\s*/, '') || 'Unknown error' });
    });
  });
}
const psq = (s) => "'" + String(s).replace(/'/g, "''") + "'";

async function install() {
  if (!supported()) return { ok: false, error: 'The PhoneDeck Camera needs Windows 11' };
  if (!fs.existsSync(DLL)) return { ok: false, error: 'The camera driver is missing from this copy of PhoneDeck' };
  const d = await driverInfo();
  busy = true; changed();
  // A loaded DLL cannot be overwritten but it can be renamed, so updates rename the old one away.
  const r = await runElevated(`
  $dir = ${psq(INSTALL_DIR)}
  $dst = Join-Path $dir 'PhoneDeckCam.dll'
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Get-ChildItem -LiteralPath $dir -Filter '*.old' | Remove-Item -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $dst) { Rename-Item -LiteralPath $dst -NewName ('PhoneDeckCam.' + [DateTime]::Now.Ticks + '.old') }
  Copy-Item -LiteralPath ${psq(DLL)} -Destination $dst -Force
  Copy-Item -LiteralPath ${psq(path.join(VENDOR, 'LICENSE-VCamSample.txt'))} -Destination $dir -Force -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath regsvr32.exe -ArgumentList '/s', ('"' + $dst + '"') -Wait -PassThru -WindowStyle Hidden
  if ($p.ExitCode -ne 0) { throw ('regsvr32 failed with code ' + $p.ExitCode) }
  # An update: Windows' camera service still has the old driver loaded, restart it (apps using a camera blink once).
  if (${d.installed ? '$true' : '$false'}) { Restart-Service -Name FrameServer -Force -ErrorAction SilentlyContinue; Restart-Service -Name FrameServerMonitor -Force -ErrorAction SilentlyContinue }`);
  busy = false;
  if (r.ok) { hostRestarts = 0; if (wanted) { stopHost(); setTimeout(startHost, 500); } }
  changed();
  return r;
}

async function uninstall() {
  busy = true; changed();
  stopHost();
  const r = await runElevated(`
  $dir = ${psq(INSTALL_DIR)}
  $dst = Join-Path $dir 'PhoneDeckCam.dll'
  if (Test-Path -LiteralPath $dst) {
    Start-Process -FilePath regsvr32.exe -ArgumentList '/u', '/s', ('"' + $dst + '"') -Wait -WindowStyle Hidden | Out-Null
  }
  Remove-Item -LiteralPath 'HKLM:\\SOFTWARE\\Classes\\CLSID\\${CLSID}' -Recurse -Force -ErrorAction SilentlyContinue
  if (Test-Path -LiteralPath $dir) {
    Get-ChildItem -LiteralPath $dir -Filter '*.dll' | ForEach-Object { try { Remove-Item -LiteralPath $_.FullName -Force } catch { Rename-Item -LiteralPath $_.FullName -NewName ($_.BaseName + '.' + [DateTime]::Now.Ticks + '.old') -ErrorAction SilentlyContinue } }
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  }`);
  busy = false;
  changed();
  return r;
}

// ---------- host process (the device exists while it runs) ----------
async function startHost() {
  if (host || !wanted) return;
  const d = await driverInfo();
  if (!d.supported || !d.installed || !fs.existsSync(HOST)) { hostState = 'off'; changed(); return; }
  hostState = 'starting'; hostError = '';
  const p = spawn(HOST, ['--name', 'PhoneDeck Camera'], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
  host = p;
  let out = '';
  p.stdout.on('data', (b) => {
    out += b.toString();
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const line = out.slice(0, i).trim(); out = out.slice(i + 1);
      if (line === 'ready') { hostState = 'ready'; hostRestarts = 0; changed(); }
      else if (line.startsWith('error')) { hostState = 'error'; hostError = line; changed(); }
    }
  });
  p.stdin.on('error', () => {});
  p.on('exit', () => {
    if (host === p) host = null;
    if (hostState !== 'error') hostState = 'off';
    changed();
    // Came down by itself: try again a few times (e.g. Frame Server restarted).
    if (wanted && hostRestarts < 5) { hostRestarts++; setTimeout(startHost, 3000 * hostRestarts); }
  });
  changed();
}

function stopHost(sync) {
  const p = host;
  host = null;
  if (!p) return;
  try { p.stdin.write('stop\n'); p.stdin.end(); } catch {}
  // It removes the camera and exits within a moment; make sure it does.
  const t = setTimeout(() => { try { p.kill(); } catch {} }, sync ? 1500 : 4000);
  t.unref && t.unref();
  hostState = 'off';
}

// ---------- feed server (the driver connects here) ----------
function header(m, len, w = 0, h = 0) {
  const b = Buffer.alloc(16);
  b.writeUInt32LE(magic(m), 0); b.writeUInt32LE(w, 4); b.writeUInt32LE(h, 8); b.writeUInt32LE(len, 12);
  return b;
}
function sendStatus(sock) {
  const text = Buffer.from(status, 'utf8');
  sock.write(Buffer.concat([header('PDST', text.length), text]));
}

function startFeed() {
  return new Promise((resolve) => {
    const tryPort = (p) => {
      if (p > 7344) { resolve(0); return; }
      const srv = net.createServer((sock) => {
        sock.setNoDelay(true);
        let hello = Buffer.alloc(0), ok = false;
        sock.on('data', (b) => {
          if (ok) return;
          hello = Buffer.concat([hello, b]);
          if (hello.length < 8) return;
          if (!hello.subarray(0, 8).equals(HELLO)) { sock.destroy(); return; }
          ok = true;
          sock.write(HELLO);
          if (status) sendStatus(sock);
          consumers.add(sock);
          changed();
        });
        const gone = () => { if (consumers.delete(sock)) changed(); };
        sock.on('close', gone);
        sock.on('error', gone);
      });
      srv.once('error', () => tryPort(p + 1));
      srv.listen(p, '127.0.0.1', () => { feedServer = srv; feedPort = p; resolve(p); });
    };
    tryPort(7340);
  });
}

// One NV12 1280x720 frame for every app using the camera. Slow readers skip frames.
function sendFrame(buf) {
  if (buf.length !== FRAME_BYTES) return;
  lastFrameAt = Date.now();
  if (!consumers.size) return;
  const h = header('PDFR', FRAME_BYTES, WIDTH, HEIGHT);
  for (const s of consumers) {
    if (s.writableLength > FRAME_BYTES * 2) continue;
    s.write(h); s.write(buf);
  }
}

function setStatus(text) {
  if (text === status) return;
  status = text || '';
  for (const s of consumers) sendStatus(s);
}

async function start(opts) {
  onChange = opts.onChange || onChange;
  wanted = opts.enabled !== false;
  await startFeed();
  heartbeat = setInterval(() => {
    if (Date.now() - lastFrameAt < 900) return;
    for (const s of consumers) if (s.writableLength < 1024 * 1024) s.write(header('PDHB', 0));
  }, 1000);
  if (wanted) startHost();
  changed();
}

function setEnabled(on) {
  wanted = !!on;
  if (wanted) { hostRestarts = 0; startHost(); } else { stopHost(); changed(); }
}

function stop(sync) {
  wanted = false;
  clearInterval(heartbeat);
  stopHost(sync);
  for (const s of consumers) s.destroy();
  if (feedServer) feedServer.close();
}

module.exports = { start, stop, setEnabled, install, uninstall, state, refresh: changed, sendFrame, setStatus, inUse: () => consumers.size, WIDTH, HEIGHT, FRAME_BYTES };
