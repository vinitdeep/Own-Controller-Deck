// Renders PhoneDeck's built-in animated backgrounds (original, seamless loops) to MP4.
// Needs Playwright (Chrome) and ffmpeg on PATH. Run: node tools/make-live-wallpapers.js [id...]
// Output: phone/wallpapers/live/<id>.mp4 + <id>.jpg (poster)
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require(path.join(process.env.USERPROFILE || '', 'node_modules', 'playwright'))); }

const OUT = path.join(__dirname, '..', 'phone', 'wallpapers', 'live');
fs.mkdirSync(OUT, { recursive: true });
const W = 1280, H = 720, FPS = 30, SECONDS = 8, FRAMES = FPS * SECONDS;

// Each scene: draw(ctx, t, R) where t ∈ [0,1) is the loop position (every motion is periodic in t)
// and R(i) is a fixed random number for index i. Runs inside the browser.
const SCENES = {
  'synthwave-drive': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, hz = H * 0.56, TAU = Math.PI * 2;
    let g = c.createLinearGradient(0, 0, 0, hz); g.addColorStop(0, '#090018'); g.addColorStop(.6, '#2a0845'); g.addColorStop(1, '#7a1466');
    c.fillStyle = g; c.fillRect(0, 0, W, hz);
    for (let i = 0; i < 120; i++) { c.globalAlpha = .3 + .7 * (.5 + .5 * Math.sin(TAU * (t * (1 + (i % 3)) + R(i)))); c.fillStyle = '#fff'; c.fillRect(R(i + 500) * W, R(i + 900) * hz * .8, 1.6, 1.6); }
    c.globalAlpha = 1;
    const cx = W / 2, cy = hz - 40, r = 150;
    let rg = c.createRadialGradient(cx, cy, 10, cx, cy, 300); rg.addColorStop(0, 'rgba(255,80,170,.55)'); rg.addColorStop(1, 'rgba(255,80,170,0)'); c.fillStyle = rg; c.fillRect(0, 0, W, hz);
    c.save(); c.beginPath(); c.arc(cx, cy, r, 0, TAU); c.clip();
    g = c.createLinearGradient(0, cy - r, 0, cy + r); g.addColorStop(0, '#ffe45e'); g.addColorStop(.55, '#ff6a3d'); g.addColorStop(1, '#ff1f8e'); c.fillStyle = g; c.fillRect(cx - r, cy - r, 2 * r, 2 * r);
    c.fillStyle = '#2a0845'; for (let k = 0; k < 9; k++) { const y = cy - r * .35 + ((k + t) % 9) * 14; const hgt = 1.5 + ((y - cy + r * .35) / r) * 7; c.fillRect(cx - r, y, 2 * r, hgt); }
    c.restore();
    c.fillStyle = '#16043a'; c.beginPath(); c.moveTo(0, hz); for (let x = 0; x <= W; x += 32) c.lineTo(x, hz - 18 - 40 * Math.abs(Math.sin(x * .011 + 1.3) * Math.sin(x * .004))); c.lineTo(W, hz); c.fill();
    g = c.createLinearGradient(0, hz, 0, H); g.addColorStop(0, '#1b0436'); g.addColorStop(1, '#05010d'); c.fillStyle = g; c.fillRect(0, hz, W, H - hz);
    c.strokeStyle = '#ff2bd6'; c.shadowColor = '#ff2bd6'; c.shadowBlur = 12; c.lineWidth = 2;
    const f = 90;
    for (let i = 1; i < 40; i++) { const z = i - t; if (z <= .05) continue; const y = hz + f * 3.2 / z; if (y > H) continue; c.globalAlpha = Math.min(1, (y - hz) / 60); c.beginPath(); c.moveTo(0, y); c.lineTo(W, y); c.stroke(); }
    c.globalAlpha = 1;
    for (let i = -30; i <= 30; i++) { c.beginPath(); c.moveTo(cx + i * 8, hz); c.lineTo(cx + i * 120, H); c.stroke(); }
    c.shadowBlur = 20; c.strokeStyle = '#ffd3f8'; c.beginPath(); c.moveTo(0, hz); c.lineTo(W, hz); c.stroke(); c.shadowBlur = 0;
  }`,

  'digital-rain': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, S = 20, cols = Math.ceil(W / S), rows = Math.ceil(H / S) + 1;
    const chars = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホ0123456789ZXCVBNM*+=:';
    c.fillStyle = '#010703'; c.fillRect(0, 0, W, H);
    c.font = 'bold 18px monospace'; c.textAlign = 'center';
    const tick = Math.floor(t * 60);
    for (let col = 0; col < cols; col++) {
      for (let d = 0; d < 2; d++) {
        const speed = 1 + Math.floor(R(col * 7 + d) * 3), len = 8 + Math.floor(R(col * 13 + d) * 18);
        const head = ((R(col * 3 + d * 99) + t * speed) % 1) * (rows + len) ;
        for (let k = 0; k < len; k++) {
          const row = Math.floor(head) - k; if (row < 0 || row >= rows) continue;
          const ch = chars[Math.floor(R(col * 977 + row * 31 + Math.floor((tick + R(row) * 60) / 7)) * chars.length)];
          if (k === 0) { c.fillStyle = '#d6ffe3'; c.shadowColor = '#5dff9a'; c.shadowBlur = 12; } else { c.fillStyle = 'rgba(34,197,94,' + (1 - k / len) * .95 + ')'; c.shadowBlur = 0; }
          c.fillText(ch, col * S + S / 2, row * S);
        }
      }
    }
    c.shadowBlur = 0;
    const v = c.createRadialGradient(W / 2, H / 2, H * .3, W / 2, H / 2, W * .7); v.addColorStop(0, 'rgba(0,0,0,0)'); v.addColorStop(1, 'rgba(0,0,0,.75)'); c.fillStyle = v; c.fillRect(0, 0, W, H);
  }`,

  'warp-stars': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, cx = W / 2, cy = H / 2, TAU = Math.PI * 2;
    c.fillStyle = '#02010a'; c.fillRect(0, 0, W, H);
    const neb = c.createRadialGradient(cx, cy, 0, cx, cy, W * .6); neb.addColorStop(0, 'rgba(99,102,241,.25)'); neb.addColorStop(.5, 'rgba(168,85,247,.08)'); neb.addColorStop(1, 'rgba(0,0,0,0)'); c.fillStyle = neb; c.fillRect(0, 0, W, H);
    for (let i = 0; i < 700; i++) {
      const a = R(i) * TAU, k = 1 + (i % 2), z = (R(i + 7000) + t * k) % 1;
      const p = (zz) => 18 / (1.02 - zz);
      const r1 = p(z), r0 = p(Math.max(0, z - .035 * k));
      const x1 = cx + Math.cos(a) * r1 * 6, y1 = cy + Math.sin(a) * r1 * 6, x0 = cx + Math.cos(a) * r0 * 6, y0 = cy + Math.sin(a) * r0 * 6;
      const hue = 200 + R(i + 3) * 120;
      c.strokeStyle = 'hsla(' + hue + ',90%,' + (70 + z * 25) + '%,' + Math.min(1, z * 1.6) + ')'; c.lineWidth = .6 + z * 2.4;
      c.beginPath(); c.moveTo(x0, y0); c.lineTo(x1, y1); c.stroke();
    }
  }`,

  'aurora-flow': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, TAU = Math.PI * 2;
    let g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#01030a'); g.addColorStop(.7, '#071a2c'); g.addColorStop(1, '#0d2a3a'); c.fillStyle = g; c.fillRect(0, 0, W, H);
    for (let i = 0; i < 200; i++) { c.globalAlpha = .25 + .6 * (.5 + .5 * Math.sin(TAU * (t * 2 + R(i)))); c.fillStyle = '#fff'; c.fillRect(R(i + 300) * W, R(i + 600) * H * .7, 1.3, 1.3); }
    c.globalAlpha = 1; c.globalCompositeOperation = 'lighter';
    const bands = [['74,222,128', 250, 1, 0], ['45,212,191', 200, -1, 1.7], ['192,132,252', 160, 1, 3.1]];
    for (const [rgb, base, dir, ph] of bands) {
      for (let x = 0; x < W; x += 3) {
        const y = base + 55 * Math.sin(x * .006 + TAU * t * dir + ph) + 25 * Math.sin(x * .017 - TAU * t * 2 * dir + ph * 2);
        const hgt = 120 + 70 * Math.sin(x * .01 + TAU * t + ph);
        const a = .10 + .08 * Math.sin(x * .03 + TAU * t * 3 * dir);
        const lg = c.createLinearGradient(0, y - hgt, 0, y + 20); lg.addColorStop(0, 'rgba(' + rgb + ',0)'); lg.addColorStop(.8, 'rgba(' + rgb + ',' + a + ')'); lg.addColorStop(1, 'rgba(' + rgb + ',0)');
        c.fillStyle = lg; c.fillRect(x, y - hgt, 3, hgt + 20);
      }
    }
    c.globalCompositeOperation = 'source-over';
    c.fillStyle = '#050b16'; c.beginPath(); c.moveTo(0, H); for (let x = 0; x <= W; x += 20) c.lineTo(x, H - 110 - 60 * Math.abs(Math.sin(x * .004 + .5)) - 25 * Math.sin(x * .021)); c.lineTo(W, H); c.fill();
    c.fillStyle = '#02050b'; c.beginPath(); c.moveTo(0, H); for (let x = 0; x <= W; x += 20) c.lineTo(x, H - 50 - 30 * Math.abs(Math.sin(x * .007 + 2))); c.lineTo(W, H); c.fill();
  }`,

  'neon-waves': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, TAU = Math.PI * 2;
    let g = c.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#05010f'); g.addColorStop(1, '#0a0420'); c.fillStyle = g; c.fillRect(0, 0, W, H);
    c.globalCompositeOperation = 'lighter'; c.lineWidth = 2.2;
    const cols = ['#00f0ff', '#ff2bd6', '#8b5cf6', '#22d3ee', '#f472b6'];
    for (let i = 0; i < 14; i++) {
      const col = cols[i % cols.length], k = 1 + (i % 3), amp = 40 + R(i) * 90, base = H * .5 + (i - 7) * 14;
      c.strokeStyle = col; c.shadowColor = col; c.shadowBlur = 14; c.globalAlpha = .55;
      c.beginPath();
      for (let x = 0; x <= W; x += 8) { const y = base + amp * Math.sin(x * (.004 + i * .0004) + TAU * t * k * (i % 2 ? 1 : -1) + i) * Math.sin(x * .0016 + TAU * t + i * .3); x ? c.lineTo(x, y) : c.moveTo(x, y); }
      c.stroke();
    }
    c.globalAlpha = 1; c.shadowBlur = 0; c.globalCompositeOperation = 'source-over';
  }`,

  'particles': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, TAU = Math.PI * 2;
    let g = c.createRadialGradient(W * .3, H * .2, 0, W * .5, H * .5, W * .8); g.addColorStop(0, '#13204a'); g.addColorStop(1, '#050815'); c.fillStyle = g; c.fillRect(0, 0, W, H);
    c.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 90; i++) {
      const kx = 1 + Math.floor(R(i) * 2), ky = 1 + Math.floor(R(i + 1) * 2);
      const x = R(i + 2) * W + Math.sin(TAU * (t * kx + R(i + 3))) * 60, y = R(i + 4) * H + Math.cos(TAU * (t * ky + R(i + 5))) * 45;
      const size = 6 + R(i + 6) * (i % 9 === 0 ? 60 : 22), hue = 190 + R(i + 7) * 140;
      const tw = .45 + .55 * (.5 + .5 * Math.sin(TAU * (t * 2 + R(i + 8))));
      const rg = c.createRadialGradient(x, y, 0, x, y, size); rg.addColorStop(0, 'hsla(' + hue + ',90%,70%,' + .55 * tw + ')'); rg.addColorStop(1, 'hsla(' + hue + ',90%,60%,0)');
      c.fillStyle = rg; c.beginPath(); c.arc(x, y, size, 0, TAU); c.fill();
    }
    c.globalCompositeOperation = 'source-over';
  }`,

  'cyber-tunnel': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, cx = W / 2, cy = H / 2, TAU = Math.PI * 2;
    c.fillStyle = '#03010a'; c.fillRect(0, 0, W, H);
    c.globalCompositeOperation = 'lighter';
    const N = 16;
    for (let i = 0; i < N; i++) {
      const z = ((i + t) / N); const s = Math.pow(z, 2.6) * W * 1.3; if (s < 4) continue;
      const hue = (290 + 140 * ((i % 4) / 4) + 360 * 0) % 360; const a = Math.min(1, z * 1.4) * (1 - Math.max(0, z - .85) * 6);
      c.strokeStyle = 'hsla(' + (i % 2 ? 185 : 315) + ',100%,62%,' + Math.max(0, a) + ')'; c.shadowColor = c.strokeStyle; c.shadowBlur = 16; c.lineWidth = 1 + z * 4;
      const w = s, h = s * .56, r = h * .12;
      c.beginPath(); c.roundRect(cx - w / 2, cy - h / 2, w, h, r); c.stroke();
    }
    c.shadowBlur = 0; c.lineWidth = 1;
    for (let k = 0; k < 24; k++) { const a = (k / 24) * TAU; c.strokeStyle = 'rgba(34,211,238,.10)'; c.beginPath(); c.moveTo(cx, cy); c.lineTo(cx + Math.cos(a) * W, cy + Math.sin(a) * W); c.stroke(); }
    c.globalCompositeOperation = 'source-over';
    const v = c.createRadialGradient(cx, cy, 0, cx, cy, 90); v.addColorStop(0, 'rgba(255,255,255,.35)'); v.addColorStop(1, 'rgba(255,255,255,0)'); c.fillStyle = v; c.fillRect(0, 0, W, H);
  }`,

  'glow-flow': `(c, t, R) => {
    const W = c.canvas.width, H = c.canvas.height, TAU = Math.PI * 2;
    c.fillStyle = '#0b1020'; c.fillRect(0, 0, W, H);
    c.filter = 'blur(70px)';
    const blobs = [['#4f46e5', .25, .3, 1], ['#db2777', .75, .3, -1], ['#0ea5e9', .6, .8, 1], ['#8b5cf6', .3, .85, -1], ['#f59e0b', .9, .9, 1]];
    for (const [col, bx, by, d] of blobs) {
      const x = bx * W + Math.sin(TAU * t * d + bx * 7) * W * .12, y = by * H + Math.cos(TAU * t * d + by * 5) * H * .12;
      c.globalAlpha = .7; c.fillStyle = col; c.beginPath(); c.arc(x, y, H * .42, 0, TAU); c.fill();
    }
    c.filter = 'none'; c.globalAlpha = 1;
  }`,
};

async function encode(id, frames) {
  const mp4 = path.join(OUT, id + '.mp4');
  const ff = spawn('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-c:v', 'libx264', '-preset', 'slow', '-crf', '27', '-pix_fmt', 'yuv420p', '-profile:v', 'high', '-movflags', '+faststart', '-an', mp4], { stdio: ['pipe', 'inherit', 'inherit'] });
  for (const f of frames) if (!ff.stdin.write(f)) await new Promise((r) => ff.stdin.once('drain', r));
  ff.stdin.end();
  await new Promise((r, j) => ff.on('close', (code) => (code ? j(new Error('ffmpeg ' + code)) : r())));
  return fs.statSync(mp4).size;
}

(async () => {
  const only = process.argv.slice(2);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage();
  await page.setContent(`<canvas id="c" width="${W}" height="${H}"></canvas>`);
  for (const [id, code] of Object.entries(SCENES)) {
    if (only.length && !only.includes(id)) continue;
    const t0 = Date.now();
    await page.evaluate((code) => {
      const ctx = document.getElementById('c').getContext('2d');
      const draw = eval(code);
      const R = (i) => { let x = Math.sin(i * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
      window.frame = (t, q) => { ctx.save(); draw(ctx, t, R); ctx.restore(); return ctx.canvas.toDataURL('image/jpeg', q); };
    }, code);
    const frames = [];
    for (let i = 0; i < FRAMES; i++) {
      const url = await page.evaluate(([t]) => window.frame(t, 0.9), [i / FRAMES]);
      frames.push(Buffer.from(url.split(',')[1], 'base64'));
    }
    fs.writeFileSync(path.join(OUT, id + '.jpg'), Buffer.from((await page.evaluate(() => window.frame(0, 0.8))).split(',')[1], 'base64'));
    const size = await encode(id, frames);
    console.log(id.padEnd(16), (size / 1048576).toFixed(2) + ' MB', ((Date.now() - t0) / 1000).toFixed(0) + ' s');
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
