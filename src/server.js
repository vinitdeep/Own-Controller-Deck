// HTTP static server + WebSocket hub.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.flac': 'audio/flac', '.opus': 'audio/ogg', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.woff2': 'font/woff2',
};

const isLocal = (addr) => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

function createServer({ routes, getToken, onMessage, onConnect, onDisconnect }) {
  const clients = new Set();
  let nextId = 1;

  function serveFile(req, res, file, cache) {
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
      const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
      const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': cache ? 'public, max-age=86400' : 'no-cache' };
      // Byte ranges: video players ask for pieces of the file (needed to stream and loop).
      const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
      if (m && (m[1] || m[2])) {
        let start = m[1] ? +m[1] : Math.max(0, st.size - +m[2]);
        let end = m[1] && m[2] ? Math.min(+m[2], st.size - 1) : st.size - 1;
        if (start >= st.size || start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + st.size }); res.end(); return; }
        res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
        if (req.method === 'HEAD') { res.end(); return; }
        fs.createReadStream(file, { start, end }).pipe(res);
        return;
      }
      res.writeHead(200, { ...head, 'Content-Length': st.size });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(file).pipe(res);
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    let p = decodeURIComponent(url.pathname);
    const local = isLocal(req.socket.remoteAddress);
    if (p === '/') p = '/p/index.html';
    if (p === '/manifest.webmanifest') p = '/p/manifest.webmanifest';
    if (p === '/sw.js') p = '/p/sw.js';
    for (const r of routes) {
      if (!p.startsWith(r.prefix)) continue;
      if (r.localOnly && !local) { res.writeHead(403); res.end('Forbidden'); return; }
      if (r.handler) return r.handler(req, res, url);
      const rel = p.slice(r.prefix.length) || 'index.html';
      const file = path.normalize(path.join(r.dir, rel));
      if (!file.startsWith(path.normalize(r.dir))) { res.writeHead(403); res.end(); return; }
      return serveFile(req, res, file, r.cache);
    }
    res.writeHead(404); res.end('Not found');
  });

  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024 * 1024 });

  wss.on('connection', (ws, req) => {
    const c = {
      id: nextId++, ws, role: null, authed: false,
      local: isLocal(req.socket.remoteAddress), ip: req.socket.remoteAddress,
      subs: {}, info: {},
    };
    clients.add(c);
    ws.on('message', (data, isBinary) => {
      if (isBinary) { if (c.authed) onMessage(c, null, data); return; }
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.t === 'hello') {
        const role = ['phone', 'preview', 'capture'].includes(msg.role) ? msg.role : 'phone';
        if ((role === 'capture' || role === 'preview') && !c.local) { ws.close(); return; }
        c.role = role;
        c.info = msg.info || {};
        c.authed = c.local || (msg.token && msg.token === getToken());
        if (!c.authed) { send(c, { t: 'auth', ok: false }); setTimeout(() => ws.close(), 500); return; }
        send(c, { t: 'auth', ok: true, via: c.local ? 'usb' : 'wifi' });
        onConnect(c);
        return;
      }
      if (!c.authed) return;
      onMessage(c, msg);
    });
    ws.on('close', () => { clients.delete(c); if (c.authed) onDisconnect(c); });
    ws.on('error', () => {});
  });

  // Keep connections alive through NAT/Wi-Fi power saving.
  setInterval(() => { for (const c of clients) { try { c.ws.ping(); } catch {} } }, 15000);

  function send(c, msg) {
    if (c.ws.readyState === 1) c.ws.send(JSON.stringify(msg));
  }

  function broadcast(msg, filter = () => true) {
    const s = JSON.stringify(msg);
    for (const c of clients) if (c.authed && c.ws.readyState === 1 && filter(c)) c.ws.send(s);
  }

  function sendBinary(buf, filter, maxBuffered = 512 * 1024) {
    for (const c of clients) {
      if (!c.authed || c.ws.readyState !== 1 || !filter(c)) continue;
      if (c.ws.bufferedAmount > maxBuffered) continue; // slow client: drop this chunk
      c.ws.send(buf, { binary: true });
    }
  }

  function listen(port) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '0.0.0.0', () => resolve(port));
    });
  }

  return { listen, send, broadcast, sendBinary, clients, close: () => server.close() };
}

module.exports = { createServer, isLocal };
