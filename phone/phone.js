/* PhoneDeck — phone surface. Plain JS, no build step. */
(() => {
  'use strict';
  const $ = (s, el = document) => el.querySelector(s);
  const params = new URLSearchParams(location.search);
  const PREVIEW = params.has('preview');
  if (PREVIEW) document.body.classList.add('preview');

  // ---------- token (Wi-Fi access key from the QR code) ----------
  if (params.get('k')) {
    localStorage.setItem('pd_token', params.get('k'));
    history.replaceState(null, '', location.pathname);
  }

  const S = {
    config: null, hw: null, weather: null, np: null, npThumb: null, npAt: 0, obs: {}, vol: null,
    slides: [], cur: 0, locked: false, lastTouch: 0, lastSwitch: Date.now(),
    ws: null, connected: false, authFailed: false, reqId: 1,
    selected: null, folder: null, testMode: false,
    toggles: {}, scenes: {}, fg: null, autoBack: null,
    cpuHist: [], gpuHist: [], netHist: [],
    speakerOn: !PREVIEW && localStorage.getItem('pd_speaker') === '1',
  };

  // ---------- small helpers ----------
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'html') el.innerHTML = v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }
  const ic = (name, extra = '') => h('span', { class: 'ic ' + extra, style: { '--m': 'url(/lucide/' + name + '.svg)' } });
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const pad2 = (n) => String(n).padStart(2, '0');
  const fmtTime = (s) => { s = Math.max(0, Math.floor(s || 0)); const m = Math.floor(s / 60); return (m >= 60 ? Math.floor(m / 60) + ':' + pad2(m % 60) : m) + ':' + pad2(s % 60); };
  const fmtBytes = (b, dec = 1) => { if (!b) return '0 B'; const u = ['B', 'KB', 'MB', 'GB', 'TB']; const i = Math.min(4, Math.floor(Math.log(b) / Math.log(1024))); return (b / Math.pow(1024, i)).toFixed(i < 2 ? 0 : dec) + ' ' + u[i]; };
  const fmtRate = (b) => fmtBytes(b) + '/s';
  const look = () => (S.config && S.config.look) || {};
  const is24 = () => !!look().clock24;

  function hexToRgb(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  function shade(rgb, f) { return rgb.map((c) => Math.round(f > 0 ? c + (255 - c) * f : c * (1 + f))); }
  const rgbStr = (c) => 'rgb(' + c.join(',') + ')';
  function lum(rgb) { const [r, g, b] = rgb.map((c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; }

  // ---------- toast ----------
  let toastTimer = null;
  function toast(msg, err = false, icon) {
    const t = $('#toast');
    t.replaceChildren(ic(icon || (err ? 'circle-alert' : 'check')), h('span', null, msg));
    t.className = 'show' + (err ? ' err' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.className = err ? 'err' : ''; }, err ? 3200 : 1800);
  }

  // ---------- connection ----------
  let retry = 0;
  function connect() {
    const ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.binaryType = 'arraybuffer';
    S.ws = ws;
    ws.onopen = () => {
      retry = 0;
      ws.send(JSON.stringify({
        t: 'hello', role: PREVIEW ? 'preview' : 'phone', token: localStorage.getItem('pd_token') || '',
        info: { w: screen.width, h: screen.height, dpr: devicePixelRatio, ua: navigator.userAgent, standalone: matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches },
      }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return onBinary(e.data);
      const m = JSON.parse(e.data);
      switch (m.t) {
        case 'auth':
          if (!m.ok) { S.authFailed = true; showOverlay('auth'); }
          else { S.authFailed = false; S.connected = true; S.via = m.via; clearTimeout(S.lostTimer); pcAsleep(false); hideOverlay(); sendSubs(); updateHud(); }
          break;
        case 'config': onConfig(m.data); break;
        case 'hw': onHw(m.data); break;
        case 'weather': S.weather = m.data; updateWidgets('weather'); break;
        case 'np': onNp(m.data); break;
        case 'vol': S.vol = m.data; updateWidgets('vol'); refreshStates(); break;
        case 'obs': S.obs = m.data || {}; refreshStates(); break;
        case 'result': onResult(m); break;
        case 'server': S.server = m.data; break;
        case 'pc': m.state === 'off' ? pcAsleep(true) : pcAsleep(false); break;
        case 'toggles': { const before = S.toggles; S.toggles = m.data || {}; for (const id of new Set([...Object.keys(before), ...Object.keys(S.toggles)])) if (!!before[id] !== !!S.toggles[id]) redrawTile(id); break; }
        case 'scenes': S.scenes = m.data || {}; refreshStates(); break;
        case 'fg': onForeground(m.exe); break;
        case 'stopsounds': stopPhoneSounds(); break;
      }
    };
    ws.onclose = () => {
      const was = S.connected;
      S.connected = false;
      updateHud();
      if (!S.authFailed) showOverlay('connecting');
      // PC gone for a while (shut down, crashed, cable out): stop holding the screen on.
      if (was) { clearTimeout(S.lostTimer); S.lostTimer = setTimeout(() => { if (!S.connected) pcAsleep(true); }, 20000); }
      setTimeout(connect, Math.min(5000, 600 + retry++ * 700));
    };
  }
  const send = (o) => { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(o)); };

  function showOverlay(kind) {
    const o = $('#overlay');
    if (PREVIEW) { o.hidden = true; return; }
    const delay = kind === 'connecting' && S.config ? 1200 : 0; // avoid flashing on quick reconnects
    clearTimeout(showOverlay.t);
    showOverlay.t = setTimeout(() => {
      if (S.connected && kind === 'connecting') return;
      o.replaceChildren(h('div', null,
        h('div', { class: 'logo' }, ic(kind === 'auth' ? 'qr-code' : 'smartphone')),
        kind === 'auth'
          ? [h('h2', null, 'Scan the QR code'), h('p', null, 'Open PhoneDeck on your PC → Connect, then scan the Wi-Fi QR code with this phone\'s camera. Or plug in with USB.')]
          : [h('h2', null, 'Connecting to your PC…'), h('p', null, 'Make sure PhoneDeck is running on your computer. Over USB this happens automatically; over Wi-Fi keep both on the same network.'), h('div', { class: 'spinner' })],
      ));
      o.hidden = false;
    }, delay);
  }
  function hideOverlay() { clearTimeout(showOverlay.t); $('#overlay').hidden = true; }

  // ---------- config & layout ----------
  function gridDims() {
    const L = look();
    let cols = clamp(L.columns || 5, 1, 10), rows = clamp(L.rows || 3, 1, 8);
    if (L.portraitSwap !== false && innerHeight > innerWidth * 1.05 && cols > rows) [cols, rows] = [rows, cols];
    return { cols, rows };
  }

  function applyLook() {
    const L = look();
    const app = $('#app');
    app.className = 'theme-' + (L.theme || 'midnight') + ' shape-' + (L.shape || 'rounded') + (L.showLabels === false ? ' nolabels' : '') + (L.wallpaper ? ' has-wall' : '');
    app.style.setProperty('--gap', (L.gap ?? 10) + 'px');
    // Wallpaper: how much of it shows, how dark it is, blur, and the backing behind buttons.
    app.style.setProperty('--wall-op', String(L.wallOpacity ?? 1));
    app.style.setProperty('--wall-dim', String(L.wallDim ?? 0.55));
    app.style.setProperty('--wall-blur', (L.wallBlur ?? 0) + 'px');
    app.style.setProperty('--tile-back', String(L.tileBack ?? 0.4));
    const wall = $('#wall');
    const isVideo = /\.(mp4|webm|m4v|mov)$/i.test(L.wallpaper || '');
    let vid = wall.querySelector('video');
    if (isVideo) {
      wall.style.backgroundImage = L.wallPoster ? 'url("' + L.wallPoster + '")' : '';
      if (!vid || vid.getAttribute('src') !== L.wallpaper) {
        if (vid) vid.remove();
        vid = h('video', { src: L.wallpaper, muted: true, loop: true, autoplay: true, playsinline: true, preload: 'auto', 'aria-hidden': 'true' });
        vid.muted = true; vid.defaultMuted = true;
        wall.append(vid);
        vid.play().catch(() => {});
      }
    } else {
      if (vid) vid.remove();
      wall.style.backgroundImage = L.wallpaper ? 'url("' + L.wallpaper + '")' : '';
    }
    wall.classList.toggle('on', !!L.wallpaper);
    const meta = document.querySelector('meta[name=theme-color]');
    if (meta) meta.content = L.theme === 'paper' ? '#eef2f7' : '#070a14';
  }

  function sizeVars(el, cols, rows) {
    const L = look();
    const W = innerWidth, H = innerHeight;
    const pad = 14, gap = L.gap ?? 10;
    const cw = (W - pad * 2 - gap * (cols - 1)) / cols;
    const ch = (H - pad * 2 - 12 - gap * (rows - 1)) / rows;
    const sq = Math.min(cw, ch);
    const labels = L.showLabels !== false;
    const iconBase = (L.shape === 'circle' || L.shape === 'squircle' ? sq : Math.min(cw, ch * (labels ? 0.95 : 1.1))) * (labels ? 0.4 : 0.5);
    el.style.setProperty('--sq', sq + 'px');
    el.style.setProperty('--icon', Math.round(iconBase * (L.iconSize || 1)) + 'px');
    el.style.setProperty('--lbl', clamp(Math.round(sq * 0.115), 10, 16) + 'px');
  }

  function onConfig(cfg) {
    const prevId = S.slides[S.cur] && S.slides[S.cur].key;
    S.config = cfg;
    applyLook();
    render(prevId);
  }

  // ---------- slides ----------
  function render(keepKey) {
    if (!S.config) return;
    for (const s of S.slides) s.destroy && s.destroy();
    const pages = $('#pages');
    pages.replaceChildren();
    S.slides = [];
    const { cols, rows } = gridDims();
    for (const page of S.config.pages) {
      if (page.type === 'deck') {
        const per = cols * rows;
        const btns = page.buttons || [];
        let last = -1;
        btns.forEach((b, i) => { if (b) last = i; });
        const need = PREVIEW ? last + 2 : last + 1;
        const n = Math.max(1, Math.ceil(need / per));
        for (let k = 0; k < n; k++) S.slides.push(deckSlide(page, k, cols, rows, per));
      } else {
        const make = WIDGETS[page.type];
        if (make) S.slides.push(widgetSlide(page, make));
      }
    }
    for (const s of S.slides) pages.append(s.el);
    const dots = $('#dots');
    dots.replaceChildren(...S.slides.map(() => h('i')));
    let idx = keepKey ? S.slides.findIndex((s) => s.key === keepKey) : 0;
    if (idx < 0 && keepKey) idx = S.slides.findIndex((s) => s.key.split(':')[0] === keepKey.split(':')[0]);
    S.cur = -1;
    goTo(Math.max(0, idx), false);
    if (S.folder) openFolder(S.folder, true);
    updateWidgets('all');
    refreshStates();
  }

  function deckSlide(page, k, cols, rows, per) {
    const el = h('section', { class: 'slide deck', 'data-page': page.id });
    const grid = h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(' + cols + ',1fr)', gridTemplateRows: 'repeat(' + rows + ',1fr)' } });
    sizeVars(el, cols, rows);
    for (let i = 0; i < per; i++) {
      const idx = k * per + i;
      const b = (page.buttons || [])[idx];
      grid.append(cellFor(b, { pageId: page.id, index: idx }));
    }
    el.append(grid);
    return { el, key: page.id + ':' + k, page, deck: true };
  }

  function cellFor(b, where) {
    const cell = h('div', { class: 'cell' + (b ? '' : ' empty'), 'data-index': where.index, 'data-page': where.pageId || '', 'data-folder': where.folderId || '' });
    if (!b) {
      if (PREVIEW) {
        cell.addEventListener('click', () => post({ type: 'add', pageId: where.pageId, folderId: where.folderId, index: where.index }));
        dropTarget(cell, where);
      }
      return cell;
    }
    const tile = tileFor(b);
    cell.append(tile);
    if (PREVIEW) {
      tile.draggable = true;
      tile.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', JSON.stringify(where)); e.dataTransfer.effectAllowed = 'move'; });
      dropTarget(cell, where);
    }
    return cell;
  }

  function dropTarget(cell, where) {
    cell.addEventListener('dragover', (e) => { e.preventDefault(); cell.classList.add('drop'); });
    cell.addEventListener('dragleave', () => cell.classList.remove('drop'));
    cell.addEventListener('drop', (e) => {
      e.preventDefault(); cell.classList.remove('drop');
      try {
        const from = JSON.parse(e.dataTransfer.getData('text/plain'));
        if (from.index === where.index && from.pageId === where.pageId && from.folderId === where.folderId) return;
        post({ type: 'move', from, to: where });
      } catch {}
    });
  }

  // A toggle button shows its second look (label, icon, colour) while it is on.
  function looksOf(b) {
    if (!b.toggle || !S.toggles[b.id]) return b;
    const t = b.toggle;
    return { ...b, label: t.label || b.label, icon: t.icon && t.icon.value ? t.icon : b.icon, color: t.color || b.color };
  }
  function redrawTile(id) {
    document.querySelectorAll('.tile[data-id="' + id + '"]').forEach((old) => { const b = old._btn; if (b) old.replaceWith(tileFor(b)); });
    refreshStates();
  }
  function tileFor(b0) {
    const b = looksOf(b0);
    const t = h('button', { class: 'tile', 'data-id': b.id, 'aria-label': b.label || 'Button' });
    const rgb = hexToRgb(b.color);
    if (rgb) {
      t.classList.add('colored');
      t.style.setProperty('--c', b.color);
      t.style.setProperty('--c-grad', 'linear-gradient(160deg,' + rgbStr(shade(rgb, 0.12)) + ',' + rgbStr(shade(rgb, -0.22)) + ')');
      t.style.setProperty('--c-fg', b.textColor || (lum(rgb) > 0.55 ? '#0b1020' : '#ffffff'));
      t.style.setProperty('--c-neon', rgbStr(shade(rgb, 0.35)));
    } else if (b.textColor) t.style.color = b.textColor;
    const icon = b.icon || {};
    const box = h('span', { class: 'ico' });
    if (icon.kind === 'lucide' && icon.value) box.append(ic(icon.value));
    else if (icon.kind === 'emoji' && icon.value) box.append(h('span', { class: 'emo' }, icon.value));
    else if ((icon.kind === 'image' || icon.kind === 'app') && icon.value) box.append(h('img', { src: icon.value, alt: '', draggable: 'false' }));
    if (box.childNodes.length) t.append(box);
    if (b.label) t.append(h('span', { class: 'lbl' }, b.label));
    if (!box.childNodes.length && b.label) t.querySelector('.lbl').style.cssText = 'white-space:normal;font-size:calc(var(--lbl) * 1.25)';
    t.append(h('span', { class: 'state-dot' }));
    if (b.action && b.action.type === 'folder') { t.classList.add('folder'); t.append(h('span', { class: 'badge' }, ic('chevrons-right'))); }
    if (b.action && LIVE_TILES[b.action.type]) { t.classList.add('livetile'); t.append(h('span', { class: 'val', 'data-live': b.id })); }
    if (b0.toggle && S.toggles[b0.id]) t.classList.add('toggled');
    if (PREVIEW && S.selected === b.id) t.classList.add('selected');
    t._btn = b0;
    if (b.action && LIVE_TILES[b.action.type]) setTimeout(() => updateLive(t), 0);
    return t;
  }

  function widgetSlide(page, make) {
    const el = h('section', { class: 'slide widget', 'data-page': page.id });
    const w = make(page, el) || {};
    return { el, key: page.id + ':0', page, deck: false, ...w };
  }

  // ---------- navigation ----------
  function goTo(i, smooth = true, fade = false) {
    const n = S.slides.length;
    if (!n) return;
    i = ((i % n) + n) % n;
    const pages = $('#pages');
    const doScroll = () => pages.scrollTo({ left: i * pages.clientWidth, behavior: smooth && !fade ? 'smooth' : 'auto' });
    if (fade) {
      pages.classList.add('fade');
      setTimeout(() => { doScroll(); setCurrent(i); pages.classList.remove('fade'); }, 280);
    } else { doScroll(); setCurrent(i); }
  }

  function setCurrent(i) {
    if (i === S.cur) return;
    const prev = S.slides[S.cur];
    S.cur = i;
    S.lastSwitch = Date.now();
    [...$('#dots').children].forEach((d, k) => d.classList.toggle('on', k === i));
    if (prev && prev.hide) prev.hide();
    const s = S.slides[i];
    if (s && s.show) s.show();
    sendSubs();
    if (PREVIEW && s) post({ type: 'page', pageId: s.page.id });
  }

  let scrollT = null;
  $('#pages').addEventListener('scroll', () => {
    clearTimeout(scrollT);
    scrollT = setTimeout(() => {
      const p = $('#pages');
      setCurrent(Math.round(p.scrollLeft / Math.max(1, p.clientWidth)));
    }, 80);
  }, { passive: true });

  // ---------- auto-slide + tap-to-lock ----------
  setInterval(() => {
    const R = S.config && S.config.rotate;
    if (!R || !R.enabled || S.locked || PREVIEW || S.folder || S.slides.length < 2) return;
    const now = Date.now();
    if (now - S.lastTouch < (R.resumeAfter || 20) * 1000) return;
    if (now - S.lastSwitch < (R.seconds || 8) * 1000) return;
    // skip pages excluded from rotation
    for (let step = 1; step <= S.slides.length; step++) {
      const j = (S.cur + step) % S.slides.length;
      if (S.slides[j].page.rotate !== false) { goTo(j, true, R.transition === 'fade'); break; }
    }
  }, 500);

  // ---------- touch handling for tiles ----------
  let press = null;
  document.addEventListener('pointerdown', (e) => {
    S.lastTouch = Date.now();
    // Speaker on/off buttons handle the tap themselves; resuming here first would
    // make the same tap switch the speaker on and straight back off.
    if (!e.target.closest('[data-spk]')) resumeAudioIfNeeded();
    const t = e.target.closest('.tile');
    if (!t) { press = { x: e.clientX, y: e.clientY, bg: true, target: e.target }; return; }
    press = { t, x: e.clientX, y: e.clientY };
    t.classList.add('pressed');
    if (!PREVIEW && navigator.vibrate) navigator.vibrate(12);
    // Press and hold: its own action (or "reset" on timer / stopwatch / counter tiles).
    const b = t._btn;
    if (b && (!PREVIEW || S.testMode) && (b.hold || (b.action && LIVE_TILES[b.action.type]))) {
      const p = press;
      p.holdT = setTimeout(() => {
        if (press !== p) return;
        p.held = true;
        t.classList.remove('pressed');
        if (navigator.vibrate) navigator.vibrate([10, 30, 30]);
        trigger(t, 'hold');
      }, HOLD_MS);
    }
  }, { passive: true });
  const HOLD_MS = 550;
  document.addEventListener('pointermove', (e) => {
    if (press && press.t && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) { clearTimeout(press.holdT); press.t.classList.remove('pressed'); press = null; }
  }, { passive: true });
  document.addEventListener('pointercancel', () => { if (press && press.t) { clearTimeout(press.holdT); press.t.classList.remove('pressed'); } press = null; });
  document.addEventListener('pointerup', (e) => {
    if (!press) return;
    const p = press; press = null;
    if (p.bg) {
      // Tap on a widget page = lock / unlock auto-slide
      if (Math.hypot(e.clientX - p.x, e.clientY - p.y) > 12) return;
      if (p.target.closest('button, input, .tile, #hud, #fsPill, #confirm')) return;
      const s = S.slides[S.cur];
      if (!PREVIEW && s && !s.deck && S.config.rotate && S.config.rotate.enabled) {
        S.locked = !S.locked;
        toast(S.locked ? 'Locked on this page' : 'Auto-slide resumed', false, S.locked ? 'lock' : 'lock-open');
        updateHud();
      }
      return;
    }
    p.t.classList.remove('pressed');
    clearTimeout(p.holdT);
    if (p.held) return;
    if (!(p.t.contains(document.elementFromPoint(e.clientX, e.clientY)) || e.pointerType !== 'touch')) return;
    // Double press: wait a moment for a second tap before running the normal tap.
    const b = p.t._btn;
    if (b && b.double && (!PREVIEW || S.testMode)) {
      if (pendingTap && pendingTap.t._btn === b) { clearTimeout(pendingTap.timer); pendingTap = null; trigger(p.t, 'double'); return; }
      if (pendingTap) { clearTimeout(pendingTap.timer); trigger(pendingTap.t); }
      const pt = { t: p.t };
      pt.timer = setTimeout(() => { if (pendingTap === pt) { pendingTap = null; trigger(pt.t); } }, DOUBLE_MS);
      pendingTap = pt;
      return;
    }
    trigger(p.t);
  });
  let pendingTap = null;
  const DOUBLE_MS = 280;

  const CONFIRM = { shutdown: 'Shut down your PC?', restart: 'Restart your PC?', signout: 'Sign out of Windows?', sleep: 'Put your PC to sleep?' };
  function actionFor(b, which) {
    if (which === 'hold') return b.hold || null;
    if (which === 'double') return b.double || null;
    if (b.toggle && S.toggles[b.id] && b.toggle.action) return b.toggle.action;
    return b.action || null;
  }
  function trigger(t, which = 'tap') {
    const b = t._btn;
    if (t.classList.contains('back')) { closeFolder(); return; }
    if (!b) return;
    if (PREVIEW && !S.testMode) {
      post({ type: 'select', id: b.id });
      if (b.action && b.action.type === 'folder' && t.classList.contains('selected')) openFolder(b.id);
      return;
    }
    const a = actionFor(b, which);
    // Timer / stopwatch / counter tiles: hold = reset unless the button has its own hold action.
    if (!a && which === 'hold' && b.action && LIVE_TILES[b.action.type]) { liveReset(b); updateLive(t); return; }
    if (!a) return;
    if (runLocal(t, b, a, which)) return;
    if (a.type === 'system' && CONFIRM[a.cmd]) { confirmBox(CONFIRM[a.cmd], b.label || 'Confirm', () => fire(t, b, which)); return; }
    fire(t, b, which);
  }
  // Actions the phone does by itself. Returns true when handled.
  function runLocal(t, b, a, which) {
    const flip = () => { if (which === 'tap' && b.toggle) send({ t: 'toggle', id: b.id, on: !S.toggles[b.id] }); };
    if (a.type === 'folder') { if (b.action === a) openFolder(b.id); else toast('Folders open from a normal tap', true); return true; }
    if (a.type === 'page') {
      let i;
      if (a.pageId === '__next' || a.pageId === '__prev') {
        const d = a.pageId === '__next' ? 1 : -1;
        const curPage = S.slides[S.cur] && S.slides[S.cur].page.id;
        // jump page by page (a page with several screens counts once)
        i = S.cur;
        for (let k = 0; k < S.slides.length; k++) { i = (i + d + S.slides.length) % S.slides.length; if (S.slides[i].page.id !== curPage) break; }
        if (d < 0) { const pid = S.slides[i].page.id; while (i > 0 && S.slides[i - 1].page.id === pid) i--; }
      } else i = S.slides.findIndex((s) => s.page.id === a.pageId);
      if (i >= 0) { closeFolder(); S.autoBack = null; goTo(i); } else toast('That page no longer exists', true);
      flip(); return true;
    }
    if (LIVE_TILES[a.type]) { liveTap(b, a); updateLive(t); flip(); return true; }
    if (a.type === 'sound' && a.on === 'phone') { playPhoneSound(a); flip(); return true; }
    return false;
  }

  const inflight = new Map();
  function fire(t, b, which = 'tap') {
    const req = S.reqId++;
    const busyT = setTimeout(() => t.classList.add('busy'), 300);
    inflight.set(req, { t, busyT });
    send({ t: 'press', id: b.id, req, which });
    if (!S.connected) { clearTimeout(busyT); toast('Not connected to the PC', true, 'wifi-off'); }
  }
  function onResult(m) {
    const f = inflight.get(m.req);
    if (!f) return;
    inflight.delete(m.req);
    clearTimeout(f.busyT);
    const t = f.t;
    t.classList.remove('busy', 'ok', 'err');
    void t.offsetWidth;
    if (m.ok) { t.classList.add('ok'); if (m.note) toast(m.note, false, 'check'); }
    else { t.classList.add('err'); toast(m.error || 'That didn\'t work', true); if (navigator.vibrate) navigator.vibrate([20, 40, 20]); }
    setTimeout(() => t.classList.remove('ok', 'err'), 700);
  }

  function confirmBox(text, title, yes) {
    const c = $('#confirm');
    c.replaceChildren(h('div', { class: 'box' },
      h('h3', null, title), h('p', null, text),
      h('div', { class: 'row' },
        h('button', { onclick: () => { c.hidden = true; } }, 'Cancel'),
        h('button', { class: 'danger', onclick: () => { c.hidden = true; yes(); } }, 'Yes'))));
    c.hidden = false;
  }

  // ---------- toggle state (OBS live, mute) ----------
  function stateOf(a) {
    if (!a) return null;
    const o = S.obs || {};
    if (a.type === 'obs') {
      switch (a.cmd) {
        case 'scene': return { on: o.scene === a.target };
        case 'stream': return { on: !!o.streaming, live: true };
        case 'record': return { on: !!o.recording, live: true };
        case 'pause': return { on: !!o.recordPaused };
        case 'virtualcam': return { on: !!o.virtualcam };
        case 'mute': return { on: !!(o.mutes && o.mutes[a.target]), live: true };
      }
    }
    if (a.type === 'media' && a.cmd === 'mute') return { on: !!(S.vol && S.vol.muted), live: true };
    if (a.type === 'media' && a.cmd === 'micmute') return { on: !!(S.vol && S.vol.mic), live: true };
    if (a.type === 'scene') { const sc = S.scenes[a.sceneId] || {}; return { on: !!sc.active, running: !!sc.running }; }
    if (a.type === 'stopwatch' || a.type === 'timer') { const v = liveGet(a.type)[a._id]; return { on: !!(v && v.running) }; }
    return null;
  }
  function refreshStates() {
    document.querySelectorAll('.tile').forEach((t) => {
      const b = t._btn;
      const a = b && b.action ? (LIVE_TILES[b.action.type] ? { ...b.action, _id: b.id } : actionFor(b, 'tap')) : null;
      const st = b && stateOf(a);
      t.classList.toggle('active', !!(st && st.on));
      t.classList.toggle('live', !!(st && st.on && st.live));
      t.classList.toggle('running', !!(st && st.running));
    });
  }

  // ---------- timer / stopwatch / counter tiles (they run on the phone) ----------
  const LIVE_TILES = { counter: 1, stopwatch: 1, timer: 1 };
  const liveStore = {};
  function liveGet(kind) {
    if (!liveStore[kind]) { try { liveStore[kind] = JSON.parse(localStorage.getItem('pd_' + kind) || '{}'); } catch { liveStore[kind] = {}; } }
    return liveStore[kind];
  }
  function liveSave(kind) { try { localStorage.setItem('pd_' + kind, JSON.stringify(liveStore[kind] || {})); } catch {} }
  const fmtDur = (ms, tenths) => {
    ms = Math.max(0, ms);
    const t = Math.floor(ms / 1000), hh = Math.floor(t / 3600), mm = Math.floor(t / 60) % 60, ss = t % 60;
    const base = (hh ? hh + ':' + String(mm).padStart(2, '0') : String(mm)) + ':' + String(ss).padStart(2, '0');
    return tenths && !hh ? base + '.' + Math.floor((ms % 1000) / 100) : base;
  };
  function timerTotal(a) { return Math.max(1, Number(a.seconds) || 300) * 1000; }
  function liveText(b) {
    const a = b.action, id = b.id;
    if (a.type === 'counter') { const v = liveGet('counter')[id]; return String(v == null ? Number(a.start) || 0 : v); }
    if (a.type === 'stopwatch') { const v = liveGet('stopwatch')[id] || {}; return fmtDur((v.acc || 0) + (v.running ? Date.now() - v.since : 0), true); }
    if (a.type === 'timer') {
      const v = liveGet('timer')[id];
      if (!v) return fmtDur(timerTotal(a));
      const left = v.running ? v.end - Date.now() : v.left;
      return left <= 0 ? 'Done' : fmtDur(left + 999);
    }
    return '';
  }
  function liveTap(b, a) {
    const id = b.id;
    if (a.type === 'counter') {
      const st = liveGet('counter');
      st[id] = (st[id] == null ? Number(a.start) || 0 : st[id]) + (Number(a.step) || 1);
      liveSave('counter');
    } else if (a.type === 'stopwatch') {
      const st = liveGet('stopwatch'); const v = st[id] || (st[id] = { acc: 0, running: false });
      if (v.running) { v.acc += Date.now() - v.since; v.running = false; } else { v.since = Date.now(); v.running = true; }
      liveSave('stopwatch');
    } else if (a.type === 'timer') {
      const st = liveGet('timer'); let v = st[id];
      if (!v || (!v.running && v.left <= 0)) v = st[id] = { left: timerTotal(a), running: false };
      if (v.running) { v.left = v.end - Date.now(); v.running = false; } else { v.end = Date.now() + v.left; v.running = true; v.rang = false; }
      liveSave('timer');
    }
    refreshStates();
  }
  function liveReset(b) {
    const k = b.action.type; const st = liveGet(k);
    delete st[b.id]; liveSave(k);
    toast((b.label || 'Tile') + ' reset', false, 'rotate-ccw');
    refreshStates();
  }
  function updateLive(t) {
    const b = t && t._btn;
    if (!b || !b.action || !LIVE_TILES[b.action.type]) return;
    const v = t.querySelector('.val');
    if (v) { const txt = liveText(b); if (v.textContent !== txt) v.textContent = txt; }
    if (b.action.type === 'timer') {
      const st = liveGet('timer')[b.id];
      const done = st && st.running && st.end <= Date.now();
      if (done && !st.rang) { st.rang = true; st.running = false; st.left = 0; liveSave('timer'); timerAlarm(b); refreshStates(); }
      t.classList.toggle('done', !!(st && !st.running && st.left <= 0));
    }
  }
  setInterval(() => { document.querySelectorAll('.tile.livetile').forEach(updateLive); }, 200);
  function timerAlarm(b) {
    toast((b.label || 'Timer') + ': time is up', false, 'alarm-clock');
    if (navigator.vibrate) navigator.vibrate([300, 150, 300, 150, 600]);
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      [0, 0.35, 0.7].forEach((at) => {
        const o = ctx.createOscillator(), g = ctx.createGain();
        o.frequency.value = 880; o.connect(g); g.connect(ctx.destination);
        g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
        g.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.28);
        o.start(ctx.currentTime + at); o.stop(ctx.currentTime + at + 0.3);
      });
      setTimeout(() => ctx.close(), 1500);
    } catch {}
  }

  // ---------- soundboard on the phone ----------
  const phoneSounds = new Set();
  function playPhoneSound(a) {
    const el = new Audio(a.file);
    el.volume = Math.max(0, Math.min(1, a.volume == null ? 1 : Number(a.volume)));
    phoneSounds.add(el);
    el.onended = el.onerror = () => phoneSounds.delete(el);
    el.play().catch(() => { phoneSounds.delete(el); toast('Tap once more to allow sound', true); });
  }
  function stopPhoneSounds() { for (const el of phoneSounds) { el.pause(); el.src = ''; } phoneSounds.clear(); }

  // ---------- smart pages: follow the program in front on the PC ----------
  function onForeground(exe) {
    S.fg = exe;
    if (PREVIEW || !S.config || !exe) return;
    const want = S.config.pages.find((p) => (p.autoApps || []).some((x) => String(x).toLowerCase() === exe));
    const cur = S.slides[S.cur];
    if (want) {
      if (cur && cur.page.id === want.id) return;
      const i = S.slides.findIndex((s) => s.page.id === want.id);
      if (i < 0) return;
      if (!S.autoBack && cur) S.autoBack = cur.key;
      closeFolder();
      goTo(i);
      toast(want.name || 'Page', false, 'app-window');
    } else if (S.autoBack) {
      const i = S.slides.findIndex((s) => s.key === S.autoBack);
      S.autoBack = null;
      if (i >= 0 && cur && (cur.page.autoApps || []).length) { closeFolder(); goTo(i); }
    }
  }

  // ---------- folders ----------
  function findBtn(id, list) {
    for (const b of list || []) {
      if (!b) continue;
      if (b.id === id) return b;
      if (b.action && b.action.type === 'folder') { const f = findBtn(id, b.action.buttons); if (f) return f; }
    }
    return null;
  }
  function findAny(id) { for (const p of S.config.pages) if (p.type === 'deck') { const b = findBtn(id, p.buttons); if (b) return b; } return null; }

  function openFolder(id, silent) {
    const fb = S.config && findAny(id);
    const box = $('#folder');
    if (!fb || !fb.action || fb.action.type !== 'folder') { closeFolder(); return; }
    S.folder = id;
    const { cols, rows } = gridDims();
    const per = cols * rows;
    const btns = fb.action.buttons || [];
    let last = -1; btns.forEach((b, i) => { if (b) last = i; });
    const slots = Math.max(per - 1, Math.ceil((last + 2 + (PREVIEW ? 1 : 0)) / per) * per - 1);
    const el = h('section', { class: 'slide deck' });
    const grid = h('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(' + cols + ',1fr)', gridAutoRows: 'calc((100% - ' + (rows - 1) + ' * var(--gap)) / ' + rows + ')', overflowY: 'auto' } });
    sizeVars(el, cols, rows);
    const back = h('button', { class: 'tile back', 'aria-label': 'Back' }, h('span', { class: 'ico' }, ic('arrow-left')), h('span', { class: 'lbl' }, fb.label || 'Back'));
    grid.append(h('div', { class: 'cell' }, back));
    for (let i = 0; i < slots; i++) grid.append(cellFor(btns[i], { pageId: null, folderId: id, index: i }));
    el.append(grid);
    box.replaceChildren(el);
    box.hidden = false;
    refreshStates();
    if (PREVIEW && !silent) post({ type: 'folder', id });
  }
  function closeFolder() {
    if (!S.folder) return;
    S.folder = null;
    $('#folder').hidden = true;
    $('#folder').replaceChildren();
    if (PREVIEW) post({ type: 'folder', id: null });
  }

  // ---------- live data ----------
  function onHw(d) {
    S.hw = d;
    const push = (arr, v) => { arr.push(v); if (arr.length > 60) arr.shift(); };
    push(S.cpuHist, d.cpu ? d.cpu.load : 0);
    push(S.gpuHist, d.gpu ? d.gpu.load || 0 : 0);
    push(S.netHist, d.net ? d.net.down : 0);
    updateWidgets('hw');
  }
  function onNp(d) {
    if ('thumb' in d) S.npThumb = d.thumb || null;
    S.np = d;
    S.npAt = performance.now();
    updateWidgets('np');
  }
  function npPos() {
    const n = S.np;
    if (!n || !n.active) return 0;
    let p = n.position || 0;
    if (n.status === 'Playing') p += (performance.now() - S.npAt) / 1000;
    return n.duration ? Math.min(p, n.duration) : p;
  }
  function updateWidgets(kind) { for (const s of S.slides) if (s.update) s.update(kind); }

  // ---------- binary streams ----------
  function onBinary(buf) {
    const type = new Uint8Array(buf, 0, 1)[0];
    if (type === 1) playPcm(buf);
    else if (type === 2) onMirrorFrame(buf);
    else if (type === 3) { S.spectrum = new Uint8Array(buf, 4); S.spectrumAt = performance.now(); }
  }

  function sendSubs() {
    const s = S.slides[S.cur];
    const t = s && s.page.type;
    send({ t: 'sub', speaker: S.speakerOn && !!sp.ctx, spectrum: t === 'visualizer' || t === 'speaker', mirror: t === 'mirror' });
  }

  // ---------- phone as PC speaker ----------
  const sp = { ctx: null, gain: null, next: 0, level: 0, analyser: null };
  function startSpeaker() {
    if (sp.ctx) return;
    try {
      sp.ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000, latencyHint: 'interactive' });
    } catch { sp.ctx = new (window.AudioContext || window.webkitAudioContext)(); }
    sp.gain = sp.ctx.createGain();
    sp.gain.gain.value = parseFloat(localStorage.getItem('pd_spkvol') || '1');
    sp.analyser = sp.ctx.createAnalyser();
    sp.analyser.fftSize = 256;
    sp.gain.connect(sp.analyser); sp.analyser.connect(sp.ctx.destination);
    sp.next = 0;
    sp.ctx.resume();
    S.speakerOn = true;
    localStorage.setItem('pd_speaker', '1');
    sendSubs(); updateHud(); updateWidgets('speaker');
  }
  function stopSpeaker() {
    if (sp.ctx) sp.ctx.close().catch(() => {});
    sp.ctx = null;
    S.speakerOn = false;
    localStorage.setItem('pd_speaker', '0');
    sendSubs(); updateHud(); updateWidgets('speaker');
  }
  function resumeAudioIfNeeded() {
    if (S.speakerOn && !sp.ctx && !PREVIEW) startSpeaker();
    else if (sp.ctx && sp.ctx.state === 'suspended') sp.ctx.resume();
  }
  function playPcm(buf) {
    if (!sp.ctx) return;
    const pcm = new Int16Array(buf, 4);
    const frames = pcm.length >> 1;
    const ab = sp.ctx.createBuffer(2, frames, 48000);
    const L = ab.getChannelData(0), R = ab.getChannelData(1);
    let peak = 0;
    for (let i = 0, j = 0; i < frames; i++, j += 2) {
      L[i] = pcm[j] / 32768; R[i] = pcm[j + 1] / 32768;
      const a = Math.abs(L[i]); if (a > peak) peak = a;
    }
    sp.level = Math.max(peak, sp.level * 0.85);
    const src = sp.ctx.createBufferSource();
    src.buffer = ab;
    src.connect(sp.gain);
    const lat = (S.config && S.config.speaker && S.config.speaker.latency) || 0.12;
    const now = sp.ctx.currentTime;
    if (sp.next < now + 0.015 || sp.next > now + lat + 0.3) { sp.next = now + lat; sp.resyncs = (sp.resyncs || 0) + 1; }
    sp.packets = (sp.packets || 0) + 1;
    src.start(sp.next);
    sp.next += ab.duration;
  }

  // Read-only diagnostics (DevTools console: pdDebug()).
  window.pdDebug = () => ({ connected: S.connected, via: S.via, speaker: S.speakerOn, ctx: sp.ctx && sp.ctx.state,
    sampleRate: sp.ctx && sp.ctx.sampleRate, packets: sp.packets || 0, resyncs: sp.resyncs || 0, level: +sp.level.toFixed(3),
    bufferedMs: sp.ctx ? Math.round((sp.next - sp.ctx.currentTime) * 1000) : null,
    outputLatencyMs: sp.ctx && sp.ctx.outputLatency != null ? Math.round(sp.ctx.outputLatency * 1000) : null });

  // ---------- screen mirror ----------
  let mirrorSink = null;
  function onMirrorFrame(buf) {
    if (!mirrorSink) return;
    const blob = new Blob([new Uint8Array(buf, 4)], { type: 'image/jpeg' });
    createImageBitmap(blob).then((bmp) => mirrorSink(bmp)).catch(() => {});
  }

  // ---------- HUD ----------
  function updateHud() {
    const hud = $('#hud');
    const R = S.config && S.config.rotate;
    hud.replaceChildren(...[
      S.locked && R && R.enabled ? h('span', { class: 'pill' }, ic('lock'), 'Locked') : null,
      S.speakerOn ? h('button', { class: 'pill', 'data-spk': '', onclick: () => (sp.ctx ? stopSpeaker() : startSpeaker()) }, ic(sp.ctx ? 'volume-2' : 'volume-x'), sp.ctx ? 'Speaker' : 'Tap to resume') : null,
      !PREVIEW && S.connected && S.via === 'wifi' ? h('span', { class: 'pill', title: 'Wi-Fi' }, ic('wifi')) : null,
    ].filter(Boolean));
  }

  // ---------- fullscreen + keep awake ----------
  const standalone = matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
  if (!PREVIEW && !standalone && document.documentElement.requestFullscreen) {
    const pill = $('#fsPill');
    pill.hidden = false;
    pill.replaceChildren(ic('maximize'), 'Tap for full screen');
    pill.addEventListener('click', async () => {
      try { await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); } catch {}
      pill.hidden = true;
      requestWake();
    });
    // Shown for a few seconds at start, again after leaving full screen, and again
    // whenever an empty spot is tapped while not full screen — so it is never lost.
    let pillTimer = null;
    const showPill = () => {
      if (document.fullscreenElement) return;
      pill.hidden = false; pill.style.transition = ''; pill.style.opacity = '';
      clearTimeout(pillTimer);
      pillTimer = setTimeout(() => { pill.style.transition = 'opacity .5s'; pill.style.opacity = '0'; pillTimer = setTimeout(() => { pill.hidden = true; pill.style.opacity = ''; }, 600); }, 7000);
    };
    document.addEventListener('fullscreenchange', () => { if (document.fullscreenElement) { clearTimeout(pillTimer); pill.hidden = true; } else showPill(); });
    document.addEventListener('pointerdown', (e) => { if (!document.fullscreenElement && !e.target.closest('button, input, .tile, #fsPill, #confirm, #hud')) showPill(); });
    showPill();
  }
  let wakeLock = null;
  async function requestWake() {
    if (PREVIEW || S.asleep) return;
    try { if ('wakeLock' in navigator) { wakeLock = await navigator.wakeLock.request('screen'); return; } } catch {}
    // Fallback for http (Wi-Fi) pages: a tiny looping muted video keeps the screen on.
    const v = $('#keepawake');
    if (v && v.paused) v.play().catch(() => {});
  }
  // PC is off: let the phone's normal screen timeout work again and show pure black
  // (the AMOLED panel is dark). The PC turns the screen off itself over USB; this
  // covers Wi-Fi phones and the PC vanishing without warning.
  function pcAsleep(on) {
    if (PREVIEW) return;
    const sl = S.config && S.config.adb && S.config.adb.sleepWithPc === false ? false : on;
    if (!!S.asleep === sl) return;
    S.asleep = sl;
    const el = $('#pcsleep');
    if (sl) {
      try { wakeLock && wakeLock.release(); } catch {}
      wakeLock = null;
      const v = $('#keepawake'); if (v) v.pause();
      const w = document.querySelector('#wall video'); if (w) w.pause();
      el.classList.remove('dim'); el.hidden = false;
      clearTimeout(pcAsleep.t); pcAsleep.t = setTimeout(() => el.classList.add('dim'), 6000);
    } else {
      clearTimeout(pcAsleep.t);
      el.hidden = true;
      requestWake();
      const w = document.querySelector('#wall video'); if (w && document.visibilityState === 'visible') w.play().catch(() => {});
    }
  }
  // Tapping the black screen shows the note again (and leaves it if the PC is back).
  $('#pcsleep').addEventListener('click', () => {
    if (S.connected) return pcAsleep(false);
    const el = $('#pcsleep'); el.classList.remove('dim');
    clearTimeout(pcAsleep.t); pcAsleep.t = setTimeout(() => el.classList.add('dim'), 6000);
  });
  window.pdSleep = pcAsleep; // debugging from the PC: pdSleep(true)

  document.addEventListener('visibilitychange', () => {
    const v = document.querySelector('#wall video');
    if (document.visibilityState === 'visible') { requestWake(); if (v && !S.asleep) v.play().catch(() => {}); }
    else if (v) v.pause(); // save battery while the screen is off
  });
  document.addEventListener('pointerdown', () => requestWake(), { once: true });

  addEventListener('resize', () => { clearTimeout(window._rz); window._rz = setTimeout(() => render(S.slides[S.cur] && S.slides[S.cur].key), 150); });

  // ---------- preview <-> configurator ----------
  function post(msg) { if (PREVIEW && parent !== window) parent.postMessage({ pd: true, ...msg }, '*'); }
  if (PREVIEW) {
    addEventListener('message', (e) => {
      const m = e.data;
      if (!m || !m.pd) return;
      if (m.type === 'goto') {
        const i = S.slides.findIndex((s) => s.page.id === m.pageId);
        if (i >= 0 && (m.first || !S.slides[S.cur] || S.slides[S.cur].page.id !== m.pageId)) goTo(i, true);
        if (!m.keepFolder) closeFolder();
      } else if (m.type === 'select') {
        S.selected = m.id;
        document.querySelectorAll('.tile.selected').forEach((t) => t.classList.remove('selected'));
        if (m.id) {
          const t = document.querySelector('.tile[data-id="' + m.id + '"]');
          if (t) { t.classList.add('selected'); const sl = t.closest('#pages .slide'); if (sl) { const i = S.slides.findIndex((s) => s.el === sl); if (i >= 0 && i !== S.cur) goTo(i, true); } }
        }
      } else if (m.type === 'openFolder') { m.id ? openFolder(m.id, true) : closeFolder(); }
      else if (m.type === 'test') { S.testMode = !!m.on; }
    });
    // Keyboard focus lands in this iframe after a click: hand editing keys to the configurator.
    addEventListener('keydown', (e) => {
      if (['Delete', 'Backspace', 'Escape'].includes(e.key) || (e.ctrlKey && /^[zyZY]$/.test(e.key))) {
        e.preventDefault();
        post({ type: 'key', key: e.key, ctrl: e.ctrlKey, shift: e.shiftKey });
      }
    });
    post({ type: 'ready' });
  }

  // =====================================================================
  //  WIDGETS
  // =====================================================================
  const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  function timeParts(d) {
    let hh = d.getHours();
    const ampm = hh >= 12 ? 'PM' : 'AM';
    if (!is24()) { hh = hh % 12 || 12; }
    return { h: is24() ? pad2(hh) : String(hh), m: pad2(d.getMinutes()), s: pad2(d.getSeconds()), ampm: is24() ? '' : ampm };
  }
  const dateLine = (d) => DAYS[d.getDay()] + ', ' + MONTHS[d.getMonth()] + ' ' + d.getDate();
  function zoneTime(tz) {
    try { return new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit', hour12: !is24(), timeZone: tz }).format(new Date()); } catch { return '--:--'; }
  }

  function svgEl(tag, attrs) {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    return el;
  }

  // weather codes (WMO) -> icon, label, color
  function wx(code, day = true) {
    if (code === 0) return [day ? 'sun' : 'moon', 'Clear', day ? '#fbbf24' : '#c7d2fe'];
    if (code === 1) return [day ? 'sun' : 'moon-star', 'Mostly clear', day ? '#fbbf24' : '#c7d2fe'];
    if (code === 2) return [day ? 'cloud-sun' : 'cloud-moon', 'Partly cloudy', '#e2e8f0'];
    if (code === 3) return ['cloud', 'Overcast', '#cbd5e1'];
    if (code === 45 || code === 48) return ['cloud-fog', 'Fog', '#94a3b8'];
    if (code >= 51 && code <= 57) return ['cloud-drizzle', 'Drizzle', '#7dd3fc'];
    if (code === 65 || code === 82) return ['cloud-rain-wind', 'Heavy rain', '#60a5fa'];
    if ((code >= 61 && code <= 67) || (code >= 80 && code <= 82)) return ['cloud-rain', 'Rain', '#60a5fa'];
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return ['cloud-snow', 'Snow', '#e0f2fe'];
    if (code >= 95) return ['cloud-lightning', 'Thunderstorm', '#a78bfa'];
    return ['cloud', '—', '#cbd5e1'];
  }
  const wxIcon = (code, day, size) => { const [n, , c] = wx(code, day); const s = ic(n); s.style.color = c; if (size) s.style.fontSize = size; return s; };
  const deg = (v) => (v == null ? '--' : Math.round(v)) + '°';
  const noWeather = () => h('div', { class: 'empty-w' }, ic('cloud-sun'), h('div', null, h('b', null, 'Add your city'), h('br'), 'On your PC: PhoneDeck → Integrations → Weather.'));

  const WIDGETS = {
    // ---------------- clock ----------------
    clock(page, el) {
      const style = page.style || 'digital';
      let w, tick;
      if (style === 'analog') {
        const svg = svgEl('svg', { viewBox: '0 0 200 200' });
        svg.append(svgEl('circle', { cx: 100, cy: 100, r: 96, fill: 'rgba(255,255,255,0.05)', stroke: 'rgba(255,255,255,0.12)', 'stroke-width': 2 }));
        for (let i = 0; i < 60; i++) {
          const a = (i / 60) * Math.PI * 2, big = i % 5 === 0, r1 = big ? 80 : 86;
          svg.append(svgEl('line', { x1: 100 + Math.sin(a) * r1, y1: 100 - Math.cos(a) * r1, x2: 100 + Math.sin(a) * 90, y2: 100 - Math.cos(a) * 90, stroke: big ? 'rgba(255,255,255,0.8)' : 'rgba(255,255,255,0.25)', 'stroke-width': big ? 3 : 1.2, 'stroke-linecap': 'round' }));
        }
        const hand = (len, wdt, color) => { const l = svgEl('line', { x1: 100, y1: 112, x2: 100, y2: 100 - len, stroke: color, 'stroke-width': wdt, 'stroke-linecap': 'round' }); svg.append(l); return l; };
        const hh = hand(48, 6, '#f8fafc'), mm = hand(70, 4, '#f8fafc'), ss = hand(78, 1.8, 'var(--accent)');
        svg.append(svgEl('circle', { cx: 100, cy: 100, r: 5, fill: 'var(--accent)' }));
        const t = h('div', { class: 't num' }), d = h('div', { class: 'd' });
        w = h('div', { class: 'w clock-analog' }, svg, h('div', { class: 'side' }, t, d));
        tick = () => {
          const n = new Date();
          const s = n.getSeconds(), m = n.getMinutes() + s / 60, H = (n.getHours() % 12) + m / 60;
          hh.setAttribute('transform', 'rotate(' + H * 30 + ' 100 100)');
          mm.setAttribute('transform', 'rotate(' + m * 6 + ' 100 100)');
          ss.setAttribute('transform', 'rotate(' + s * 6 + ' 100 100)');
          const p = timeParts(n); t.textContent = p.h + ':' + p.m + (p.ampm ? ' ' + p.ampm : ''); d.textContent = dateLine(n);
        };
      } else if (style === 'minimal') {
        const t = h('div', { class: 'time num' }), d = h('div', { class: 'date' });
        w = h('div', { class: 'w clock-minimal' }, t, d);
        tick = () => { const n = new Date(), p = timeParts(n); t.textContent = p.h + ':' + p.m; d.textContent = dateLine(n); };
      } else {
        const hm = h('span'), sec = h('span', { class: 'sec' }), ap = h('span', { class: 'ampm' }), d = h('div', { class: 'date' });
        const zones = h('div', { class: 'clock-zones' });
        w = h('div', { class: 'w clock-digital' }, h('div', { class: 'time num' }, hm, page.seconds !== false ? sec : null, ap), d, (page.zones || []).length ? zones : null);
        tick = () => {
          const n = new Date(), p = timeParts(n);
          hm.textContent = p.h + ':' + p.m; sec.textContent = p.s; ap.textContent = p.ampm; d.textContent = dateLine(n);
          zones.replaceChildren(...(page.zones || []).map((z) => h('div', { class: 'z' }, h('b', { class: 'num' }, zoneTime(z.tz)), h('span', null, z.label || z.tz))));
        };
      }
      el.append(w);
      tick();
      const timer = setInterval(tick, 1000);
      return { destroy: () => clearInterval(timer) };
    },

    // ---------------- current weather ----------------
    weather(page, el) {
      const draw = () => {
        const W = S.weather;
        if (!W || !W.current) { el.replaceChildren(noWeather()); return; }
        const c = W.current;
        const [, label] = wx(c.code, c.isDay);
        const today = W.daily && W.daily[0];
        const hours = (W.hourly || []).slice(1, 9);
        el.replaceChildren(h('div', { class: 'w wx' },
          h('div', { class: 'now card' },
            h('div', { class: 'city' }, ic('map-pin'), W.city || ''),
            h('div', { class: 'top' }, h('div', { class: 'big-ic' }, wxIcon(c.code, c.isDay)), h('div', { class: 'temp num' }, Math.round(c.temp), h('sup', null, '°' + (W.units === 'f' ? 'F' : 'C')))),
            h('div', { class: 'cond' }, label, today ? h('span', { class: 'muted', style: { fontWeight: 500, marginLeft: '10px' } }, '↑' + deg(today.max) + '  ↓' + deg(today.min)) : null)),
          h('div', { class: 'side' },
            h('div', { class: 'stats' },
              h('div', { class: 'stat card' }, h('span', null, ic('thermometer'), 'Feels like'), h('b', { class: 'num' }, deg(c.feels))),
              h('div', { class: 'stat card' }, h('span', null, ic('droplets'), 'Humidity'), h('b', { class: 'num' }, Math.round(c.humidity) + '%')),
              h('div', { class: 'stat card' }, h('span', null, ic('wind'), 'Wind'), h('b', { class: 'num' }, Math.round(c.wind) + ' ' + W.windUnit)),
              h('div', { class: 'stat card' }, h('span', null, ic('umbrella'), 'Rain'), h('b', { class: 'num' }, (today ? today.rain ?? 0 : 0) + '%'))),
            h('div', { class: 'hours card' }, ...hours.map((x) => {
              const t = new Date(x.time); const hr = t.getHours();
              return h('div', { class: 'h' }, h('span', { class: 'muted' }, is24() ? pad2(hr) : ((hr % 12) || 12) + (hr < 12 ? 'a' : 'p')), wxIcon(x.code, hr >= 6 && hr < 18), h('b', { class: 'num' }, deg(x.temp)));
            })))));
      };
      draw();
      return { update: (k) => { if (k === 'weather' || k === 'all') draw(); } };
    },

    // ---------------- weekly forecast ----------------
    forecast(page, el) {
      const draw = () => {
        const W = S.weather;
        if (!W || !W.daily) { el.replaceChildren(noWeather()); return; }
        const days = W.daily.slice(0, page.days || 7);
        const lo = Math.min(...days.map((d) => d.min)), hi = Math.max(...days.map((d) => d.max));
        const name = (d, i) => (i === 0 ? 'Today' : DAYS[new Date(d.date + 'T12:00').getDay()].slice(0, 3));
        const head = h('h4', null, h('span', null, (page.days || 7) + '-day forecast'), h('span', null, W.city || ''));
        let body;
        if (page.view === 'chart') {
          const svg = svgEl('svg', { class: 'chart', viewBox: '0 0 700 220', preserveAspectRatio: 'none' });
          const n = days.length, x = (i) => 50 + (i * 600) / Math.max(1, n - 1);
          const y = (v) => 150 - ((v - lo) / Math.max(1, hi - lo)) * 100;
          const path = (key) => days.map((d, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(d[key])).join(' ');
          svg.append(svgEl('path', { d: path('max'), fill: 'none', stroke: '#fb923c', 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke' }));
          svg.append(svgEl('path', { d: path('min'), fill: 'none', stroke: '#38bdf8', 'stroke-width': 3, 'vector-effect': 'non-scaling-stroke' }));
          days.forEach((d, i) => {
            for (const [key, col, dy] of [['max', '#fb923c', -12], ['min', '#38bdf8', 24]]) {
              svg.append(svgEl('circle', { cx: x(i), cy: y(d[key]), r: 4, fill: col }));
              const t = svgEl('text', { x: x(i), y: y(d[key]) + dy, 'text-anchor': 'middle', fill: '#e2e8f0', 'font-size': 15, 'font-weight': 600 }); t.textContent = deg(d[key]); svg.append(t);
            }
            const t = svgEl('text', { x: x(i), y: 212, 'text-anchor': 'middle', fill: '#94a3b8', 'font-size': 14 }); t.textContent = name(d, i); svg.append(t);
          });
          body = h('div', { class: 'card', style: { flex: 1, display: 'flex', padding: '8px' } }, svg);
        } else if (page.view === 'cards' || days.length <= 4) {
          body = h('div', { class: 'cols', style: { gridTemplateColumns: 'repeat(' + days.length + ',1fr)' } }, ...days.map((d, i) =>
            h('div', { class: 'col card' }, h('b', null, name(d, i)), wxIcon(d.code), h('span', { class: 'num' }, h('b', null, deg(d.max)), ' ', h('span', { class: 'muted' }, deg(d.min))), h('span', { class: 'num', style: { color: '#7dd3fc', fontSize: '.8em' } }, ic('droplet'), ' ' + (d.rain ?? 0) + '%'))));
        } else {
          body = h('div', { class: 'rows' }, ...days.map((d, i) => {
            const l = ((d.min - lo) / Math.max(1, hi - lo)) * 100, r = ((d.max - lo) / Math.max(1, hi - lo)) * 100;
            return h('div', { class: 'row' }, h('span', { class: 'd' }, name(d, i)), wxIcon(d.code), h('span', { class: 'rain num' }, (d.rain ?? 0) + '%'),
              h('div', { class: 'range num' }, h('span', { class: 'muted' }, deg(d.min)), h('div', { class: 'bar' }, h('i', { style: { left: l + '%', width: Math.max(4, r - l) + '%' } })), h('b', null, deg(d.max))));
          }));
        }
        el.replaceChildren(h('div', { class: 'w fc' }, head, body));
      };
      draw();
      return { update: (k) => { if (k === 'weather' || k === 'all') draw(); } };
    },

    // ---------------- hardware monitor ----------------
    hardware(page, el) {
      const style = page.style || 'cards';
      const tempColor = (t) => (t == null ? 'var(--accent)' : t >= 80 ? '#ef4444' : t >= 65 ? '#f59e0b' : '#22c55e');
      const loadColor = (v) => (v >= 85 ? '#ef4444' : v >= 60 ? '#f59e0b' : 'var(--accent)');

      function gauge(val, color, label, sub) {
        const svg = svgEl('svg', { viewBox: '0 0 100 100' });
        const R = 42, C = 2 * Math.PI * R, arc = C * 0.75;
        svg.append(svgEl('circle', { cx: 50, cy: 50, r: R, fill: 'none', stroke: 'rgba(255,255,255,0.08)', 'stroke-width': 8, 'stroke-dasharray': arc + ' ' + C, 'stroke-linecap': 'round' }));
        svg.append(svgEl('circle', { cx: 50, cy: 50, r: R, fill: 'none', stroke: color, 'stroke-width': 8, 'stroke-dasharray': (arc * clamp(val || 0, 0, 100)) / 100 + ' ' + C, 'stroke-linecap': 'round', style: 'transition:stroke-dasharray .6s ease' }));
        return h('div', { class: 'gauge' }, svg, h('div', { class: 'v' }, h('div', null, h('b', { class: 'num' }, label), sub ? h('small', null, sub) : null)));
      }
      function spark(data, color, max) {
        const svg = svgEl('svg', { class: 'spark', viewBox: '0 0 100 30', preserveAspectRatio: 'none' });
        if (data.length < 2) return svg;
        const m = max || Math.max(1, ...data);
        const pts = data.map((v, i) => (i * 100) / (data.length - 1) + ',' + (30 - (v / m) * 28)).join(' ');
        svg.append(svgEl('polygon', { points: '0,30 ' + pts + ' 100,30', fill: color, opacity: 0.18 }));
        svg.append(svgEl('polyline', { points: pts, fill: 'none', stroke: color, 'stroke-width': 1.5, 'vector-effect': 'non-scaling-stroke' }));
        return svg;
      }
      const shortCpu = (m) => (m || '').replace(/\(R\)|\(TM\)|CPU|Processor|@.*$/gi, '').replace(/\s+/g, ' ').trim();
      const gb = (b) => (b / 1073741824).toFixed(1);

      const draw = () => {
        const d = S.hw;
        if (!d) { el.replaceChildren(h('div', { class: 'empty-w' }, ic('cpu'), h('div', null, 'Reading your PC\'s sensors…'))); return; }
        const g = d.gpu;
        if (style === 'bars') {
          const bar = (icn, name, pct, val, color) => h('div', { class: 'hb' }, h('span', { class: 'n' }, ic(icn), name), h('div', { class: 'bar' }, h('i', { style: { width: clamp(pct, 0, 100) + '%', background: color } })), h('span', { class: 'val num' }, val));
          el.replaceChildren(h('div', { class: 'w hw-bars' },
            bar('cpu', 'CPU', d.cpu.load, d.cpu.load + '%', loadColor(d.cpu.load)),
            h('div', { class: 'hb' }, h('span'), h('div', { class: 'cores' }, ...d.cpu.cores.map((c) => h('i', { style: { height: Math.max(4, c) + '%', background: loadColor(c) } }))), h('span', { class: 'val num muted' }, d.cpu.cores.length + ' threads')),
            g ? bar('gpu', 'GPU', g.load, g.load + '%', loadColor(g.load)) : null,
            g && g.temp != null ? bar('thermometer', 'GPU °C', g.temp, g.temp + '°', tempColor(g.temp)) : null,
            g && g.memTotal ? bar('layers', 'VRAM', (g.memUsed / g.memTotal) * 100, (g.memUsed / 1024).toFixed(1) + ' GB', 'var(--accent)') : null,
            bar('memory-stick', 'RAM', d.ram.pct, gb(d.ram.used) + ' GB', loadColor(d.ram.pct)),
            ...(d.disks || []).slice(0, 2).map((k) => bar('hard-drive', k.name, k.pct, k.pct + '%', loadColor(k.pct)))));
          return;
        }
        if (style === 'hud') {
          el.replaceChildren(h('div', { class: 'w hw-hud' },
            h('div', { class: 'hud-box' }, h('div', { class: 'k' }, 'CPU // ' + shortCpu(d.cpu.model).toUpperCase().slice(0, 26)),
              h('div', { class: 'big num' }, d.cpu.load, h('small', null, '%')), spark(S.cpuHist, 'var(--accent)', 100),
              h('div', { class: 'ln' }, h('span', null, 'THREADS ', h('b', null, d.cpu.cores.length)), h('span', null, 'TEMP ', h('b', null, d.cpu.temp != null ? d.cpu.temp + '°' : '--')))),
            h('div', { class: 'hud-stack' },
              h('div', { class: 'hud-box' }, h('div', { class: 'k' }, 'GPU LOAD'), h('div', { class: 'big num' }, g ? g.load : '--', h('small', null, '%')), spark(S.gpuHist, 'var(--accent)', 100)),
              h('div', { class: 'hud-box' }, h('div', { class: 'k' }, 'GPU TEMP'), h('div', { class: 'big num', style: { color: tempColor(g && g.temp) } }, g && g.temp != null ? g.temp : '--', h('small', null, '°C')))),
            h('div', { class: 'hud-stack' },
              h('div', { class: 'hud-box' }, h('div', { class: 'k' }, 'MEMORY'), h('div', { class: 'big num' }, d.ram.pct, h('small', null, '%')), h('div', { class: 'ln' }, h('span', null, h('b', null, gb(d.ram.used)), ' / ' + gb(d.ram.total) + ' GB'))),
              h('div', { class: 'hud-box' }, h('div', { class: 'k' }, 'NETWORK'), h('div', { class: 'ln' }, h('span', null, '▼ ', h('b', null, fmtRate(d.net ? d.net.down : 0)))), h('div', { class: 'ln' }, h('span', null, '▲ ', h('b', null, fmtRate(d.net ? d.net.up : 0))))))));
          return;
        }
        // cards (default)
        el.replaceChildren(h('div', { class: 'w hw-cards' },
          h('div', { class: 'hw-card card' }, h('div', { class: 't' }, h('span', null, 'CPU'), ic('cpu')), gauge(d.cpu.load, loadColor(d.cpu.load), d.cpu.load + '%', d.cpu.temp != null ? d.cpu.temp + '°C' : 'load'), h('div', { class: 'sub' }, shortCpu(d.cpu.model))),
          h('div', { class: 'hw-card card' }, h('div', { class: 't' }, h('span', null, 'GPU'), ic('gpu')),
            g ? gauge(g.load, loadColor(g.load), g.load + '%', g.temp != null ? g.temp + '°C' : '') : h('div', { class: 'muted', style: { margin: 'auto' } }, 'No NVIDIA GPU'),
            h('div', { class: 'sub' }, g ? [h('b', null, (g.memUsed / 1024).toFixed(1)), ' / ' + (g.memTotal / 1024).toFixed(1) + ' GB VRAM'] : '')),
          h('div', { class: 'hw-card card' }, h('div', { class: 't' }, h('span', null, 'Memory'), ic('memory-stick')), gauge(d.ram.pct, loadColor(d.ram.pct), d.ram.pct + '%', 'used'), h('div', { class: 'sub' }, h('b', null, gb(d.ram.used)), ' / ' + gb(d.ram.total) + ' GB')),
          h('div', { class: 'hw-card card hw-net' }, h('div', { class: 't' }, h('span', null, 'Network'), ic('activity')),
            h('div', { class: 'rate' }, h('span', null, ic('arrow-down'), 'Down'), h('b', { class: 'num' }, fmtRate(d.net ? d.net.down : 0))),
            h('div', { class: 'rate' }, h('span', null, ic('arrow-up'), 'Up'), h('b', { class: 'num' }, fmtRate(d.net ? d.net.up : 0))),
            spark(S.netHist, '#22c55e')),
          (d.disks || []).length ? h('div', { class: 'hw-disks' }, ...d.disks.slice(0, 4).map((k) => h('div', { class: 'dk card' }, ic('hard-drive'), h('b', null, k.name), h('div', { class: 'bar' }, h('i', { style: { width: k.pct + '%', background: loadColor(k.pct) } })), h('span', { class: 'num muted' }, fmtBytes(k.size - k.used, 0) + ' free')))) : null));
      };
      draw();
      return { update: (k) => { if (k === 'hw' || k === 'all') draw(); } };
    },

    // ---------------- now playing ----------------
    nowplaying(page, el) {
      const art = h('div', { class: 'art' }, ic('music'));
      const bg = h('div', { class: 'art-bg' });
      const src = h('div', { class: 'src' });
      const title = h('div', { class: 'title' });
      const artist = h('div', { class: 'artist' });
      const bar = h('i'), tcur = h('span', { class: 'num' }), tdur = h('span', { class: 'num' });
      const prog = h('div', { class: 'prog' }, tcur, h('div', { class: 'bar' }, bar), tdur);
      const playIc = h('span');
      const media = (cmd) => () => { send({ t: 'media', cmd }); if (navigator.vibrate) navigator.vibrate(10); };
      const vol = h('input', { type: 'range', class: 'sl', min: 0, max: 100, step: 1, 'aria-label': 'PC volume' });
      let volDrag = false, volT = null;
      vol.addEventListener('input', () => { volDrag = true; vol.style.setProperty('--p', vol.value + '%'); clearTimeout(volT); volT = setTimeout(() => send({ t: 'volume', value: +vol.value }), 40); });
      vol.addEventListener('change', () => { send({ t: 'volume', value: +vol.value }); setTimeout(() => { volDrag = false; }, 600); });
      const muteBtn = h('button', { onclick: () => send({ t: 'mute' }), 'aria-label': 'Mute', style: { width: '36px', height: '36px', display: 'grid', placeItems: 'center' } });
      const ctl = h('div', { class: 'ctl' },
        h('button', { onclick: media('prev'), 'aria-label': 'Previous' }, ic('skip-back')),
        h('button', { class: 'play', onclick: media('playpause'), 'aria-label': 'Play or pause' }, playIc),
        h('button', { onclick: media('next'), 'aria-label': 'Next' }, ic('skip-forward')),
        h('div', { class: 'vol' }, muteBtn, vol));
      const compact = page.style === 'compact';
      const info = h('div', { class: 'info' }, src, title, artist, prog, ctl);
      el.append(compact ? h('div', { class: 'w np np-compact' }, bg, h('div', { class: 'row1' }, art, h('div', { class: 'info' }, src, title, artist)), prog, ctl) : h('div', { class: 'w np' }, bg, art, info));

      let lastThumb = undefined;
      const appName = (a) => {
        if (!a) return '';
        const map = { chrome: 'Chrome', spotify: 'Spotify', msedge: 'Edge', firefox: 'Firefox', vlc: 'VLC', zunemusic: 'Media Player', 'microsoft.media': 'Media Player', brave: 'Brave', opera: 'Opera' };
        const k = Object.keys(map).find((x) => a.toLowerCase().includes(x));
        return k ? map[k] : a.split(/[\\!.]/).filter(Boolean).pop();
      };
      const draw = () => {
        const n = S.np;
        const active = n && n.active;
        title.textContent = active ? n.title || 'Unknown' : 'Nothing playing';
        artist.textContent = active ? n.artist || '' : 'Play something on your PC';
        src.replaceChildren(ic(active && n.status === 'Playing' ? 'audio-lines' : 'music'), active ? appName(n.app) : 'Now playing');
        playIc.replaceChildren(ic(active && n.status === 'Playing' ? 'pause' : 'play'));
        prog.style.visibility = active && n.duration > 0 ? 'visible' : 'hidden';
        if (S.npThumb !== lastThumb) {
          lastThumb = S.npThumb;
          if (S.npThumb) {
            art.style.backgroundImage = 'url("' + S.npThumb + '")'; art.replaceChildren();
            bg.style.backgroundImage = art.style.backgroundImage; bg.classList.add('on');
            const img = new Image();
            img.onload = () => art.classList.toggle('wide', img.width / img.height > 1.3);
            img.src = S.npThumb;
          } else { art.style.backgroundImage = ''; art.replaceChildren(ic('music')); art.classList.remove('wide'); bg.classList.remove('on'); }
        }
        if (S.vol && !volDrag) { vol.value = S.vol.volume; vol.style.setProperty('--p', S.vol.volume + '%'); }
        muteBtn.replaceChildren(ic(S.vol && S.vol.muted ? 'volume-x' : 'volume-2'));
      };
      const tickProg = () => {
        const n = S.np;
        if (!n || !n.active || !n.duration) return;
        const p = npPos();
        bar.style.width = (p / n.duration) * 100 + '%';
        tcur.textContent = fmtTime(p); tdur.textContent = fmtTime(n.duration);
      };
      draw(); tickProg();
      const timer = setInterval(tickProg, 500);
      return { update: (k) => { if (k === 'np' || k === 'vol' || k === 'all') { draw(); tickProg(); } }, destroy: () => clearInterval(timer) };
    },

    // ---------------- audio visualizer ----------------
    visualizer(page, el) {
      el.classList.add('full');
      const cv = h('canvas');
      const cap = h('div', { class: 'cap' });
      el.append(h('div', { class: 'viz' }, cv, cap));
      const ctx = cv.getContext('2d');
      const N = 64, vals = new Float32Array(N), peaks = new Float32Array(N);
      let raf = 0, visible = false;
      const colorFor = (i, a = 1) => {
        if (page.color === 'rainbow') return 'hsla(' + Math.round((i / N) * 300 + (performance.now() / 40) % 360) + ',90%,60%,' + a + ')';
        if (page.color && page.color.startsWith('#')) { const c = hexToRgb(page.color); return 'rgba(' + c.join(',') + ',' + a + ')'; }
        return getComputedStyle(document.getElementById('app')).getPropertyValue('--accent').trim() || '#4f8cff';
      };
      const frame = () => {
        raf = requestAnimationFrame(frame);
        const W = cv.clientWidth * devicePixelRatio, H = cv.clientHeight * devicePixelRatio;
        if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
        ctx.clearRect(0, 0, W, H);
        const fresh = S.spectrum && performance.now() - S.spectrumAt < 400;
        for (let i = 0; i < N; i++) {
          const target = fresh ? S.spectrum[i] / 255 : 0.03 + 0.02 * Math.sin(performance.now() / 600 + i / 4);
          vals[i] += (target - vals[i]) * (target > vals[i] ? 0.55 : 0.18);
          peaks[i] = Math.max(vals[i], peaks[i] - 0.008);
        }
        const style = page.style || 'bars';
        ctx.globalAlpha = 1;
        if (style === 'ring') {
          const cx = W / 2, cy = H / 2, r0 = Math.min(W, H) * 0.2, amp = Math.min(W, H) * 0.27;
          const bass = (vals[0] + vals[1] + vals[2]) / 3;
          ctx.beginPath(); ctx.arc(cx, cy, r0 * (0.9 + bass * 0.25), 0, Math.PI * 2);
          ctx.fillStyle = colorFor(0, 0.12); ctx.fill();
          ctx.lineCap = 'round'; ctx.lineWidth = Math.max(2, (Math.PI * 2 * r0) / (N * 2) * 0.9);
          for (let i = 0; i < N * 2; i++) {
            const k = i < N ? i : N * 2 - 1 - i;
            const a = (i / (N * 2)) * Math.PI * 2 - Math.PI / 2;
            const len = 4 + vals[k] * amp;
            ctx.strokeStyle = colorFor(k);
            ctx.beginPath(); ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); ctx.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len)); ctx.stroke();
          }
        } else if (style === 'wave') {
          const mid = H / 2;
          for (const [dir, alpha] of [[1, 1], [-1, 0.35]]) {
            ctx.beginPath(); ctx.moveTo(0, mid);
            for (let i = 0; i < N; i++) { const x = (i / (N - 1)) * W; const y = mid - dir * vals[i] * H * 0.42; const px = ((i - 0.5) / (N - 1)) * W; ctx.quadraticCurveTo(px, y, x, y); }
            ctx.lineTo(W, mid);
            const g = ctx.createLinearGradient(0, 0, W, 0);
            for (let s = 0; s <= 4; s++) g.addColorStop(s / 4, colorFor(Math.round((s / 4) * (N - 1)), alpha));
            ctx.strokeStyle = g; ctx.lineWidth = 3 * devicePixelRatio; ctx.stroke();
            ctx.fillStyle = colorFor(N / 2, 0.08 * alpha); ctx.fill();
          }
        } else {
          const gap = 3 * devicePixelRatio, bw = (W - gap * (N + 1)) / N, base = H - 18 * devicePixelRatio;
          for (let i = 0; i < N; i++) {
            const bh = Math.max(3, vals[i] * base * 0.92), x = gap + i * (bw + gap);
            const g = ctx.createLinearGradient(0, base - bh, 0, base);
            g.addColorStop(0, colorFor(i)); g.addColorStop(1, colorFor(i, 0.25));
            ctx.fillStyle = g;
            ctx.beginPath(); ctx.roundRect ? ctx.roundRect(x, base - bh, bw, bh, Math.min(bw / 2, 6)) : ctx.rect(x, base - bh, bw, bh); ctx.fill();
            ctx.fillStyle = colorFor(i, 0.9);
            ctx.fillRect(x, base - peaks[i] * base * 0.92 - 6, bw, 3 * devicePixelRatio);
          }
        }
      };
      const capUpdate = () => { const n = S.np; cap.textContent = n && n.active && page.showTitle !== false ? '♪ ' + (n.title || '') + (n.artist ? ' — ' + n.artist : '') : ''; };
      capUpdate();
      return {
        show: () => { visible = true; if (!raf) frame(); },
        hide: () => { visible = false; cancelAnimationFrame(raf); raf = 0; },
        update: (k) => { if (k === 'np' || k === 'all') capUpdate(); },
        destroy: () => { cancelAnimationFrame(raf); raf = 0; },
      };
    },

    // ---------------- phone as speaker ----------------
    speaker(page, el) {
      const core = h('div', { class: 'core' }, ic('speaker'));
      const r1 = h('div', { class: 'ring r1' }), r2 = h('div', { class: 'ring r2' }), r3 = h('div', { class: 'ring r3' });
      const toggle = h('button', { class: 'toggle' });
      const status = h('p');
      const gain = h('input', { type: 'range', class: 'sl', min: 0, max: 1.5, step: 0.05, value: localStorage.getItem('pd_spkvol') || '1', 'aria-label': 'Phone speaker volume' });
      const setP = () => gain.style.setProperty('--p', (gain.value / 1.5) * 100 + '%');
      setP();
      gain.addEventListener('input', () => { setP(); localStorage.setItem('pd_spkvol', gain.value); if (sp.gain) sp.gain.gain.value = +gain.value; });
      const wrap = h('div', { class: 'w spk' },
        h('div', { class: 'cone' }, r1, r2, r3, core),
        h('div', { class: 'panel' }, h('h3', null, 'Phone speaker'), status, toggle, h('div', { class: 'lvl' }, ic('volume-1'), gain, ic('volume-2'))));
      el.append(wrap);
      toggle.setAttribute('data-spk', '');
      toggle.addEventListener('click', () => { if (PREVIEW) return; sp.ctx ? stopSpeaker() : startSpeaker(); });
      const draw = () => {
        const on = !!sp.ctx;
        wrap.classList.toggle('on', on);
        toggle.replaceChildren(ic(on ? 'square' : 'play'), on ? 'Stop' : 'Play PC sound here');
        status.textContent = on ? 'Streaming your PC\'s sound to this phone. Turn up the phone\'s media volume.' : 'Use this phone as a speaker for your PC: everything your computer plays comes out here.';
      };
      draw();
      let raf = 0;
      const anim = () => {
        raf = requestAnimationFrame(anim);
        let lv = 0;
        if (sp.ctx) { lv = sp.level; sp.level *= 0.92; }
        else if (S.spectrum && performance.now() - S.spectrumAt < 400) lv = (S.spectrum[1] + S.spectrum[2] + S.spectrum[3]) / 765;
        core.style.transform = 'scale(' + (1 + lv * 0.18) + ')';
        r2.style.transform = 'scale(' + (1 + lv * 0.06) + ')';
      };
      return {
        show: () => { if (!raf) anim(); }, hide: () => { cancelAnimationFrame(raf); raf = 0; },
        update: (k) => { if (k === 'speaker' || k === 'all') draw(); },
        destroy: () => cancelAnimationFrame(raf),
      };
    },

    // ---------------- screen mirror ----------------
    mirror(page, el) {
      el.classList.add('full');
      const cv = h('canvas');
      const wait = h('div', { class: 'wait' }, h('div', null, h('div', { class: 'spinner' }), h('p', { style: { marginTop: '12px' } }, 'Waiting for your PC screen…')));
      el.append(h('div', { class: 'mirror' }, cv, wait));
      const ctx = cv.getContext('2d');
      return {
        show: () => {
          mirrorSink = (bmp) => {
            wait.hidden = true;
            const W = cv.clientWidth * devicePixelRatio, H = cv.clientHeight * devicePixelRatio;
            if (cv.width !== W || cv.height !== H) { cv.width = W; cv.height = H; }
            const fit = page.fit === 'cover' ? Math.max : Math.min;
            const s = fit(W / bmp.width, H / bmp.height);
            const w = bmp.width * s, hh = bmp.height * s;
            ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
            ctx.drawImage(bmp, (W - w) / 2, (H - hh) / 2, w, hh);
            bmp.close && bmp.close();
          };
        },
        hide: () => { mirrorSink = null; wait.hidden = false; },
        destroy: () => { mirrorSink = null; },
      };
    },

    // ---------------- widget dashboard (presets) ----------------
    dashboard(page, el) {
      const preset = page.preset || 'gamer';
      const draw = () => {
        const d = S.hw, W = S.weather, n = S.np, now = new Date(), p = timeParts(now);
        const meter = (v, c) => h('div', { class: 'meter' }, h('i', { style: { width: clamp(v || 0, 0, 100) + '%', background: c || 'var(--accent)' } }));
        // Clock card: date + city weather on top, big time, then extra time zones (e.g. US time).
        const wxChip = page.clockWeather && W && W.current
          ? h('div', { class: 'wxchip' }, wxIcon(W.current.code, W.current.isDay, 'min(7vh,28px)'), h('b', { class: 'num' }, deg(W.current.temp)), h('span', null, W.city || ''))
          : null;
        const today = now.toDateString();
        const zones = (page.zones || []).slice(0, 3).map((z) => {
          let day = '';
          try { const there = new Date(now.toLocaleString('en-US', { timeZone: z.tz })); if (there.toDateString() !== today) day = DAYS[there.getDay()].slice(0, 3); } catch {}
          return h('div', { class: 'z' }, h('span', null, ic('globe'), z.label || z.tz), h('b', { class: 'num' }, zoneTime(z.tz), day ? h('small', null, ' ' + day) : null));
        });
        const clockC = h('div', { class: 'card clockc' + (zones.length ? ' zoned' : ''), style: { gridArea: 'clock' } },
          h('div', { class: 'chead' }, h('div', { class: 'k' }, ic('clock'), dateLine(now)), wxChip),
          h('div', { class: 'v num' }, p.h + ':' + p.m, p.ampm ? h('small', null, p.ampm) : null),
          zones.length ? h('div', { class: 'czones' }, ...zones) : null);
        const cpuC = h('div', { class: 'card', style: { gridArea: 'cpu' } }, h('div', { class: 'k' }, ic('cpu'), 'CPU'), h('div', { class: 'v num' }, d ? d.cpu.load : '--', h('small', null, '%')), meter(d && d.cpu.load));
        const g = d && d.gpu;
        const gpuC = h('div', { class: 'card', style: { gridArea: 'gpu' } }, h('div', { class: 'k' }, ic('gpu'), 'GPU'), h('div', { class: 'v num' }, g ? g.load : '--', h('small', null, '%')), meter(g && g.load));
        const tempC = h('div', { class: 'card', style: { gridArea: 'temp' } }, h('div', { class: 'k' }, ic('thermometer'), 'GPU temp'), h('div', { class: 'v num', style: { color: g && g.temp >= 80 ? '#ef4444' : g && g.temp >= 65 ? '#f59e0b' : '' } }, g && g.temp != null ? g.temp : '--', h('small', null, '°C')), meter(g && g.temp, g && g.temp >= 80 ? '#ef4444' : '#22c55e'));
        const ramC = h('div', { class: 'card', style: { gridArea: 'ram' } }, h('div', { class: 'k' }, ic('memory-stick'), 'RAM'), h('div', { class: 'v num' }, d ? d.ram.pct : '--', h('small', null, '%')), meter(d && d.ram.pct));
        const netC = h('div', { class: 'card', style: { gridArea: 'net' } }, h('div', { class: 'k' }, ic('activity'), 'Network'), h('div', { class: 'num', style: { fontSize: '15px', fontWeight: 600 } }, '▼ ' + fmtRate(d && d.net ? d.net.down : 0)), h('div', { class: 'num muted', style: { fontSize: '13px' } }, '▲ ' + fmtRate(d && d.net ? d.net.up : 0)));
        const npC = h('div', { class: 'card mini-np', style: { gridArea: 'np' } },
          h('div', { class: 'art', style: { backgroundImage: S.npThumb ? 'url("' + S.npThumb + '")' : '' } }),
          h('div', { class: 'tt' }, h('b', null, n && n.active ? n.title : 'Nothing playing'), h('span', null, n && n.active ? n.artist : '')),
          h('button', { 'aria-label': 'Play or pause', onclick: () => send({ t: 'media', cmd: 'playpause' }) }, ic(n && n.status === 'Playing' ? 'pause' : 'play')));
        const wxC = W && W.current ? h('div', { class: 'card', style: { gridArea: 'wx' } }, h('div', { class: 'k' }, ic('map-pin'), W.city || 'Weather'),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: '12px' } }, wxIcon(W.current.code, W.current.isDay, 'min(11vh,44px)'), h('div', { class: 'v num' }, deg(W.current.temp))), h('div', { class: 'muted', style: { fontSize: '12px' } }, wx(W.current.code, W.current.isDay)[1]))
          : h('div', { class: 'card', style: { gridArea: 'wx' } }, h('div', { class: 'k' }, ic('cloud-sun'), 'Weather'), h('div', { class: 'muted', style: { fontSize: '12px' } }, 'Set your city on the PC'));
        const daysC = h('div', { class: 'card', style: { gridArea: 'days' } }, h('div', { class: 'k' }, ic('calendar'), 'Next days'),
          h('div', { class: 'days' }, ...((W && W.daily) || []).slice(1, 5).map((x) => h('div', null, h('span', { class: 'muted' }, DAYS[new Date(x.date + 'T12:00').getDay()].slice(0, 3)), wxIcon(x.code), h('b', { class: 'num' }, deg(x.max))))));
        let grid;
        if (preset === 'productivity') {
          grid = h('div', { class: 'dash', style: { gridTemplateColumns: '1.3fr 1fr 1fr', gridTemplateRows: '1fr 1fr 1fr', gridTemplateAreas: '"clock wx days" "clock wx days" "np np cpu"' } }, clockC, wxC, daysC, npC, cpuC);
        } else {
          grid = h('div', { class: 'dash', style: { gridTemplateColumns: '1fr 1fr 1fr 1fr', gridTemplateRows: '1fr 1fr 1fr', gridTemplateAreas: '"clock clock cpu gpu" "clock clock ram temp" "np np np net"' } }, clockC, cpuC, gpuC, ramC, tempC, npC, netC);
        }
        el.replaceChildren(grid);
      };
      draw();
      const timer = setInterval(() => { if (S.slides[S.cur] && S.slides[S.cur].el === el) draw(); }, 5000);
      return { update: (k) => { if (['hw', 'np', 'weather', 'all'].includes(k)) draw(); }, destroy: () => clearInterval(timer) };
    },
  };

  // ---------- boot ----------
  if (!PREVIEW && 'serviceWorker' in navigator && window.isSecureContext) navigator.serviceWorker.register('/sw.js').catch(() => {});
  showOverlay('connecting');
  connect();
})();
