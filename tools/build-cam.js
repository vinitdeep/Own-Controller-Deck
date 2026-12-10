// Builds the PhoneDeck Camera driver (native/cam) into vendor/cam:
//   PhoneDeckCam.dll      Windows 11 virtual camera media source (registered once, needs admin)
//   PhoneDeckCamHost.exe  keeps the "PhoneDeck Camera" device alive while PhoneDeck runs
// Needs Visual Studio 2022 (Build Tools) with C++ and a Windows 11 SDK.
// Downloads Microsoft's WIL headers (MIT) from NuGet the first time.
// Run: npm run build-cam   (--if-missing: skip when already built)
const fs = require('fs');
const path = require('path');
const https = require('https');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const CAM = path.join(ROOT, 'native', 'cam');
const OUT = path.join(ROOT, 'vendor', 'cam');
const WIL = path.join(CAM, '.deps', 'wil');
const WIL_VERSION = '1.0.260126.7';

if (process.argv.includes('--if-missing') && ['PhoneDeckCam.dll', 'PhoneDeckCamHost.exe'].every((f) => fs.existsSync(path.join(OUT, f)))) process.exit(0);

const get = (url, file) => new Promise((resolve, reject) => https.get(url, (res) => {
  if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) return resolve(get(res.headers.location, file));
  if (res.statusCode !== 200) return reject(new Error('HTTP ' + res.statusCode + ' for ' + url));
  const out = fs.createWriteStream(file);
  res.pipe(out); out.on('finish', () => out.close(resolve));
}).on('error', reject));

async function ensureWil() {
  if (fs.existsSync(path.join(WIL, 'include', 'wil', 'com.h'))) return;
  console.log('Downloading WIL ' + WIL_VERSION + '…');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pd-wil-'));
  const zip = path.join(tmp, 'wil.zip');
  await get(`https://api.nuget.org/v3-flatcontainer/microsoft.windows.implementationlibrary/${WIL_VERSION}/microsoft.windows.implementationlibrary.${WIL_VERSION}.nupkg`, zip);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${tmp}\\pkg' -Force`]);
  fs.mkdirSync(WIL, { recursive: true });
  fs.cpSync(path.join(tmp, 'pkg', 'include'), path.join(WIL, 'include'), { recursive: true });
  fs.copyFileSync(path.join(tmp, 'pkg', 'LICENSE'), path.join(WIL, 'LICENSE'));
  fs.rmSync(tmp, { recursive: true, force: true });
}

function vcvars() {
  const vswhere = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(vswhere)) throw new Error('Visual Studio (Build Tools) with C++ is needed to build the camera driver');
  const dir = execFileSync(vswhere, ['-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Tools.x86.x64', '-property', 'installationPath'], { encoding: 'utf8' }).trim();
  const bat = path.join(dir, 'VC', 'Auxiliary', 'Build', 'vcvars64.bat');
  if (!dir || !fs.existsSync(bat)) throw new Error('The C++ build tools (vcvars64.bat) were not found');
  return bat;
}

(async () => {
  await ensureWil();
  const bat = vcvars();
  console.log('Building the PhoneDeck Camera driver…');
  const r = spawnSync('cmd.exe', ['/d', '/s', '/c', `""${bat}" >nul && "${path.join(CAM, 'build.cmd')}""`], { stdio: 'inherit', windowsVerbatimArguments: true });
  if (r.status !== 0) { console.error('Camera driver build failed'); process.exit(1); }
  for (const f of ['LICENSE-VCamSample.txt']) fs.copyFileSync(path.join(CAM, f), path.join(OUT, f));
})().catch((e) => { console.error(e.message); process.exit(1); });
