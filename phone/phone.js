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
        info: { w: screen.width, h: screen.height, dpr: devicePixelRatio, ua: navigator.userAgent, standalone: matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches, camera: camSupported(), mic: micSupported(), visible: document.visibilityState === 'visible', fs: !!document.fullscreenElement },
      }));
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') return onBinary(e.data);
      const m = JSON.parse(e.data);
      switch (m.t) {
        case 'auth':
          if (!m.ok) { S.authFailed = true; showOverlay('auth'); }
          else { S.authFailed = false; S.connected = true; S.via = m.via; clearTimeout(S.lostTimer); pcAsleep(false); hideOverlay(); sendSubs(); updateHud(); if (cam.on) { cam.keyNext = true; camReport(); } if (mic.on) micReport(); }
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
        case 'cam': if (m.on) camStart(m.opts); else camStop(false); break;
        case 'mic': if (m.on) micStart(m.clean); else micStop(false); break;
        case 'mic:mute': micMute(); break;
        case 'cam:key': cam.keyNext = true; break;
        case 'cam:use': camUse(m); break;
        case 'cam:cmd': camAction(m.cmd, m.value); break;
        case 'fs:arm': armFullscreen(); break;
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
    if (a.type === 'camera') { camAction(a.cmd || 'toggle'); flip(); return true; }
    if (a.type === 'phonemic') { micAction(a.cmd || 'toggle'); flip(); return true; }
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
    if (a.type === 'phonemic') return a.cmd === 'mute' ? { on: mic.on && mic.muted, live: true } : { on: mic.on, live: mic.on && !mic.muted };
    if (a.type === 'camera') return { on: cam.on, live: cam.on && cam.apps > 0 };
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

  // ---------- phone as PC microphone ----------
  // 10 ms packets of PCM s16 mono 48k, binary type 7. Like the camera, Chrome only allows
  // the microphone on secure pages, i.e. over USB (http://localhost).
  const mic = { on: false, starting: false, muted: false, gen: 0, stream: null, ctx: null, sent: 0, dropped: 0 };
  const MIC_TAP = `class T extends AudioWorkletProcessor {
    constructor() { super(); this.b = new Int16Array(482); this.i = 2; }
    process(inp) {
      const x = inp[0] && inp[0][0]; if (!x) return true;
      for (let k = 0; k < x.length; k++) {
        const v = Math.max(-1, Math.min(1, x[k]));
        this.b[this.i++] = v < 0 ? v * 32768 : v * 32767;
        if (this.i === 482) { this.b[0] = 7; const c = this.b.buffer.slice(0); this.port.postMessage(c, [c]); this.i = 2; }
      }
      return true;
    }
  } registerProcessor('mic-tap', T);`;
  function micSupported() { return !PREVIEW && window.isSecureContext && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && 'AudioWorkletNode' in window; }
  function micReport(extra) { send({ t: 'mic:state', on: mic.on, muted: mic.muted, ...extra }); }
  function micRelease() {
    if (mic.stream) mic.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    if (mic.ctx) mic.ctx.close().catch(() => {});
    mic.stream = null; mic.ctx = null;
  }
  async function micStart(clean, user) {
    if (PREVIEW) return;
    if (!micSupported()) {
      const error = window.isSecureContext ? 'This browser can\'t share the microphone. Use Chrome.' : 'The microphone works when the phone is plugged in with USB';
      toast(error, true, 'mic-off'); micReport({ error }); return;
    }
    const gen = ++mic.gen;
    micRelease();
    mic.starting = true;
    if (clean == null) clean = !(S.config && S.config.mic && S.config.mic.clean === false);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: clean, noiseSuppression: clean, autoGainControl: clean } });
      if (gen !== mic.gen) { stream.getTracks().forEach((t) => t.stop()); return; }
      mic.stream = stream;
      const ctx = mic.ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      const url = URL.createObjectURL(new Blob([MIC_TAP], { type: 'text/javascript' }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      if (gen !== mic.gen) return;
      const tap = new AudioWorkletNode(ctx, 'mic-tap', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit' });
      tap.port.onmessage = (e) => {
        const ws = S.ws;
        if (gen !== mic.gen || !S.connected || !ws || ws.readyState !== 1) return;
        if (ws.bufferedAmount > 1500000) { mic.dropped++; return; }
        ws.send(e.data); mic.sent++;
      };
      ctx.createMediaStreamSource(stream).connect(tap);
      tap.connect(ctx.destination); // the tap outputs silence; this only keeps it running
      ctx.resume();
      const track = stream.getAudioTracks()[0];
      track.enabled = !mic.muted;
      track.onended = () => { if (gen === mic.gen) micStop(false, 'The microphone was closed'); };
      mic.on = true;
      micReport({ user: !!user });
      requestWake();
    } catch (e) {
      if (gen !== mic.gen) return;
      const error = e && e.name === 'NotAllowedError' ? 'Microphone permission was refused. Allow the microphone for this page in Chrome\u2019s site settings.'
        : e && e.name === 'NotReadableError' ? 'Another app is using the phone microphone' : (e && e.message) || 'Could not open the microphone';
      micStop(false, error);
      toast(error, true, 'mic-off');
    } finally { if (gen === mic.gen) mic.starting = false; updateHud(); refreshStates(); }
  }
  function micStop(user, error) {
    mic.gen++;
    micRelease();
    mic.on = false; mic.starting = false; mic.muted = false;
    micReport({ user: !!user, error: error || '' });
    updateHud(); refreshStates();
  }
  function micMute() {
    if (!mic.on) return;
    mic.muted = !mic.muted;
    mic.stream.getAudioTracks()[0].enabled = !mic.muted;
    micReport(); updateHud(); refreshStates();
    toast(mic.muted ? 'Microphone muted' : 'Microphone on', false, mic.muted ? 'mic-off' : 'mic');
  }
  function micAction(cmd) {
    if (cmd === 'toggle') cmd = mic.on || mic.starting ? 'stop' : 'start';
    if (cmd === 'start') { if (!mic.on && !mic.starting) micStart(null, true); }
    else if (cmd === 'stop') micStop(true);
    else if (cmd === 'mute') mic.on ? micMute() : toast('The phone microphone is off', true, 'mic-off');
  }
  window.pdMic = () => ({ on: mic.on, muted: mic.muted, sent: mic.sent, dropped: mic.dropped, ctx: mic.ctx && mic.ctx.state, rate: mic.ctx && mic.ctx.sampleRate, set: mic.stream && mic.stream.getAudioTracks()[0].getSettings() });

  // ---------- phone as webcam ----------
  // The PC's "PhoneDeck Camera" shows this phone's camera. Frames are encoded here with the
  // phone's hardware encoder (H.264, VP8 as a fallback) and sent over the WebSocket as
  // binary type 4: [4, flags(1 = key), codec(1 avc base, 3 avc main, 2 vp8), 0, w u16, h u16, ms u32, data].
  // Chrome only allows the camera on secure pages, i.e. over USB (http://localhost).
  const QUALITY = { sd: [640, 360, 1200000], hd: [1280, 720, 3500000], fhd: [1920, 1080, 6000000] };
  const cam = { on: false, starting: false, gen: 0, stream: null, track: null, reader: null, encoder: null, encW: 0, encH: 0, codec: 0, encoding: false,
    keyNext: true, lastKeyAt: 0, facing: '', opts: {}, apps: 0, want: false, frames: 0, sent: 0, dropped: 0, view: true, dim: false, lastTouch: 0 };
  function camSupported() { return !PREVIEW && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia) && window.isSecureContext && 'VideoEncoder' in window; }

  function camReport(extra) {
    const t = cam.track;
    let caps = {}, set = {};
    try { caps = (t && t.getCapabilities && t.getCapabilities()) || {}; } catch {}
    try { set = (t && t.getSettings()) || {}; } catch {}
    send({ t: 'cam:state', on: cam.on, facing: cam.facing, w: cam.encW || set.width || 0, h: cam.encH || set.height || 0, codec: cam.codec,
      caps: { torch: !!caps.torch, zoom: caps.zoom ? { min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step } : null }, torch: !!set.torch, zoom: set.zoom,
      adj: cam.on ? camAdjInfo() : null, grid: !!cam.grid, ...extra });
  }

  async function camStart(opts) {
    if (PREVIEW) return;
    if (!camSupported()) {
      const why = window.isSecureContext ? 'This browser can\'t stream video. Use Chrome.' : 'The camera works when the phone is plugged in with USB';
      toast(why, true, 'video-off');
      send({ t: 'cam:state', on: false, error: why });
      return;
    }
    // A PhoneDeck tab in the background can't open the camera: say so, the PC asks the visible tab.
    if (document.visibilityState !== 'visible' && !cam.on) { send({ t: 'cam:state', on: false, error: '', hidden: true }); return; }
    // Already filming with these settings (e.g. the PC repeats a start): nothing to do.
    const restart = !!(opts && opts.restart);
    if (opts) { opts = { ...opts }; delete opts.restart; }
    if (!restart && cam.on && !cam.starting && opts && cam.track && cam.track.readyState === 'live' && (opts.facing || 'user') === cam.facing
      && (opts.quality || 'hd') === (cam.opts.quality || 'hd') && (opts.fps || 30) === (cam.opts.fps || 30)) { cam.opts = { ...cam.opts, ...opts }; camReport(); return; }
    const gen = ++cam.gen;
    camRelease();
    cam.opts = { ...((S.config && S.config.camera) || {}), ...(opts || {}) };
    cam.facing = cam.opts.facing === 'environment' ? 'environment' : 'user';
    const [W, H] = QUALITY[cam.opts.quality] || QUALITY.hd;
    cam.starting = true; cam.view = true;
    camShow('Starting camera\u2026');
    try {
      cam.base = { width: { ideal: W }, height: { ideal: H }, frameRate: { ideal: Math.min(30, cam.opts.fps || 30), max: 30 } };
      cam.cons = {};
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: cam.facing }, ...cam.base } });
      if (gen !== cam.gen) { stream.getTracks().forEach((x) => x.stop()); return; }
      cam.stream = stream;
      cam.track = stream.getVideoTracks()[0];
      cam.track.onended = () => { if (gen === cam.gen && cam.on) camStop(false, 'The camera was closed'); };
      const v = $('#camVideo');
      v.srcObject = stream;
      v.play().catch(() => {});
      cam.on = true; cam.keyNext = true; cam.lastTouch = Date.now();
      cam.adjDefaults = camSettings();
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem('pdCamAdj:' + cam.facing) || 'null'); } catch {}
      if (saved) await camAdjust(saved, false);
      v.onloadedmetadata = camGridPlace;
      camPump(gen);
      camReport();
      requestWake();
    } catch (e) {
      if (gen !== cam.gen) return;
      const msg = e && e.name === 'NotAllowedError' ? 'Camera permission was refused. Allow the camera for this page in Chrome' + '\u2019' + 's site settings.'
        : e && e.name === 'NotReadableError' ? 'Another app is using the phone camera' : (e && e.message) || 'Could not open the camera';
      camStop(false, msg);
      toast(msg, true, 'video-off');
    } finally { if (gen === cam.gen) cam.starting = false; camShow(); }
  }

  function camRelease() {
    try { cam.reader && cam.reader.cancel(); } catch {}
    try { cam.encoder && cam.encoder.state !== 'closed' && cam.encoder.close(); } catch {}
    if (cam.stream) cam.stream.getTracks().forEach((x) => x.stop());
    Object.assign(cam, { stream: null, track: null, reader: null, encoder: null, encW: 0, encH: 0, codec: 0, encoding: false });
    const v = $('#camVideo'); if (v) v.srcObject = null;
  }

  // user = stopped by hand on the phone (the PC then won't restart it while the app stays open)
  function camStop(user, error) {
    cam.gen++;
    const was = cam.on || cam.starting;
    camRelease();
    cam.on = false; cam.starting = false; cam.facing = ''; cam.dim = false;
    if (was || error) send({ t: 'cam:state', on: false, user: !!user, error: error || '' });
    camShow();
    refreshStates();
  }

  // Reads camera frames and feeds the encoder (only while the PC wants them).
  function camPump(gen) {
    if ('MediaStreamTrackProcessor' in window) {
      const reader = new MediaStreamTrackProcessor({ track: cam.track }).readable.getReader();
      cam.reader = reader;
      (async () => {
        for (;;) {
          let r;
          try { r = await reader.read(); } catch { break; }
          if (r.done) break;
          if (gen !== cam.gen) { r.value.close(); break; }
          await camFrame(r.value);
        }
      })();
    } else {
      const v = $('#camVideo');
      const tick = async () => {
        if (gen !== cam.gen) return;
        if (v.videoWidth) { try { await camFrame(new VideoFrame(v, { timestamp: Math.round(performance.now() * 1000) })); } catch {} }
        v.requestVideoFrameCallback(tick);
      };
      v.requestVideoFrameCallback(tick);
    }
  }

  async function camEncoder(w, h) {
    if (cam.encoder && cam.encoder.state === 'configured' && cam.encW === w && cam.encH === h) return true;
    try { cam.encoder && cam.encoder.state !== 'closed' && cam.encoder.close(); } catch {}
    cam.encoder = null;
    const br = (QUALITY[cam.opts.quality] || QUALITY.hd)[2];
    const level = w * h > 1280 * 720 ? '28' : '1f';
    for (const [id, codec] of [[1, 'avc1.42e0' + level], [3, 'avc1.4d40' + level], [2, 'vp8']]) {
      const config = { codec, width: w, height: h, bitrate: br, framerate: Math.min(30, cam.opts.fps || 30), latencyMode: 'realtime' };
      if (id !== 2) config.avc = { format: 'annexb' };
      try { if (!(await VideoEncoder.isConfigSupported(config)).supported) continue; } catch { continue; }
      const enc = new VideoEncoder({
        output: (chunk) => {
          const ws = S.ws;
          if (enc !== cam.encoder || !ws || ws.readyState !== 1) return;
          const buf = new ArrayBuffer(12 + chunk.byteLength);
          const dv = new DataView(buf);
          dv.setUint8(0, 4); dv.setUint8(1, chunk.type === 'key' ? 1 : 0); dv.setUint8(2, id);
          dv.setUint16(4, w, true); dv.setUint16(6, h, true); dv.setUint32(8, Math.round(chunk.timestamp / 1000) >>> 0, true);
          chunk.copyTo(new Uint8Array(buf, 12));
          ws.send(buf);
          cam.sent++;
        },
        error: (e) => { console.error('camera encoder', e); if (enc === cam.encoder) { cam.encoder = null; cam.keyNext = true; } },
      });
      try { enc.configure(config); } catch { try { enc.close(); } catch {} continue; }
      cam.encoder = enc; cam.encW = w; cam.encH = h; cam.codec = id; cam.keyNext = true;
      camReport();
      return true;
    }
    if (!cam.noEncoder) { cam.noEncoder = true; toast('This phone can\'t encode video for the PC', true, 'video-off'); }
    return false;
  }

  async function camFrame(f) {
    try {
      cam.frames++;
      const ws = S.ws;
      if (!cam.want || !ws || ws.readyState !== 1 || cam.encoding) return;
      const w = f.displayWidth & ~1, h = f.displayHeight & ~1;
      if (!cam.encoder || cam.encW !== w || cam.encH !== h) {
        cam.encoding = true;
        try { if (!(await camEncoder(w, h))) return; } finally { cam.encoding = false; }
      }
      // Network or encoder behind: skip this frame instead of building up delay.
      if (ws.bufferedAmount > 1500000 || cam.encoder.encodeQueueSize > 2) { cam.dropped++; return; }
      const now = performance.now();
      const key = cam.keyNext || now - cam.lastKeyAt > 2000;
      if (key) { cam.keyNext = false; cam.lastKeyAt = now; }
      cam.encoder.encode(f, { keyFrame: key });
    } catch (e) { console.error('camera frame', e); }
    finally { f.close(); }
  }

  function camUse(m) {
    const before = cam.want;
    cam.apps = m.apps || 0;
    cam.want = !!m.want;
    if (cam.want && !before) cam.keyNext = true;
    camShow(); refreshStates();
  }

  async function camAction(cmd, value) {
    if (cmd === 'toggle') return cam.on || cam.starting ? camStop(true) : camStart();
    if (cmd === 'start') return camStart();
    if (cmd === 'stop') return camStop(true);
    if (!cam.on) return;
    const t = cam.track;
    if (cmd === 'flip') {
      const facing = cam.facing === 'user' ? 'environment' : 'user';
      send({ t: 'cam:facing', facing }); // the PC keeps it as the camera to use from now on
      return camStart({ ...cam.opts, facing });
    }
    if (cmd === 'adj') { await camAdjust(value); camAdjRender(); return; }
    if (cmd === 'adjreset') return camAdjReset();
    if (cmd === 'focusAt') return value && camFocusAt(+value.x, +value.y);
    if (cmd === 'grid') { camGrid(value == null ? !cam.grid : !!value); camReport(); return; }
    try {
      if (cmd === 'torch') await camApply({ torch: value == null ? !t.getSettings().torch : !!value });
      if (cmd === 'zoom') await camApply({ zoom: Number(value) });
    } catch { toast(cmd === 'torch' ? 'This camera has no flashlight' : 'Zoom is not available', true); }
    camReport(); camShow();
  }

  // ---------- picture controls: exposure, focus, white balance, image ----------
  // Chrome's camera constraints. Each control only shows when this phone's camera offers it.
  // Settings are saved per camera (front / back) on the phone and come back next time.
  const ADJ_MODES = ['exposureMode', 'focusMode', 'whiteBalanceMode'];
  const ADJ_RANGES = ['exposureCompensation', 'exposureTime', 'iso', 'focusDistance', 'colorTemperature', 'brightness', 'contrast', 'saturation', 'sharpness'];
  const ADJ_MANUAL = { exposureTime: 'exposureMode', iso: 'exposureMode', focusDistance: 'focusMode', colorTemperature: 'whiteBalanceMode' };
  const ADJ_MODE_NAME = { continuous: 'Auto', manual: 'Manual', 'single-shot': 'Locked' };
  const camCaps = () => { try { return (cam.track && cam.track.getCapabilities && cam.track.getCapabilities()) || {}; } catch { return {}; } };
  // Some phones (Chrome on Android) report a manual mode as "none": show it as manual.
  const camSettings = () => {
    let s = {};
    try { s = { ...((cam.track && cam.track.getSettings()) || {}) }; } catch { return {}; }
    const caps = camCaps();
    for (const k of ADJ_MODES) if (s[k] === 'none' && Array.isArray(caps[k]) && caps[k].includes('manual')) s[k] = 'manual';
    return s;
  };
  const canFocusAt = () => { try { return !!navigator.mediaDevices.getSupportedConstraints().pointsOfInterest; } catch { return false; } };
  const ADJ_FMT = {
    exposureTime: (v) => { const s = v / 10000; return !(s > 0) ? '\u2013' : s >= 1 ? s.toFixed(1) + ' s' : '1/' + Math.round(1 / s); }, // 100 \u00b5s units
    iso: (v) => String(Math.round(v)),
    exposureCompensation: (v) => (v > 0 ? '+' : '') + (+v).toFixed(1) + ' EV',
    colorTemperature: (v) => Math.round(v) + ' K',
    focusDistance: (v) => (+v).toFixed(2),
  };
  const adjFmt = (k, v) => (v == null ? '\u2013' : (ADJ_FMT[k] || ((x) => String(Math.round(x * 10) / 10)))(v));

  function camAdjInfo() {
    const caps = camCaps(), set = camSettings(), c = {}, s = {};
    for (const k of ADJ_MODES) if (Array.isArray(caps[k]) && caps[k].some((m) => m !== 'none') && caps[k].length > 1) { c[k] = caps[k].filter((m) => ADJ_MODE_NAME[m]); s[k] = set[k]; }
    for (const k of ADJ_RANGES) if (caps[k] && caps[k].max > caps[k].min) { c[k] = { min: caps[k].min, max: caps[k].max, step: caps[k].step || 0 }; s[k] = set[k]; }
    // Shutter: 1/8 s at the slowest (slower only drops the frame rate), on a log scale.
    if (c.exposureTime) { c.exposureTime.min = Math.max(c.exposureTime.min, 1); c.exposureTime.max = Math.max(c.exposureTime.min * 2, Math.min(c.exposureTime.max, 1250)); c.exposureTime.log = true; }
    return { caps: c, set: s, focusAt: canFocusAt() };
  }

  // patch: any of the keys above. A manual value (shutter, ISO, focus distance, colour temperature) switches its mode to manual.
  async function camAdjust(patch, save = true) {
    const t = cam.track;
    if (!t || !patch) return;
    const caps = camCaps(), set = camSettings(), c = { ...patch };
    for (const [k, mode] of Object.entries(ADJ_MANUAL)) if (k in c && Array.isArray(caps[mode]) && caps[mode].includes('manual')) c[mode] = 'manual';
    // Going manual keeps today's values so the picture doesn't jump.
    if (c.exposureMode === 'manual') for (const k of ['exposureTime', 'iso']) if (!(k in c) && caps[k] && set[k] != null) c[k] = set[k];
    if (c.focusMode === 'manual' && !('focusDistance' in c) && caps.focusDistance && set.focusDistance != null) c.focusDistance = set.focusDistance;
    if (c.whiteBalanceMode === 'manual' && !('colorTemperature' in c) && caps.colorTemperature && set.colorTemperature != null) c.colorTemperature = set.colorTemperature;
    for (const k of ADJ_RANGES) if (k in c) { const r = caps[k]; if (!r || !isFinite(+c[k])) delete c[k]; else c[k] = Math.min(r.max, Math.max(r.min, +c[k])); }
    for (const k of ADJ_MODES) if (k in c && !(Array.isArray(caps[k]) && caps[k].includes(c[k]))) delete c[k];
    for (const k of Object.keys(c)) if (k !== 'pointsOfInterest' && !ADJ_MODES.includes(k) && !ADJ_RANGES.includes(k)) delete c[k];
    if (!Object.keys(c).length) return;
    // Chrome on Android can't leave manual white balance on a running camera: restart it (about a second),
    // it comes back with the other saved settings.
    const wbBack = c.whiteBalanceMode === 'continuous' && set.whiteBalanceMode === 'manual';
    const key = 'pdCamAdj:' + cam.facing;
    if (save || wbBack) {
      let s = {};
      try { s = JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch {}
      if (save) Object.assign(s, c);
      delete s.pointsOfInterest;
      if (s.focusMode === 'single-shot') delete s.focusMode;
      if (s.exposureMode === 'continuous') { delete s.exposureTime; delete s.iso; }
      if (s.focusMode === 'continuous') delete s.focusDistance;
      if (wbBack || s.whiteBalanceMode === 'continuous') { delete s.whiteBalanceMode; delete s.colorTemperature; }
      try { localStorage.setItem(key, JSON.stringify(s)); } catch {}
    }
    if (wbBack) { await camStart({ ...cam.opts, restart: true }); return; }
    try { await camApply(c); } catch (e) { console.warn('camera adjust', e); }
    clearTimeout(cam.adjRepT);
    cam.adjRepT = setTimeout(() => camReport(), 150);
  }

  // applyConstraints replaces every constraint, so always send the whole set:
  // resolution + frame rate, zoom, torch and every picture setting made so far.
  async function camApply(patch) {
    const t = cam.track;
    if (!t) return;
    const next = { ...(cam.cons || {}), ...patch };
    // Back to auto: forget that mode's manual values.
    if (patch.exposureMode && patch.exposureMode !== 'manual') { delete next.exposureTime; delete next.iso; }
    if (patch.focusMode && patch.focusMode !== 'manual') delete next.focusDistance;
    if (patch.whiteBalanceMode && patch.whiteBalanceMode !== 'manual') delete next.colorTemperature;
    if (patch.focusMode === 'manual' || patch.exposureMode) delete next.pointsOfInterest; // a new mode forgets the tapped spot
    await t.applyConstraints({ ...(cam.base || {}), advanced: [next] });
    if (next.focusMode === 'single-shot') delete next.focusMode;
    cam.cons = next;
  }

  async function camAdjReset() {
    try { localStorage.removeItem('pdCamAdj:' + cam.facing); } catch {}
    const caps = camCaps(), d = cam.adjDefaults || {}, c = {};
    for (const k of ADJ_MODES) if (Array.isArray(caps[k])) c[k] = caps[k].includes('continuous') ? 'continuous' : d[k];
    for (const k of ['exposureCompensation', 'brightness', 'contrast', 'saturation', 'sharpness']) if (d[k] != null) c[k] = d[k];
    if (caps.exposureCompensation && c.exposureCompensation == null) c.exposureCompensation = 0;
    await camAdjust(c, false);
    camAdjRender();
    toast('Camera back to automatic', false, 'rotate-ccw');
  }

  // Tap to focus (and meter the light) on a point. x, y: 0..1 in the camera's own picture.
  async function camFocusAt(x, y, px, py) {
    if (!cam.on || !canFocusAt() || !(x >= 0 && x <= 1 && y >= 0 && y <= 1)) return;
    // Autofocus around that point (and meter the light there). "single-shot" (focus once and lock) is
    // accepted but ignored by Chrome on many Android phones, so keep focusing continuously on the spot.
    const caps = camCaps(), c = { pointsOfInterest: [{ x, y }] };
    if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) c.focusMode = 'continuous';
    if (px == null) { // from the PC: show the ring where that point is on this screen
      const r = camVideoRect();
      if (r) { px = r.x + (cam.facing === 'user' ? 1 - x : x) * r.w; py = r.y + y * r.h; }
    }
    if (px != null) {
      const ring = h('div', { class: 'camring', style: { left: px + 'px', top: py + 'px' } });
      $('#cam').append(ring);
      setTimeout(() => ring.remove(), 1600);
    }
    await camAdjust(c, false);
    if (cam.adjOpen) camAdjRender();
  }
  // Where the picture sits on the screen (the video is letterboxed to fit).
  function camVideoRect() {
    const v = $('#camVideo');
    if (!v || !v.videoWidth) return null;
    const r = v.getBoundingClientRect(), sc = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const w = v.videoWidth * sc, hh = v.videoHeight * sc;
    return { x: r.left + (r.width - w) / 2, y: r.top + (r.height - hh) / 2, w, h: hh };
  }
  $('#camVideo').addEventListener('click', (e) => {
    if (!cam.on || cam.dim) return;
    if (cam.adjOpen) { cam.adjOpen = false; camAdjRender(); camShow(); return; } // first tap closes the settings
    const r = camVideoRect();
    if (!r) return;
    let x = (e.clientX - r.x) / r.w;
    const y = (e.clientY - r.y) / r.h;
    if (cam.facing === 'user') x = 1 - x; // the selfie view is mirrored on screen
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    if (!canFocusAt() || !camCaps().focusMode) { toast('This camera has fixed focus', true); return; }
    camFocusAt(x, y, e.clientX, e.clientY);
  });

  // Rule-of-thirds grid over the picture, on the phone only (not sent to the PC).
  function camGrid(on) {
    cam.grid = !!on;
    try { localStorage.setItem('pdCamGrid', cam.grid ? '1' : ''); } catch {}
    let g = $('#camGrid');
    if (!g) { g = h('div', { id: 'camGrid' }); $('#camVideo').after(g); }
    g.hidden = !cam.grid;
    camGridPlace();
  }
  function camGridPlace() {
    const g = $('#camGrid'), r = camVideoRect();
    if (!g || !r) return;
    const box = $('#cam').getBoundingClientRect();
    Object.assign(g.style, { left: r.x - box.left + 'px', top: r.y - box.top + 'px', width: r.w + 'px', height: r.h + 'px' });
  }
  try { cam.grid = !!localStorage.getItem('pdCamGrid'); } catch {}
  addEventListener('resize', () => setTimeout(camGridPlace, 100));

  // The settings sheet on the phone.
  function camAdjRender() {
    let p = $('#camAdj');
    $('#cam').classList.toggle('adjopen', !!(cam.adjOpen && cam.on));
    if (!cam.adjOpen || !cam.on) { if (p) p.hidden = true; return; }
    if (!p) {
      p = h('div', { id: 'camAdj' });
      ['pointerdown', 'click'].forEach((ev) => p.addEventListener(ev, (e) => { e.stopPropagation(); cam.lastTouch = Date.now(); }));
      $('#cam').append(p);
    }
    p.hidden = false;
    const { caps: c, set: s, focusAt } = camAdjInfo();
    const timers = {};
    const modes = (k) => c[k] ? h('div', { class: 'adjseg' }, ...c[k].filter((m) => m !== 'single-shot' || s[k] === m).map((m) => h('button', {
      class: s[k] === m ? 'on' : '', onclick: async () => { await camAdjust({ [k]: m }); camAdjRender(); } }, ADJ_MODE_NAME[m]))) : null;
    const slider = (k, label) => {
      const r = c[k];
      if (!r) return null;
      const val = Math.min(r.max, Math.max(r.min, s[k] != null ? s[k] : r.min));
      // log sliders run 0..1000 and map onto min..max
      const toV = (p) => r.log ? r.min * Math.pow(r.max / r.min, p / 1000) : p;
      const toP = (v) => r.log ? Math.round(1000 * Math.log(v / r.min) / Math.log(r.max / r.min)) : v;
      const out = h('output', null, adjFmt(k, val));
      const inp = r.log ? h('input', { type: 'range', min: 0, max: 1000, step: 1, value: toP(val) })
        : h('input', { type: 'range', min: r.min, max: r.max, step: r.step || (r.max - r.min) / 100, value: val });
      inp.addEventListener('input', () => {
        const v = toV(+inp.value);
        out.textContent = adjFmt(k, v);
        clearTimeout(timers[k]);
        timers[k] = setTimeout(() => camAdjust({ [k]: v }), 60);
      });
      return h('label', { class: 'adjrow' }, h('span', null, label), inp, out);
    };
    const sec = (icon, title, ...kids) => { kids = kids.flat().filter(Boolean); return kids.length ? h('div', { class: 'adjsec' }, h('h4', null, ic(icon), title), ...kids) : null; };
    const expManual = s.exposureMode === 'manual' || !c.exposureMode;
    const parts = [
      sec('sun', 'Exposure', modes('exposureMode'), expManual ? [slider('exposureTime', 'Shutter'), slider('iso', 'ISO')] : null,
        !expManual || !c.exposureTime ? slider('exposureCompensation', 'Brightness') : null),
      sec('focus', 'Focus', modes('focusMode'), s.focusMode === 'manual' ? slider('focusDistance', 'Distance') : null,
        focusAt && c.focusMode ? h('small', null, 'Tap the picture to focus on that spot.') : null),
      sec('thermometer', 'White balance', modes('whiteBalanceMode'), s.whiteBalanceMode === 'manual' || !c.whiteBalanceMode ? slider('colorTemperature', 'Warmth') : null),
      sec('sliders-horizontal', 'Image', slider('brightness', 'Brightness'), slider('contrast', 'Contrast'), slider('saturation', 'Colour'), slider('sharpness', 'Sharpness')),
    ].filter(Boolean);
    p.replaceChildren(
      h('div', { class: 'adjhead' }, h('b', null, 'Picture'), h('button', { class: 'x', 'aria-label': 'Close', onclick: () => { cam.adjOpen = false; camAdjRender(); camShow(); } }, ic('x'))),
      ...(parts.length ? parts : [h('small', null, 'This camera doesn\u2019t offer manual controls in Chrome.')]),
      h('div', { class: 'adjfoot' },
        h('button', { class: cam.grid ? 'on' : '', onclick: () => { camGrid(!cam.grid); camReport(); camAdjRender(); } }, ic('grid-3x3'), 'Grid'),
        parts.length ? h('button', { onclick: () => camAdjReset() }, ic('rotate-ccw'), 'All auto') : null));
  }

  // The camera screen (with the deck hidden behind it).
  function camShow(starting) {
    const el = $('#cam');
    const visible = (cam.on || cam.starting) && cam.view;
    el.hidden = !visible;
    el.classList.toggle('selfie', cam.facing === 'user');
    updateHud();
    if (!visible) { cam.adjOpen = false; camAdjRender(); return; }
    camGrid(cam.grid);
    const st = $('#camStatus');
    const live = cam.on && cam.apps > 0;
    st.className = 'campill' + (live ? ' live' : cam.on ? ' ready' : '');
    st.replaceChildren(h('i'), starting || (!cam.on ? 'Starting camera\u2026' : live ? 'Live on your PC' + (cam.apps > 1 ? ' \u00b7 ' + cam.apps + ' apps' : '') : 'Ready \u00b7 pick \u201cPhoneDeck Camera\u201d in your video app'));
    const set = cam.track ? cam.track.getSettings() : {};
    const portrait = (set.width || 0) && (set.height || 0) > (set.width || 0);
    const hint = $('#camHint');
    hint.hidden = !(cam.on && portrait);
    hint.textContent = 'Turn the phone sideways for a wider picture';
    let caps = {};
    try { caps = (cam.track && cam.track.getCapabilities && cam.track.getCapabilities()) || {}; } catch {}
    const bar = $('#camBar');
    const btn = (icon, title, fn, cls) => h('button', { class: cls || '', title, 'aria-label': title, onclick: (e) => { e.stopPropagation(); fn(); } }, ic(icon));
    const zoom = caps.zoom && caps.zoom.max > caps.zoom.min ? h('label', { class: 'zoom', onclick: (e) => e.stopPropagation() }, ic('zoom-in'),
      h('input', { type: 'range', min: caps.zoom.min, max: caps.zoom.max, step: caps.zoom.step || 0.1, value: set.zoom || caps.zoom.min, oninput: (e) => camAction('zoom', e.target.value) })) : null;
    bar.replaceChildren(...[
      btn('layout-grid', 'Back to the deck (camera stays on)', () => { cam.view = false; camShow(); }),
      btn('switch-camera', 'Switch camera', () => camAction('flip')),
      caps.torch ? btn('flashlight', 'Flashlight', () => camAction('torch'), set.torch ? 'on' : '') : null,
      zoom,
      btn('sliders-horizontal', 'Picture settings: exposure, focus, white balance', () => { cam.adjOpen = !cam.adjOpen; camAdjRender(); camShow(); }, cam.adjOpen ? 'on' : ''),
      btn('moon', 'Dim the screen', () => camDim(true)),
      btn('video-off', 'Stop the camera', () => camStop(true), 'stop'),
    ].filter(Boolean));
  }
  function camDim(on) {
    cam.dim = on;
    $('#camDim').hidden = !on;
    cam.lastTouch = Date.now();
  }
  $('#camDim').addEventListener('click', () => camDim(false));
  $('#cam').addEventListener('pointerdown', () => { cam.lastTouch = Date.now(); });
  // Save battery and heat on long calls: dim after a minute without touches while an app is using it.
  setInterval(() => { if (cam.on && cam.view && !cam.dim && cam.apps > 0 && Date.now() - cam.lastTouch > 60000) camDim(true); }, 5000);
  document.addEventListener('visibilitychange', () => {
    send({ t: 'info', info: { visible: document.visibilityState === 'visible' } }); // the PC starts the camera on a visible tab
    // Coming back to the page: Chrome may have stopped the camera while it was hidden.
    if (document.visibilityState === 'visible' && cam.on && cam.track && cam.track.readyState === 'ended') camStart(cam.opts);
    if (document.visibilityState === 'visible' && cam.on) cam.keyNext = true;
  });
  window.pdCamTrack = () => cam.track; // DevTools: inspect the camera track
  window.pdCam = () => ({ on: cam.on, want: cam.want, apps: cam.apps, frames: cam.frames, sent: cam.sent, dropped: cam.dropped, codec: cam.codec, size: cam.encW + 'x' + cam.encH, facing: cam.facing, buffered: S.ws && S.ws.bufferedAmount });

  // ---------- HUD ----------
  function updateHud() {
    const hud = $('#hud');
    const R = S.config && S.config.rotate;
    hud.replaceChildren(...[
      S.locked && R && R.enabled ? h('span', { class: 'pill' }, ic('lock'), 'Locked') : null,
      S.speakerOn ? h('button', { class: 'pill', 'data-spk': '', onclick: () => (sp.ctx ? stopSpeaker() : startSpeaker()) }, ic(sp.ctx ? 'volume-2' : 'volume-x'), sp.ctx ? 'Speaker' : 'Tap to resume') : null,
      !PREVIEW && S.connected && S.via === 'wifi' ? h('span', { class: 'pill', title: 'Wi-Fi' }, ic('wifi')) : null,
      mic.on ? h('button', { class: 'pill' + (mic.muted ? '' : ' camon'), onclick: micMute }, ic(mic.muted ? 'mic-off' : 'mic'), mic.muted ? 'Mic muted' : 'Mic on') : null,
      (cam.on || cam.starting) && !cam.view ? h('button', { class: 'pill camon', onclick: () => { cam.view = true; camShow(); } }, ic('video'), 'Camera on') : null,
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
  // The PC asks for full screen (after unlocking the phone at PC start-up). Chrome
  // allows it only inside a real tap, so cover the page with a catcher (nothing
  // underneath can be pressed) and tell the PC; it then taps the screen over USB.
  document.addEventListener('fullscreenchange', () => send({ t: 'info', info: { fs: !!document.fullscreenElement } }));
  function armFullscreen() {
    if (PREVIEW || document.fullscreenElement || standalone || !document.documentElement.requestFullscreen || document.visibilityState !== 'visible') return;
    let el = $('#fsCatch');
    if (!el) {
      el = h('div', { id: 'fsCatch' }, h('div', null, ic('maximize'), 'Going full screen…'));
      document.body.append(el);
    }
    const done = () => { clearTimeout(el._t); el.remove(); };
    el.onpointerup = async (e) => {
      e.preventDefault(); e.stopPropagation();
      try { await document.documentElement.requestFullscreen({ navigationUI: 'hide' }); } catch {}
      done();
      requestWake();
    };
    el.onpointerdown = (e) => { e.preventDefault(); e.stopPropagation(); };
    clearTimeout(el._t);
    el._t = setTimeout(done, 6000); // never block the deck if the tap does not come
    send({ t: 'fs:armed' });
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
    if (on && (mic.on || mic.starting)) micStop(false); // nobody is listening: let go of the microphone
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
