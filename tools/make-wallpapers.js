// Generates PhoneDeck's built-in sample wallpapers as SVG (original artwork, tiny,
// sharp at any size). Run: node tools/make-wallpapers.js  → phone/wallpapers/*.svg
const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'phone', 'wallpapers');
fs.mkdirSync(OUT, { recursive: true });
const W = 1920, H = 1080;

function rng(seed) { // mulberry32
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const f = (n) => Math.round(n * 10) / 10;
const svg = (body, defs = '') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice"><defs>${defs}</defs>${body}</svg>`;
const blur = (id, sd) => `<filter id="${id}" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="${sd}"/></filter>`;
function stars(r, n, maxY, opts = {}) {
  let s = '';
  for (let i = 0; i < n; i++) {
    const big = r() < 0.06;
    s += `<circle cx="${f(r() * W)}" cy="${f(r() * maxY)}" r="${f(big ? 1.6 + r() * 1.4 : 0.5 + r() * 0.9)}" fill="${opts.color || '#fff'}" opacity="${f(0.25 + r() * 0.75)}"/>`;
  }
  return s;
}
function ridge(r, baseY, amp, step, rough) {
  let y = baseY, pts = [`0,${H}`, `0,${f(y)}`];
  for (let x = 0; x <= W + step; x += step) { y += (r() - 0.5) * rough; y = Math.max(baseY - amp, Math.min(baseY + amp, y)); pts.push(`${x},${f(y)}`); }
  pts.push(`${W},${H}`);
  return pts.join(' ');
}

const walls = {};

// 1. Synthwave: striped sun over a neon perspective grid.
walls.synthwave = (() => {
  const r = rng(11), hz = 600, cx = W / 2;
  let grid = '';
  for (let k = 1; k <= 16; k++) { const y = hz + Math.pow(k / 16, 2.2) * (H - hz); grid += `<line x1="0" y1="${f(y)}" x2="${W}" y2="${f(y)}"/>`; }
  for (let i = -24; i <= 24; i++) grid += `<line x1="${cx}" y1="${hz}" x2="${f(cx + i * 150)}" y2="${H}"/>`;
  let gaps = '';
  for (let i = 0; i < 7; i++) { const y = 470 + i * 22, h = 3 + i * 2.6; gaps += `<rect x="0" y="${f(y)}" width="${W}" height="${f(h)}" fill="#000"/>`; }
  return svg(
    `<rect width="${W}" height="${H}" fill="url(#sky)"/>${stars(r, 160, 420)}
     <circle cx="${cx}" cy="430" r="330" fill="url(#glow)"/>
     <circle cx="${cx}" cy="430" r="230" fill="url(#sun)" mask="url(#cut)"/>
     <path d="${'M0,' + hz + ' ' + ridge(r, 560, 50, 40, 46).split(' ').slice(2, -1).map((p) => 'L' + p).join(' ')} L${W},${hz} Z" fill="#160433" opacity=".9"/>
     <rect y="${hz}" width="${W}" height="${H - hz}" fill="url(#floor)"/>
     <g stroke="#ff2bd6" stroke-width="2.2" opacity=".8" filter="url(#g2)">${grid}</g>
     <g stroke="#ff8af0" stroke-width="1.2">${grid}</g>
     <line x1="0" y1="${hz}" x2="${W}" y2="${hz}" stroke="#ffd3f8" stroke-width="3" filter="url(#g2)"/>`,
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#090018"/><stop offset=".45" stop-color="#2a0845"/><stop offset=".6" stop-color="#6b0f6a"/></linearGradient>
     <linearGradient id="sun" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffe45e"/><stop offset=".5" stop-color="#ff6a3d"/><stop offset="1" stop-color="#ff1f8e"/></linearGradient>
     <radialGradient id="glow"><stop offset="0" stop-color="#ff4fa3" stop-opacity=".55"/><stop offset="1" stop-color="#ff4fa3" stop-opacity="0"/></radialGradient>
     <linearGradient id="floor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b0436"/><stop offset="1" stop-color="#05010d"/></linearGradient>
     <mask id="cut"><rect width="${W}" height="${H}" fill="#fff"/>${gaps}</mask>${blur('g2', 4)}`);
})();

// 2. Neon city: layered skyline with lit windows.
walls['neon-city'] = (() => {
  const r = rng(22);
  const cols = ['#22d3ee', '#f472b6', '#facc15', '#a78bfa'];
  let body = `<rect width="${W}" height="${H}" fill="url(#sky)"/>${stars(r, 90, 500)}<circle cx="1480" cy="250" r="90" fill="#fde7ff" opacity=".9" filter="url(#b8)"/><circle cx="1480" cy="250" r="78" fill="#fff4fe"/>`;
  [[0.55, '#120b2e', 0.25, 340], [0.75, '#0b0820', 0.45, 260], [1, '#05040f', 0.8, 190]].forEach(([depth, fill, lit, maxH], li) => {
    let x = -20;
    while (x < W) {
      const w = 60 + r() * 110 * depth, h = 140 + r() * maxH * (1 + depth), y = H - h;
      body += `<rect x="${f(x)}" y="${f(y)}" width="${f(w)}" height="${f(h)}" fill="${fill}"/>`;
      if (li > 0) for (let wy = y + 14; wy < H - 10; wy += 18) for (let wx = x + 8; wx < x + w - 10; wx += 14) if (r() < lit * 0.35) body += `<rect x="${f(wx)}" y="${f(wy)}" width="6" height="9" fill="${cols[Math.floor(r() * cols.length)]}" opacity="${f(0.35 + r() * 0.6)}"/>`;
      if (r() < 0.25) body += `<rect x="${f(x + w / 2 - 1.5)}" y="${f(y - 40)}" width="3" height="40" fill="${fill}"/><circle cx="${f(x + w / 2)}" cy="${f(y - 42)}" r="3" fill="#f43f5e"/>`;
      x += w + 2 + r() * 8;
    }
    body += `<rect y="${H - 260 + li * 60}" width="${W}" height="200" fill="url(#haze)" opacity="${0.35 - li * 0.1}"/>`;
  });
  return svg(body,
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#05031a"/><stop offset=".6" stop-color="#2a0f4a"/><stop offset="1" stop-color="#7a1f6b"/></linearGradient>
     <linearGradient id="haze" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ff4fd8" stop-opacity="0"/><stop offset="1" stop-color="#ff4fd8"/></linearGradient>${blur('b8', 22)}`);
})();

// 3. Circuit: glowing green traces.
walls.circuit = (() => {
  const r = rng(33);
  let paths = '', dots = '';
  for (let i = 0; i < 70; i++) {
    let x = Math.round(r() * 48) * 40, y = Math.round(r() * 27) * 40, d = `M${x},${y}`;
    for (let s = 0; s < 3 + r() * 5; s++) {
      const dir = Math.floor(r() * 4), len = (2 + Math.floor(r() * 6)) * 40;
      if (dir === 0) x += len; else if (dir === 1) y += len; else if (dir === 2) { x += len * 0.7; y += len * 0.7; } else { x += len * 0.7; y -= len * 0.7; }
      d += ` L${f(x)},${f(y)}`;
    }
    paths += `<path d="${d}"/>`;
    dots += `<circle cx="${f(x)}" cy="${f(y)}" r="${r() < 0.3 ? 7 : 4.5}"/>`;
  }
  return svg(
    `<rect width="${W}" height="${H}" fill="url(#bg)"/>
     <g fill="none" stroke="#10b981" stroke-width="3" opacity=".55" filter="url(#b3)">${paths}</g>
     <g fill="none" stroke="#34d399" stroke-width="1.6" opacity=".7">${paths}</g>
     <g fill="#04110d" stroke="#6ee7b7" stroke-width="2">${dots}</g>
     <rect width="${W}" height="${H}" fill="url(#vig)"/>`,
    `<radialGradient id="bg" cx=".5" cy=".45" r=".8"><stop offset="0" stop-color="#062a20"/><stop offset="1" stop-color="#010806"/></radialGradient>
     <radialGradient id="vig" r=".75"><stop offset=".55" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".7"/></radialGradient>${blur('b3', 5)}`);
})();

// 4. Aurora over mountains.
walls.aurora = (() => {
  const r = rng(44);
  const band = (c, y, amp, sw, op) => {
    let d = `M-100,${y}`, x = -100;
    while (x < W + 200) { const nx = x + 260 + r() * 200; d += ` C${f(x + 90)},${f(y + (r() - 0.5) * amp * 2)} ${f(nx - 90)},${f(y + (r() - 0.5) * amp * 2)} ${f(nx)},${f(y + (r() - 0.5) * amp)}`; x = nx; }
    return `<path d="${d}" fill="none" stroke="${c}" stroke-width="${sw}" opacity="${op}" filter="url(#b40)"/>`;
  };
  const rays = (c, n) => { let s = ''; for (let i = 0; i < n; i++) { const x = r() * W, y = 180 + r() * 280; s += `<rect x="${f(x)}" y="${f(y - 220)}" width="${f(8 + r() * 26)}" height="${f(200 + r() * 160)}" fill="${c}" opacity="${f(0.08 + r() * 0.16)}"/>`; } return `<g filter="url(#b14)">${s}</g>`; };
  return svg(
    `<rect width="${W}" height="${H}" fill="url(#sky)"/>${stars(r, 260, 700)}
     ${rays('#4ade80', 60)}${rays('#c084fc', 25)}${band('#22c55e', 380, 260, 120, 0.55)}${band('#2dd4bf', 300, 220, 90, 0.45)}${band('#a855f7', 230, 200, 110, 0.35)}${band('#4ade80', 440, 160, 60, 0.5)}
     <polygon points="${ridge(r, 820, 120, 60, 90)}" fill="#0a1424"/>
     <polygon points="${ridge(r, 900, 80, 40, 60)}" fill="#050b16"/>
     <polygon points="${ridge(r, 980, 50, 30, 40)}" fill="#02050b"/>`,
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#01030a"/><stop offset=".7" stop-color="#071a2c"/><stop offset="1" stop-color="#0d2a3a"/></linearGradient>${blur('b40', 46)}${blur('b14', 14)}`);
})();

// 5. Nebula: deep space clouds and stars.
walls.nebula = (() => {
  const r = rng(55);
  let clouds = '';
  const cs = ['#7c3aed', '#db2777', '#2563eb', '#0891b2', '#c026d3'];
  for (let i = 0; i < 16; i++) clouds += `<ellipse cx="${f(300 + r() * 1300)}" cy="${f(200 + r() * 700)}" rx="${f(120 + r() * 320)}" ry="${f(80 + r() * 200)}" fill="${cs[i % cs.length]}" opacity="${f(0.18 + r() * 0.3)}" transform="rotate(${f(-30 + r() * 60)} 960 540)"/>`;
  let bright = '';
  for (let i = 0; i < 7; i++) { const x = r() * W, y = r() * H; bright += `<g transform="translate(${f(x)},${f(y)})"><circle r="10" fill="#fff" opacity=".35" filter="url(#b6)"/><circle r="2.4" fill="#fff"/><path d="M-16,0H16M0,-16V16" stroke="#fff" stroke-width="1" opacity=".55"/></g>`; }
  return svg(`<rect width="${W}" height="${H}" fill="#04010d"/><g filter="url(#b70)">${clouds}</g>${stars(r, 420, H)}${bright}`, blur('b70', 70) + blur('b6', 6));
})();

// 6. Mesh: calm soft color blobs.
walls.mesh = (() => svg(
  `<rect width="${W}" height="${H}" fill="#0b1020"/>
   <g filter="url(#b)"><circle cx="350" cy="250" r="420" fill="#4f46e5" opacity=".75"/><circle cx="1500" cy="300" r="380" fill="#db2777" opacity=".6"/>
   <circle cx="1100" cy="900" r="440" fill="#0ea5e9" opacity=".6"/><circle cx="500" cy="950" r="300" fill="#8b5cf6" opacity=".55"/><circle cx="1750" cy="950" r="260" fill="#f59e0b" opacity=".35"/></g>`,
  blur('b', 140)))();

// 7. Dusk mountains.
walls.mountains = (() => {
  const r = rng(77);
  const layers = ['#5b2a6e', '#45205a', '#311845', '#211033', '#140a22'];
  let body = `<rect width="${W}" height="${H}" fill="url(#sky)"/>${stars(r, 70, 380)}<circle cx="1300" cy="520" r="120" fill="#ffd7a8" opacity=".9" filter="url(#b10)"/><circle cx="1300" cy="520" r="96" fill="#ffe8c7"/>`;
  layers.forEach((c, i) => { body += `<polygon points="${ridge(r, 560 + i * 110, 140 - i * 15, 50 - i * 4, 120 - i * 10)}" fill="${c}"/>`; });
  return svg(body,
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1b1036"/><stop offset=".55" stop-color="#7c3a7a"/><stop offset=".85" stop-color="#f08a5d"/></linearGradient>${blur('b10', 30)}`);
})();

// 8. Hex grid with glowing cells.
walls.hex = (() => {
  const r = rng(88), s = 46, hw = s * Math.sqrt(3);
  const hexPath = (cx, cy) => { let d = ''; for (let i = 0; i < 6; i++) { const a = Math.PI / 180 * (60 * i - 30); d += (i ? 'L' : 'M') + f(cx + s * Math.cos(a)) + ',' + f(cy + s * Math.sin(a)); } return d + 'Z'; };
  let grid = '', lit = '';
  for (let row = -1; row < H / (s * 1.5) + 1; row++) for (let col = -1; col < W / hw + 1; col++) {
    const cx = col * hw + (row % 2 ? hw / 2 : 0), cy = row * s * 1.5, d = hexPath(cx, cy);
    grid += d;
    if (r() < 0.05) lit += `<path d="${d}" fill="${r() < 0.5 ? '#22d3ee' : '#6366f1'}" opacity="${f(0.15 + r() * 0.35)}"/>`;
  }
  return svg(
    `<rect width="${W}" height="${H}" fill="url(#bg)"/>${lit}<path d="${grid}" fill="none" stroke="#38bdf8" stroke-width="1.4" opacity=".16"/>
     <g filter="url(#b30)" opacity=".9">${lit}</g><rect width="${W}" height="${H}" fill="url(#vig)"/>`,
    `<radialGradient id="bg" cx=".3" cy=".3" r="1"><stop offset="0" stop-color="#0c1a33"/><stop offset="1" stop-color="#03060d"/></radialGradient>
     <radialGradient id="vig" r=".8"><stop offset=".5" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".75"/></radialGradient>${blur('b30', 26)}`);
})();

// 9. Carbon fiber with red light streaks.
walls.carbon = (() => svg(
  `<rect width="${W}" height="${H}" fill="url(#cf)"/><rect width="${W}" height="${H}" fill="url(#shade)"/>
   <g filter="url(#b)"><path d="M-100,820 C500,600 1100,760 2100,380" stroke="#ef4444" stroke-width="30" fill="none" opacity=".55"/><path d="M-100,900 C600,700 1200,840 2100,470" stroke="#f97316" stroke-width="14" fill="none" opacity=".45"/></g>
   <path d="M-100,820 C500,600 1100,760 2100,380" stroke="#fecaca" stroke-width="2.5" fill="none" opacity=".8"/>`,
  `<pattern id="cf" width="16" height="16" patternUnits="userSpaceOnUse"><rect width="16" height="16" fill="#0d0d0f"/><rect width="8" height="8" fill="#1a1a1e"/><rect x="8" y="8" width="8" height="8" fill="#1a1a1e"/><rect width="8" height="2" fill="#26262b"/><rect x="8" y="8" width="2" height="8" fill="#26262b"/></pattern>
   <radialGradient id="shade" cx=".3" cy=".2" r="1.1"><stop offset="0" stop-color="#fff" stop-opacity=".06"/><stop offset=".7" stop-color="#000" stop-opacity=".45"/><stop offset="1" stop-color="#000" stop-opacity=".8"/></radialGradient>${blur('b', 26)}`))();

// 10. Digital rain.
walls.matrix = (() => {
  const r = rng(1010);
  const chars = 'アイウエオカキクケコサシスセソタチツテトナニヌネノ0123456789ZXCVBNM*+=:';
  let cols = '';
  for (let x = 12; x < W; x += 30) {
    const len = 8 + Math.floor(r() * 26), start = -200 + r() * 700, size = 22;
    let t = '';
    for (let i = 0; i < len; i++) {
      const head = i === len - 1;
      t += `<tspan x="${x}" y="${f(start + i * size * 1.15)}" fill="${head ? '#d1ffe0' : '#22c55e'}" opacity="${f(head ? 1 : 0.15 + (i / len) * 0.75)}">${chars[Math.floor(r() * chars.length)]}</tspan>`;
    }
    cols += `<text font-family="monospace" font-size="${size}" font-weight="700">${t}</text>`;
  }
  return svg(`<rect width="${W}" height="${H}" fill="#010703"/><g id="rain">${cols}</g><use href="#rain" filter="url(#g)" opacity=".6"/><rect width="${W}" height="${H}" fill="url(#vig)"/>`,
    `<radialGradient id="vig" r=".8"><stop offset=".45" stop-color="#000" stop-opacity="0"/><stop offset="1" stop-color="#000" stop-opacity=".8"/></radialGradient>${blur('g', 4)}`);
})();

const list = [];
for (const [id, s] of Object.entries(walls)) { fs.writeFileSync(path.join(OUT, id + '.svg'), s); list.push(id); console.log(id.padEnd(10), (s.length / 1024).toFixed(1) + ' KB'); }
