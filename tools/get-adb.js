// Downloads Google's Android SDK Platform-Tools and keeps only what PhoneDeck needs
// (adb.exe + its two DLLs) in vendor/platform-tools. Run: npm run get-adb
const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const { execFileSync } = require('child_process');

const URL = 'https://dl.google.com/android/repository/platform-tools-latest-windows.zip';
const DEST = path.join(__dirname, '..', 'vendor', 'platform-tools');
const FILES = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll', 'NOTICE.txt'];

if (process.argv.includes('--if-missing') && fs.existsSync(path.join(DEST, 'adb.exe'))) process.exit(0);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-adb-'));
const zip = path.join(tmp, 'platform-tools.zip');
console.log('Downloading Android Platform-Tools…');
const get = (url) => new Promise((resolve, reject) => https.get(url, (res) => {
  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return resolve(get(res.headers.location));
  if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode));
  const out = fs.createWriteStream(zip);
  res.pipe(out); out.on('finish', () => out.close(resolve));
}).on('error', reject));

get(URL).then(() => {
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${tmp}' -Force`]);
  fs.mkdirSync(DEST, { recursive: true });
  for (const f of FILES) {
    const src = path.join(tmp, 'platform-tools', f);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(DEST, f));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('adb ready in vendor/platform-tools');
}).catch((e) => { console.error('Could not download adb:', e.message); process.exit(1); });
