// Renders the PhoneDeck icon (SVG) to PNGs. Run: npx electron tools/make-icons.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const svg = (s) => `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 512 512">
<defs>
  <linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#4f8cff"/><stop offset="1" stop-color="#8b5cf6"/></linearGradient>
  <linearGradient id="k" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity=".98"/><stop offset="1" stop-color="#dbe4ff" stop-opacity=".92"/></linearGradient>
</defs>
<rect x="16" y="16" width="480" height="480" rx="112" fill="url(#g)"/>
<rect x="16" y="16" width="480" height="240" rx="112" fill="#fff" opacity=".07"/>
${[0, 1, 2].map((c) => [0, 1].map((r) => `<rect x="${92 + c * 116}" y="${150 + r * 116}" width="96" height="96" rx="26" fill="url(#k)"/>`).join('')).join('')}
<circle cx="140" cy="198" r="16" fill="#22c55e"/>
<path d="M245 180 l30 18 -30 18z" fill="#4f8cff"/>
<rect x="355" y="184" width="30" height="28" rx="6" fill="#ef4444"/>
</svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 512, height: 512, transparent: true, frame: false, webPreferences: { offscreen: true } });
  const out = [['assets/icon.png', 512], ['phone/icon-512.png', 512], ['phone/icon-192.png', 192]];
  for (const [file, size] of out) {
    await win.loadURL('data:text/html,' + encodeURIComponent(`<html><body style="margin:0;background:transparent">${svg(size)}</body></html>`));
    win.setContentSize(size, size);
    await new Promise((r) => setTimeout(r, 300));
    const img = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    const p = path.join(__dirname, '..', file);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, img.resize({ width: size, height: size }).toPNG());
    console.log('wrote', file);
  }
  app.quit();
});
