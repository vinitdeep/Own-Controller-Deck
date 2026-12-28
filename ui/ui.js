/* PhoneDeck configurator (runs inside the Electron window; window.pd = IPC bridge) */
(() => {
  'use strict';
  const pd = window.pd;
  const $ = (s, el = document) => el.querySelector(s);

  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) { if (sk.startsWith('--')) el.style.setProperty(sk, sv); else el.style[sk] = sv; } }
      else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k === 'value') el.value = v;
      else if (k === 'checked') el.checked = !!v;
      else el.setAttribute(k, v === true ? '' : v);
    }
    for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid.nodeType ? kid : document.createTextNode(kid));
    return el;
  }
  const ic = (n) => h('span', { class: 'ic', style: { '--m': 'url(/lucide/' + n + '.svg)' } });
  const clone = (o) => JSON.parse(JSON.stringify(o));
  const uid = () => Math.random().toString(16).slice(2, 12);

  // ---------------------------------------------------------------------------
  const U = {
    state: null, cfg: null, view: 'deck', pageId: null, selId: null, folderId: null,
    undo: [], redo: [], lastKey: null, lastAt: 0, apps: null, previewReady: false, testMode: false,
    device: localStorage.getItem('pd_device') || 'realme',
    iconQuery: '', iconTab: null, lucideTags: null, recording: false,
    sceneId: null, stepOpen: new Set(), sceneState: {}, monitors: null, browsers: null, audioDevs: {}, runningApps: null,
  };

  const DEVICES = {
    realme: { name: 'Phone · landscape', w: 780, h: 360 },
    realmeP: { name: 'Phone · portrait', w: 360, h: 780 },
    phone: { name: 'Phone 16:9', w: 640, h: 360 },
    tablet: { name: 'Tablet', w: 1280, h: 800 },
  };

  // ---------- toast ----------
  let tt = null;
  function toast(msg, err) {
    const t = $('#uiToast');
    t.replaceChildren(ic(err ? 'circle-alert' : 'check'), msg);
    t.className = 'show' + (err ? ' err' : '');
    clearTimeout(tt); tt = setTimeout(() => { t.className = ''; }, 2400);
  }

  // ---------- config editing with undo ----------
  function commit(mut, key) {
    const before = JSON.stringify(U.cfg);
    const now = Date.now();
    const coalesce = key && key === U.lastKey && now - U.lastAt < 1200;
    mut(U.cfg);
    if (JSON.stringify(U.cfg) === before) return;
    if (!coalesce) { U.undo.push(before); if (U.undo.length > 80) U.undo.shift(); U.redo = []; }
    U.lastKey = key || null; U.lastAt = now;
    save();
    renderTop();
  }
  // Echoes of our own saves come back from the main process; ignore them while saves are in flight.
  let pending = 0;
  function save() { pending++; pd.setConfig(U.cfg).finally(() => { pending--; }); }
  function undo() { if (!U.undo.length) return; U.redo.push(JSON.stringify(U.cfg)); U.cfg = JSON.parse(U.undo.pop()); U.lastKey = null; save(); afterExternal(); }
  function redo() { if (!U.redo.length) return; U.undo.push(JSON.stringify(U.cfg)); U.cfg = JSON.parse(U.redo.pop()); U.lastKey = null; save(); afterExternal(); }
  function afterExternal() {
    if (!U.cfg.pages.find((p) => p.id === U.pageId)) U.pageId = U.cfg.pages[0] && U.cfg.pages[0].id;
    if (U.selId && !findBtn(U.selId)) U.selId = null;
    if (U.folderId && !findBtn(U.folderId)) U.folderId = null;
    renderAll();
  }

  // ---------- model helpers ----------
  const page = (id = U.pageId) => U.cfg.pages.find((p) => p.id === id);
  function walk(list, fn, parent) {
    for (let i = 0; i < (list || []).length; i++) {
      const b = list[i];
      if (!b) continue;
      if (fn(b, list, i, parent)) return true;
      if (b.action && b.action.type === 'folder' && walk(b.action.buttons, fn, b)) return true;
    }
    return false;
  }
  function findBtn(id) {
    let out = null;
    for (const p of U.cfg.pages) if (p.type === 'deck') walk(p.buttons, (b, list, i, parent) => { if (b.id === id) { out = { b, list, i, page: p, parent }; return true; } });
    // Scene steps look like buttons (id, label, icon, action) so the same editors work on them.
    if (!out) for (const sc of U.cfg.scenes || []) { const i = (sc.steps || []).findIndex((st) => st && st.id === id); if (i >= 0) { out = { b: sc.steps[i], list: sc.steps, i, scene: sc }; break; } }
    return out;
  }
  const findScene = (id) => (U.cfg.scenes || []).find((x) => x.id === id);
  function container(where) {
    if (where.folderId) { const f = findBtn(where.folderId); if (!f) return null; f.b.action.buttons = f.b.action.buttons || []; return f.b.action.buttons; }
    const p = page(where.pageId); if (!p) return null; p.buttons = p.buttons || []; return p.buttons;
  }
  function trim(list) { while (list.length && !list[list.length - 1]) list.pop(); }

  // ---------- catalogs ----------
  const PAGE_TYPES = {
    deck: { name: 'Buttons', icon: 'layout-grid', color: '#4f8cff', desc: 'A grid of buttons: apps, websites, shortcuts, OBS, media.' },
    clock: { name: 'Clock', icon: 'clock', color: '#8b5cf6', desc: 'Big digital, analog or minimal clock, plus world times.' },
    weather: { name: 'Weather', icon: 'cloud-sun', color: '#0ea5e9', desc: 'Current weather, feels-like, wind and the next hours.' },
    forecast: { name: 'Weekly forecast', icon: 'calendar-days', color: '#06b6d4', desc: '3, 5 or 7 days as a list, cards or a chart.' },
    hardware: { name: 'Hardware monitor', icon: 'cpu', color: '#22c55e', desc: 'Live CPU, GPU, temps, RAM, network and disks.' },
    nowplaying: { name: 'Now playing', icon: 'disc-3', color: '#ec4899', desc: 'Song or YouTube video with cover art and controls.' },
    visualizer: { name: 'Audio visualizer', icon: 'audio-waveform', color: '#f97316', desc: 'Bars, ring or wave that move with your PC\'s sound.' },
    speaker: { name: 'Phone speaker', icon: 'speaker', color: '#14b8a6', desc: 'Play your PC\'s sound through the phone.' },
    mirror: { name: 'Screen mirror', icon: 'cast', color: '#6366f1', desc: 'Show a PC screen or window (e.g. a YouTube video) on the phone.' },
    dashboard: { name: 'Widgets', icon: 'layout-dashboard', color: '#eab308', desc: 'Ready-made widget board: Gamer or Productivity.' },
  };

  const ACTIONS = [
    { type: 'app', name: 'Open app', icon: 'app-window' },
    { type: 'website', name: 'Website', icon: 'globe' },
    { type: 'scene', name: 'Scene', icon: 'layers' },
    { type: 'hotkey', name: 'Shortcut', icon: 'keyboard' },
    { type: 'media', name: 'Media', icon: 'music-2' },
    { type: 'obs', name: 'OBS', icon: 'radio' },
    { type: 'terminal', name: 'Terminal', icon: 'square-terminal' },
    { type: 'window', name: 'Window', icon: 'panels-top-left' },
    { type: 'system', name: 'System', icon: 'monitor-cog' },
    { type: 'text', name: 'Type text', icon: 'type' },
    { type: 'sound', name: 'Sound', icon: 'audio-lines' },
    { type: 'audiodev', name: 'Audio device', icon: 'headphones' },
    { type: 'folder', name: 'Folder', icon: 'folder' },
    { type: 'page', name: 'Go to page', icon: 'book-open' },
    { type: 'file', name: 'File / folder', icon: 'file' },
    { type: 'command', name: 'Command', icon: 'terminal' },
    { type: 'volume', name: 'Set volume', icon: 'volume-2' },
    { type: 'timer', name: 'Timer', icon: 'timer' },
    { type: 'stopwatch', name: 'Stopwatch', icon: 'watch' },
    { type: 'counter', name: 'Counter', icon: 'hash' },
    { type: 'camera', name: 'Phone camera', icon: 'video' },
    { type: 'phonemic', name: 'Phone mic', icon: 'mic' },
  ];
  const PHONEMIC = { toggle: ['Phone mic on / off', 'mic'], mute: ['Mute phone mic', 'mic-off'], start: ['Start phone mic', 'mic'], stop: ['Stop phone mic', 'mic-off'] };
  const CAMERA = { toggle: ['Phone camera on / off', 'video'], start: ['Start phone camera', 'video'], stop: ['Stop phone camera', 'video-off'], flip: ['Switch phone camera', 'switch-camera'] };
  // Actions a scene step can't be (they only make sense as a button on the phone).
  const PHONE_ONLY = ['folder', 'page', 'timer', 'stopwatch', 'counter'];
  const WINDOW = {
    maximize: ['Maximize / restore', 'maximize-2'], minimize: ['Minimize', 'minimize-2'], left: ['Snap left half', 'panel-left'], right: ['Snap right half', 'panel-right'],
    top: ['Snap top half', 'panel-top'], bottom: ['Snap bottom half', 'panel-bottom'], center: ['Center', 'square'], nextscreen: ['Move to next screen', 'monitor-up'],
    prevscreen: ['Move to previous screen', 'monitor-down'], ontop: ['Always on top (on/off)', 'pin'], close: ['Close window', 'x'],
  };
  const AREA_OPTS = [
    ['none', 'Don\'t move', null], ['max', 'Maximized', [0, 0, 1, 1]], ['full', 'Fill screen', [0, 0, 1, 1]],
    ['left', 'Left ½', [0, 0, 0.5, 1]], ['right', 'Right ½', [0.5, 0, 0.5, 1]], ['top', 'Top ½', [0, 0, 1, 0.5]], ['bottom', 'Bottom ½', [0, 0.5, 1, 0.5]],
    ['top-left', 'Top-left ¼', [0, 0, 0.5, 0.5]], ['top-right', 'Top-right ¼', [0.5, 0, 0.5, 0.5]], ['bottom-left', 'Bottom-left ¼', [0, 0.5, 0.5, 0.5]], ['bottom-right', 'Bottom-right ¼', [0.5, 0.5, 0.5, 0.5]],
    ['left-third', 'Left ⅓', [0, 0, 1 / 3, 1]], ['center-third', 'Middle ⅓', [1 / 3, 0, 1 / 3, 1]], ['right-third', 'Right ⅓', [2 / 3, 0, 1 / 3, 1]],
    ['left-two-thirds', 'Left ⅔', [0, 0, 2 / 3, 1]], ['right-two-thirds', 'Right ⅔', [1 / 3, 0, 2 / 3, 1]], ['center', 'Centered', [0.15, 0.1, 0.7, 0.8]], ['min', 'Minimized', null],
  ];
  const LAUNCHES = ['app', 'terminal', 'website', 'file', 'command'];
  const SCENE_ICONS = ['layers', 'code', 'clapperboard', 'radio', 'video', 'gamepad-2', 'briefcase', 'music', 'book-open', 'coffee', 'monitor', 'rocket', 'church', 'mic', 'headphones', 'sparkles'];
  const MEDIA = { playpause: ['Play / Pause', 'play'], next: ['Next', 'skip-forward'], prev: ['Previous', 'skip-back'], stop: ['Stop', 'square'], volup: ['Volume +', 'volume-2'], voldown: ['Volume −', 'volume-1'], mute: ['Mute', 'volume-x'], micmute: ['Mic mute', 'mic-off'] };
  const SYSTEM = { lock: ['Lock PC', 'lock'], sleep: ['Sleep', 'moon'], shutdown: ['Shut down', 'power'], restart: ['Restart', 'rotate-ccw'], signout: ['Sign out', 'log-out'], desktop: ['Show desktop', 'monitor'], taskmgr: ['Task Manager', 'activity'], snip: ['Screenshot', 'scan'], settings: ['Settings', 'settings'], emptybin: ['Empty Recycle Bin', 'trash-2'] };
  const OBS = { scene: ['Switch scene', 'clapperboard'], stream: ['Start / stop stream', 'radio-tower'], record: ['Start / stop recording', 'circle-dot'], pause: ['Pause recording', 'pause'], mute: ['Mute / unmute audio', 'mic-off'], virtualcam: ['Virtual camera', 'webcam'], replay: ['Save replay', 'history'], studio: ['Studio mode', 'columns-2'] };
  const HOTKEY_PRESETS = [
    ['Copy', ['ctrl', 'c'], 'copy'], ['Paste', ['ctrl', 'v'], 'clipboard-paste'], ['Undo', ['ctrl', 'z'], 'undo-2'], ['Redo', ['ctrl', 'y'], 'redo-2'],
    ['Save', ['ctrl', 's'], 'save'], ['Screenshot', ['win', 'shift', 's'], 'scan'], ['Show desktop', ['win', 'd'], 'monitor'], ['Task view', ['win', 'tab'], 'layout-panel-top'],
    ['Lock', ['win', 'l'], 'lock'], ['File Explorer', ['win', 'e'], 'folder-open'], ['Emoji panel', ['win', '.'], 'smile'], ['Clipboard history', ['win', 'v'], 'clipboard-list'],
    ['Mute in Teams / Meet', ['ctrl', 'shift', 'm'], 'mic-off'], ['Discord mute', ['ctrl', 'shift', 'm'], 'mic-off'], ['Alt + Tab', ['alt', 'tab'], 'arrow-left-right'], ['Close window', ['alt', 'f4'], 'x'],
    ['New tab', ['ctrl', 't'], 'plus'], ['Reopen tab', ['ctrl', 'shift', 't'], 'rotate-ccw'], ['Game Bar', ['win', 'g'], 'gamepad-2'], ['Record clip (Game Bar)', ['win', 'alt', 'r'], 'circle-dot'],
  ];
  const WEB_PRESETS = [['YouTube', 'https://www.youtube.com', '▶️'], ['Gmail', 'https://mail.google.com', '📧'], ['ChatGPT', 'https://chatgpt.com', '🤖'], ['Claude', 'https://claude.ai', '✳️'], ['Discord', 'https://discord.com/app', '🎮'], ['Spotify', 'https://open.spotify.com', '🎵'], ['WhatsApp', 'https://web.whatsapp.com', '💬'], ['Google Drive', 'https://drive.google.com', '📁']];
  const COLORS = ['#ef4444', '#f97316', '#f59e0b', '#eab308', '#22c55e', '#10b981', '#14b8a6', '#06b6d4', '#0ea5e9', '#3b82f6', '#6366f1', '#8b5cf6', '#a855f7', '#ec4899', '#64748b', '#1e293b'];
  const POPULAR_ICONS = ['play', 'pause', 'skip-forward', 'skip-back', 'volume-2', 'volume-x', 'mic', 'mic-off', 'video', 'video-off', 'camera', 'radio', 'radio-tower', 'circle-dot', 'clapperboard', 'monitor', 'gamepad-2', 'headphones', 'music', 'disc-3', 'tv', 'cast', 'globe', 'mail', 'message-circle', 'app-window', 'folder', 'folder-open', 'file', 'image', 'terminal', 'code', 'keyboard', 'mouse', 'lock', 'power', 'moon', 'sun', 'settings', 'wrench', 'zap', 'star', 'heart', 'bell', 'calendar', 'clock', 'timer', 'calculator', 'scan', 'copy', 'clipboard-paste', 'save', 'download', 'upload', 'trash-2', 'search', 'house', 'lightbulb', 'coffee', 'rocket', 'sparkles', 'flame', 'bot', 'brain', 'shopping-cart', 'church', 'book-open', 'cross', 'smile', 'thumbs-up', 'party-popper', 'layout-grid'];
  const EMOJI = '🎮 🕹️ 🎧 🎤 🎵 🎶 🎬 📷 📹 🎥 🔴 🟢 🟡 🔵 ⚫ ⚪ ⭐ 🔥 ⚡ 💡 🚀 💻 🖥️ ⌨️ 🖱️ 📱 🔊 🔇 🔈 ⏯️ ⏭️ ⏮️ ⏹️ ⏺️ 📁 📂 📄 📝 📌 📎 ✂️ 🔒 🔓 🔑 ⚙️ 🛠️ 🧰 🔍 💬 📧 📞 📅 ⏰ ⏱️ ☕ 🍕 🍔 🎉 🎁 ❤️ 💜 💙 💚 🧡 💛 👍 👏 🙏 😀 😂 😎 🤖 👾 🐱 🐶 🦄 🌈 ☀️ 🌙 ☁️ 🌧️ ❄️ 🌍 🏠 🛒 💰 📈 📊 🧠 ✅ ❌ ⚠️ ➕ ➖ ✳️ ▶️ ⏸️ 🔁 🔀 📺 📻 🎙️ 🎚️ 🎛️ 🖨️ 💾 🗑️ 🧹 ✝️ ⛪ 📖 🕊️ 🎹 🎸 🥁 🎺 🎻'.split(' ');

  function autoFor(a) {
    if (!a) return null;
    switch (a.type) {
      case 'media': return MEDIA[a.cmd] && { label: MEDIA[a.cmd][0], icon: MEDIA[a.cmd][1] };
      case 'system': return SYSTEM[a.cmd] && { label: SYSTEM[a.cmd][0], icon: SYSTEM[a.cmd][1] };
      case 'obs': return OBS[a.cmd] && { label: a.cmd === 'scene' || a.cmd === 'mute' ? (a.target || OBS[a.cmd][0]) : OBS[a.cmd][0], icon: OBS[a.cmd][1] };
      case 'folder': return { label: 'Folder', icon: 'folder' };
      case 'website': return { label: 'Website', icon: 'globe' };
      case 'hotkey': return { label: 'Shortcut', icon: 'keyboard' };
      case 'text': return { label: 'Type text', icon: 'type' };
      case 'page': return { label: 'Go to page', icon: 'book-open' };
      case 'file': return { label: 'Open file', icon: 'file' };
      case 'command': return { label: 'Command', icon: 'terminal' };
      case 'volume': return { label: 'Volume ' + (a.value ?? 50) + '%', icon: 'volume-2' };
      case 'app': return { label: 'App', icon: 'app-window' };
      case 'terminal': return { label: a.title || 'Terminal', icon: 'square-terminal' };
      case 'window': return WINDOW[a.cmd] && { label: WINDOW[a.cmd][0], icon: WINDOW[a.cmd][1] };
      case 'scene': { const sc = findScene(a.sceneId); return { label: sc ? sc.name : 'Scene', icon: sc && sc.icon ? sc.icon : 'layers' }; }
      case 'sound': return a.cmd === 'stop' ? { label: 'Stop sounds', icon: 'volume-x' } : { label: a.name || 'Sound', icon: 'audio-lines' };
      case 'audiodev': return { label: a.deviceName ? a.deviceName.replace(/\s*\(.*\)\s*$/, '') : 'Audio device', icon: a.flow === 1 ? 'mic' : 'headphones' };
      case 'timer': return { label: 'Timer', icon: 'timer' };
      case 'stopwatch': return { label: 'Stopwatch', icon: 'watch' };
      case 'counter': return { label: 'Counter', icon: 'hash' };
      case 'wait': return { label: 'Wait ' + (a.seconds || 1) + ' s', icon: 'hourglass' };
      case 'phonemic': return PHONEMIC[a.cmd] && { label: a.cmd === 'toggle' ? 'Phone mic' : PHONEMIC[a.cmd][0], icon: PHONEMIC[a.cmd][1] };
      case 'camera': return CAMERA[a.cmd] && { label: a.cmd === 'toggle' ? 'Webcam' : CAMERA[a.cmd][0], icon: CAMERA[a.cmd][1] };
    }
    return null;
  }
  // Update label/icon if the user hasn't customised them.
  function applyAuto(b, prevAction, extra = {}) {
    const prev = autoFor(prevAction) || {};
    const next = autoFor(b.action) || {};
    const isAutoLabel = !b.label || b.label === 'New button' || b.label === prev.label || b.label === prev._label;
    const isAutoIcon = !b.icon || !b.icon.value || (b.icon.kind === 'lucide' && (b.icon.value === prev.icon || b.icon.value === 'sparkles'));
    if (extra.label && (isAutoLabel || extra.forceLabel)) b.label = extra.label;
    else if (isAutoLabel && next.label) b.label = next.label;
    if (extra.icon && (isAutoIcon || extra.forceIcon)) b.icon = extra.icon;
    else if (isAutoIcon && next.icon) b.icon = { kind: 'lucide', value: next.icon };
  }

  // ===========================================================================
  //  RENDER
  // ===========================================================================
  function renderAll() { renderNav(); renderTop(); renderStage(); renderInspector(); renderPanel(); }

  // ---------- nav ----------
  const NAV = [['deck', 'Deck', 'layout-grid'], ['scenes', 'Scenes', 'layers'], ['look', 'Look', 'palette'], ['connect', 'Connect phone', 'smartphone'], ['camera', 'Camera', 'video'], ['mic', 'Microphone', 'mic'], ['integrations', 'Integrations', 'plug'], ['settings', 'Settings', 'settings']];
  function renderNav() {
    $('#navItems').replaceChildren(...NAV.map(([id, name, icon]) => h('button', { class: 'navbtn' + (U.view === id ? ' on' : ''), onclick: () => setView(id) }, ic(icon), name)));
    const S = U.state;
    const phones = S.phones || [];
    const usb = (S.devices || []).filter((d) => d.state === 'device');
    const unauth = (S.devices || []).some((d) => d.state === 'unauthorized');
    const obsS = S.obs || {};
    $('#navStatus').replaceChildren(h('div', { class: 'statcard' },
      h('div', { class: 'row' }, h('span', { class: 'dot ' + (phones.length ? 'ok' : unauth ? 'warn' : '') }),
        phones.length ? phones.length + (phones.length > 1 ? ' phones' : ' phone') + ' connected' : unauth ? 'Tap “Allow” on your phone' : usb.length ? 'Opening deck on phone…' : 'No phone connected'),
      usb.length ? h('div', { class: 'row', style: { color: 'var(--muted)' } }, ic('usb'), usb.map((d) => d.name || d.serial).join(', ')) : null,
      U.cfg.obs.enabled ? h('div', { class: 'row' }, h('span', { class: 'dot ' + (obsS.connected ? 'ok' : 'bad') }), obsS.connected ? 'OBS connected' : 'OBS: ' + (obsS.error || 'connecting…')) : null));
  }
  function setView(v) {
    if ((v === 'camera') !== (U.view === 'camera')) pd.camPreview(v === 'camera');
    U.view = v;
    $('#shell').classList.toggle('wide', !['deck', 'look'].includes(v));
    renderAll();
    if (v === 'connect') loadQr();
    if (v === 'mic') micCheckDefault();
  }

  // ---------- top bar ----------
  function renderTop() {
    const top = $('#topbar');
    if (U.view === 'deck' || U.view === 'look') {
      const tabs = h('div', { class: 'tabs' }, ...U.cfg.pages.map((p) => h('button', {
        class: 'tab' + (p.id === U.pageId ? ' on' : ''), title: PAGE_TYPES[p.type] ? PAGE_TYPES[p.type].name : p.type,
        onclick: () => { selectPage(p.id); },
      }, ic((PAGE_TYPES[p.type] || {}).icon || 'square'), p.name || (PAGE_TYPES[p.type] || {}).name)),
      h('button', { class: 'tab add', onclick: openPageGallery }, ic('plus'), 'Add page'));
      top.replaceChildren(tabs);
      const ur = $('#undoRedo');
      if (ur) { ur.children[0].disabled = !U.undo.length; ur.children[1].disabled = !U.redo.length; }
    } else {
      const titles = { scenes: ['Scenes', 'One button opens your apps, terminals and websites, and puts every window where you want it'], connect: ['Connect your phone', 'USB cable or Wi-Fi: pick whichever is easier'], camera: ['Phone as webcam', 'Use your phone\'s camera in Zoom, Google Meet, Teams, Discord, OBS and every other video app'], mic: ['Phone as microphone', 'Use your phone\'s microphone in Zoom, Google Meet, OBS, recorders and every other app on this PC'], integrations: ['Integrations', 'Weather, OBS Studio and screen mirroring'], settings: ['Settings', 'Startup, speaker and app options'] };
      const [t, s] = titles[U.view];
      top.replaceChildren(h('div', null, h('h1', null, t), h('div', { class: 'sub' }, s)));
    }
  }

  function selectPage(id) {
    U.pageId = id; U.selId = null; U.folderId = null;
    postPreview({ type: 'goto', pageId: id, first: true });
    postPreview({ type: 'select', id: null });
    renderTop(); renderStage(); renderInspector();
  }

  // ---------- stage (preview) ----------
  function renderStage() {
    const show = U.view === 'deck' || U.view === 'look';
    $('#stage').hidden = !show;
    $('#panel').hidden = show;
    if (!show) return;
    const d = DEVICES[U.device] || DEVICES.realme;
    const fr = $('#preview');
    fr.style.width = d.w + 'px'; fr.style.height = d.h + 'px';
    $('#device').classList.toggle('portrait', d.h > d.w);
    fitDevice();
    // breadcrumbs
    const cr = $('#crumbs');
    const p = page();
    if (U.folderId) {
      const f = findBtn(U.folderId);
      cr.replaceChildren(h('button', { onclick: () => { U.folderId = null; postPreview({ type: 'openFolder', id: null }); renderStage(); renderInspector(); } }, ic('chevron-left'), p ? p.name : 'Back'), ic('chevron-right'), h('span', null, ic('folder'), ' ', f ? f.b.label || 'Folder' : 'Folder'));
    } else cr.replaceChildren(h('span', null, U.view === 'look' ? 'Changes show live on your phone' : p && p.type === 'deck' ? 'Click a button to edit it · drag to move · click + to add' : 'Live preview: this is exactly what your phone shows'));
    $('#stageBar').replaceChildren(
      h('div', { id: 'undoRedo', class: 'btns' },
        h('button', { class: 'iconbtn', title: 'Undo (Ctrl+Z)', 'aria-label': 'Undo', disabled: !U.undo.length, onclick: undo }, ic('undo-2')),
        h('button', { class: 'iconbtn', title: 'Redo (Ctrl+Y)', 'aria-label': 'Redo', disabled: !U.redo.length, onclick: redo }, ic('redo-2'))),
      h('span', { class: 'sep' }),
      h('select', { class: 'input', style: { width: 'auto', height: '32px' }, title: 'Preview size', onchange: (e) => { U.device = e.target.value; localStorage.setItem('pd_device', U.device); renderStage(); } },
        ...Object.entries(DEVICES).map(([k, v]) => h('option', { value: k, selected: k === U.device }, v.name))),
      h('span', { class: 'sep' }),
      h('label', { class: 'toggle' + (U.testMode ? ' on' : ''), style: { padding: 0 }, title: 'When on, clicking a button in the preview runs it on this PC', onclick: () => { U.testMode = !U.testMode; postPreview({ type: 'test', on: U.testMode }); renderStage(); } },
        h('span', { class: 'switch' }), h('span', null, 'Test mode (clicks run actions)')));
  }
  function fitDevice() {
    const d = DEVICES[U.device] || DEVICES.realme;
    const wrap = $('#frameWrap');
    const W = wrap.clientWidth - 20, H = wrap.clientHeight - 20;
    if (W <= 0 || H <= 0) return;
    const s = Math.min(1.25, W / (d.w + 24), H / (d.h + 24));
    $('#device').style.transform = 'scale(' + s + ')';
  }
  addEventListener('resize', fitDevice);
  const postPreview = (m) => { const f = $('#preview'); if (f && f.contentWindow) f.contentWindow.postMessage({ pd: true, ...m }, '*'); };

  // messages from the preview iframe
  addEventListener('message', (e) => {
    const m = e.data;
    if (!m || !m.pd) return;
    if (m.type === 'ready') {
      U.previewReady = true;
      if (U.pageId) postPreview({ type: 'goto', pageId: U.pageId });
      if (U.folderId) postPreview({ type: 'openFolder', id: U.folderId });
      if (U.selId) postPreview({ type: 'select', id: U.selId });
      postPreview({ type: 'test', on: U.testMode });
    } else if (m.type === 'select') {
      U.selId = m.id;
      const f = findBtn(m.id);
      if (f) U.pageId = f.page.id;
      if (U.view !== 'deck') setView('deck');
      postPreview({ type: 'select', id: m.id });
      renderTop(); renderInspector();
    } else if (m.type === 'add') {
      addButton(m);
    } else if (m.type === 'move') {
      commit(() => {
        const a = container(m.from), b = container(m.to);
        if (!a || !b) return;
        const tmp = b[m.to.index] || null;
        b[m.to.index] = a[m.from.index] || null;
        a[m.from.index] = tmp;
        for (let i = 0; i < b.length; i++) if (b[i] === undefined) b[i] = null;
        for (let i = 0; i < a.length; i++) if (a[i] === undefined) a[i] = null;
        trim(a); trim(b);
      });
    } else if (m.type === 'page') {
      if (U.pageId !== m.pageId && !U.selId) { U.pageId = m.pageId; renderTop(); renderInspector(); }
      else if (U.pageId !== m.pageId) { U.pageId = m.pageId; renderTop(); }
    } else if (m.type === 'key') {
      onEditKey(m.key, m.ctrl, m.shift, () => {});
    } else if (m.type === 'folder') {
      U.folderId = m.id;
      renderStage();
    }
  });

  function addButton(where) {
    const b = { id: uid(), label: 'New button', icon: { kind: 'lucide', value: 'sparkles' }, color: '', action: null };
    commit(() => {
      const list = container(where);
      if (!list) return;
      while (list.length < where.index) list.push(null);
      list[where.index] = b;
    });
    U.selId = b.id;
    postPreview({ type: 'select', id: b.id });
    renderInspector();
    setTimeout(() => { const g = $('.atypes'); if (g) g.classList.add('pulse-hint'); }, 50);
  }

  // ===========================================================================
  //  INSPECTOR
  // ===========================================================================
  function renderInspector() {
    const ins = $('#inspector');
    if (U.view === 'look') { ins.replaceChildren(lookInspector()); return; }
    if (U.view !== 'deck') return;
    const sel = U.selId && findBtn(U.selId);
    ins.replaceChildren(sel ? buttonInspector(sel) : pageInspector(page()));
  }

  // small reusable controls
  function field(label, control, help) { return h('label', { class: 'field' }, h('span', null, label), control, help ? h('div', { class: 'help' }, help) : null); }
  function seg(options, value, onPick) {
    return h('div', { class: 'seg' }, ...options.map(([v, label, icon]) => h('button', { class: v === value ? 'on' : '', onclick: () => onPick(v) }, icon ? ic(icon) : null, label)));
  }
  function toggle(on, title, sub, onFlip) {
    return h('div', { class: 'toggle' + (on ? ' on' : ''), role: 'switch', 'aria-checked': on ? 'true' : 'false', tabindex: 0, onclick: () => onFlip(!on), onkeydown: (e) => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); onFlip(!on); } } },
      h('div', { class: 'txt' }, h('b', null, title), sub ? h('small', null, sub) : null), h('span', { class: 'switch' }));
  }
  function range(min, max, step, value, fmt, onInput) {
    const out = h('output', null, fmt(value));
    const inp = h('input', { type: 'range', min, max, step, value });
    inp.addEventListener('input', () => { out.textContent = fmt(+inp.value); onInput(+inp.value); });
    // Let go: stop holding back live updates of the panel (the Camera tab waits while a slider is held).
    inp.addEventListener('change', () => setTimeout(() => { if (document.activeElement === inp && (U.view === 'camera' || U.view === 'mic')) { inp.blur(); camRefresh(); micRefresh(); } }, 400));
    return h('div', { class: 'range' }, inp, out);
  }
  function stepper(value, min, max, onSet) {
    return h('div', { class: 'stepper' },
      h('button', { 'aria-label': 'Less', onclick: () => onSet(Math.max(min, value - 1)) }, ic('minus')),
      h('b', null, value),
      h('button', { 'aria-label': 'More', onclick: () => onSet(Math.min(max, value + 1)) }, ic('plus')));
  }
  function text(value, onInput, attrs = {}) {
    const el = h(attrs.multiline ? 'textarea' : 'input', { class: 'input', value: value || '', placeholder: attrs.placeholder || '', spellcheck: 'false', rows: attrs.rows || null });
    el.addEventListener('input', () => onInput(el.value));
    return el;
  }
  function select(options, value, onPick) {
    const el = h('select', { class: 'input' }, ...options.map(([v, l]) => h('option', { value: v, selected: v === value }, l)));
    el.addEventListener('change', () => onPick(el.value));
    return el;
  }

  function miniTile(b) {
    const t = h('div', { class: 'mini-tile', style: b.color ? { background: 'linear-gradient(160deg,' + b.color + ',' + shadeHex(b.color, -0.25) + ')' } : null });
    const i = b.icon || {};
    if (i.kind === 'lucide' && i.value) t.append(ic(i.value));
    else if (i.kind === 'emoji') t.append(h('span', { class: 'emo' }, i.value));
    else if (i.value) t.append(h('img', { src: i.value }));
    return t;
  }
  function shadeHex(hex, f) {
    const n = parseInt(hex.slice(1), 16);
    const c = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => Math.round(f > 0 ? v + (255 - v) * f : v * (1 + f)));
    return 'rgb(' + c.join(',') + ')';
  }

  // ---------- button inspector ----------
  function buttonInspector(sel) {
    const b = sel.b;
    const edit = (fn, key) => { commit(() => { const f = findBtn(b.id); if (f) fn(f.b); }, key ? b.id + key : null); };
    const rerender = () => renderInspector();
    const root = h('div');

    root.append(h('div', { class: 'ins-head' }, miniTile(b),
      h('h2', null, b.label || 'Button', h('span', { class: 'kind' }, b.action ? (ACTIONS.find((a) => a.type === b.action.type) || {}).name : 'No action yet')),
      h('button', { class: 'iconbtn', title: 'Duplicate', onclick: () => duplicate(b.id) }, ic('copy')),
      h('button', { class: 'iconbtn', title: 'Delete (Del)', onclick: () => removeBtn(b.id) }, ic('trash-2')),
      h('button', { class: 'iconbtn', title: 'Close', onclick: () => { U.selId = null; postPreview({ type: 'select', id: null }); renderInspector(); } }, ic('x'))));

    // ---- action ----
    const act = h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'When pressed'));
    act.append(h('div', { class: 'atypes' }, ...ACTIONS.map((a) => h('button', {
      class: 'atype' + (b.action && b.action.type === a.type ? ' on' : ''),
      onclick: () => {
        if (b.action && b.action.type === a.type) return;
        edit((x) => {
          const prev = x.action;
          x.action = defaultAction(a.type);
          applyAuto(x, prev);
        });
        rerender();
        if (a.type === 'app') openAppPicker(b.id);
      },
    }, ic(a.icon), a.name))));
    if (b.action) act.append(actionFields(b, edit, rerender));
    root.append(act);

    // ---- look ----
    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Label'),
      text(b.label, (v) => { edit((x) => { x.label = v; }, 'label'); const hh = $('.ins-head h2'); if (hh) hh.firstChild.textContent = v || 'Button'; }, { placeholder: 'Button label' })));

    root.append(iconSection(b, edit, rerender));

    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Colour'),
      h('div', { class: 'swatches' },
        h('button', { class: 'swatch none' + (!b.color ? ' on' : ''), title: 'Theme default', onclick: () => { edit((x) => { x.color = ''; }); rerender(); } }),
        ...COLORS.map((c) => h('button', { class: 'swatch' + (b.color === c ? ' on' : ''), style: { background: c }, title: c, onclick: () => { edit((x) => { x.color = c; }); rerender(); } })),
        (() => { const inp = h('input', { type: 'color', value: b.color || '#4f8cff' }); inp.addEventListener('change', () => { edit((x) => { x.color = inp.value; }); rerender(); }); return h('label', { class: 'swatch custom' + (b.color && !COLORS.includes(b.color) ? ' on' : ''), title: 'Custom colour' }, inp); })())));

    root.append(moreWaysToPress(b, edit, rerender));

    if (b.action && !PHONE_ONLY.includes(b.action.type)) {
      root.append(h('div', { class: 'sect' }, h('button', {
        class: 'btn block', onclick: async () => { const r = await pd.testAction(findBtn(b.id).b.action); r.ok ? toast('Ran on this PC') : toast(r.error, true); },
      }, ic('play'), 'Test this button on the PC')));
    }
    return root;
  }

  // ---------- key logic (double press / hold) and two-state buttons ----------
  function slotGet(x, slot) { return slot === 'toggle.action' ? (x.toggle && x.toggle.action) || null : x[slot] || null; }
  function slotSet(x, slot, v) {
    if (slot === 'action') { x.action = v; return; }
    if (slot === 'toggle.action') { x.toggle = x.toggle || {}; if (v) x.toggle.action = v; else delete x.toggle.action; return; }
    if (v) x[slot] = v; else delete x[slot];
  }
  // A stand-in button whose "action" is another slot of the real one, so actionFields() can edit it.
  function slotProxy(b, slot, edit) {
    const pb = { id: b.id, action: slotGet(b, slot), label: '', icon: null, _slot: slot };
    const pedit = (fn, key) => edit((x) => { const t = { id: x.id, action: slotGet(x, slot), label: '', icon: null }; fn(t); slotSet(x, slot, t.action); }, key ? slot + key : null);
    return { pb, pedit };
  }
  function slotEditor(b, edit, rerender, slot, title, help, noneLabel) {
    const cur = slotGet(b, slot);
    const box = h('div', { class: 'slot' }, h('div', { class: 'slot-head' }, h('b', null, title), help ? h('small', null, help) : null));
    box.append(select([['', noneLabel || 'Nothing'], ...ACTIONS.filter((a) => a.type !== 'folder').map((a) => [a.type, a.name])], cur ? cur.type : '', (v) => {
      edit((x) => slotSet(x, slot, v ? defaultAction(v) : null));
      rerender();
      if (v === 'app') openAppPicker(b.id, slot);
    }));
    if (cur) {
      const { pb, pedit } = slotProxy(b, slot, edit);
      box.append(actionFields(pb, pedit, rerender));
      if (!PHONE_ONLY.includes(cur.type)) box.append(h('button', { class: 'btn sm', style: { marginTop: '8px' }, onclick: async () => { const r = await pd.testAction(slotGet(findBtn(b.id).b, slot)); r.ok ? toast('Ran on this PC') : toast(r.error, true); } }, ic('play'), 'Test'));
    }
    return box;
  }
  function moreWaysToPress(b, edit, rerender) {
    const live = b.action && ['timer', 'stopwatch', 'counter'].includes(b.action.type);
    const has = !!(b.hold || b.double || b.toggle);
    const d = h('details', { class: 'sect more', open: has || U.moreOpen },
      h('summary', null, ic('pointer'), 'More ways to press', has ? h('span', { class: 'chip ok', style: { marginLeft: 'auto' } }, [b.double && 'double', b.hold && 'hold', b.toggle && 'on/off'].filter(Boolean).join(' · ')) : null));
    d.addEventListener('toggle', () => { U.moreOpen = d.open; });
    d.append(slotEditor(b, edit, rerender, 'double', 'Double press', 'Tap twice quickly'));
    d.append(slotEditor(b, edit, rerender, 'hold', 'Press and hold', live ? 'Holding resets this tile unless you pick something here' : 'Keep your finger down for half a second', live ? 'Reset (default)' : 'Nothing'));
    // Two states: Stream Deck's "Multi Action Switch" / "Hotkey Switch".
    d.append(toggle(!!b.toggle, 'On / off button', 'Each tap switches between two looks (and, if you like, two actions)', (v) => {
      edit((x) => { if (v) x.toggle = { label: (x.label || 'Button') + ' on', icon: null, color: '#ef4444' }; else delete x.toggle; });
      rerender();
    }));
    if (b.toggle) {
      const t = b.toggle;
      const tb = h('div', { class: 'slot' }, h('div', { class: 'slot-head' }, h('b', null, 'When it is on')));
      tb.append(field('Label', text(t.label, (v) => edit((x) => { x.toggle.label = v; }, 'tlabel'), { placeholder: 'e.g. Mic is OFF' })));
      tb.append(h('div', { class: 'swatches', style: { margin: '8px 0' } },
        h('button', { class: 'swatch none' + (!t.color ? ' on' : ''), title: 'Same colour', onclick: () => { edit((x) => { x.toggle.color = ''; }); rerender(); } }),
        ...COLORS.map((c) => h('button', { class: 'swatch' + (t.color === c ? ' on' : ''), style: { background: c }, title: c, onclick: () => { edit((x) => { x.toggle.color = c; }); rerender(); } }))));
      const tp = { id: b.id, icon: t.icon, action: b.action };
      const tedit = (fn, key) => edit((x) => { const y = { icon: x.toggle.icon, action: x.action }; fn(y); x.toggle.icon = y.icon; }, key);
      tb.append(iconSection(tp, tedit, rerender, 'Icon when on'));
      tb.append(slotEditor(b, edit, rerender, 'toggle.action', 'Action when on', 'Leave as “same” to run the normal action every time and only switch the look', 'Same as the normal action'));
      d.append(tb);
    }
    return d;
  }

  function defaultAction(type) {
    switch (type) {
      case 'media': return { type, cmd: 'playpause' };
      case 'system': return { type, cmd: 'lock' };
      case 'obs': return { type, cmd: 'scene', target: (U.state.obs && U.state.obs.scenes && U.state.obs.scenes[0]) || '' };
      case 'hotkey': return { type, keys: ['ctrl', 'c'] };
      case 'folder': return { type, buttons: [] };
      case 'page': return { type, pageId: (U.cfg.pages.find((p) => p.id !== U.pageId) || U.cfg.pages[0]).id };
      case 'volume': return { type, value: 50 };
      case 'website': return { type, url: '' };
      case 'text': return { type, text: '', enter: false };
      case 'terminal': return { type, dir: U.state.projectsDir || U.state.home || '', command: '', shell: 'default' };
      case 'window': return { type, cmd: 'left' };
      case 'scene': return { type, sceneId: ((U.cfg.scenes || [])[0] || {}).id || '' };
      case 'sound': return { type, cmd: 'play', on: 'pc', volume: 1 };
      case 'audiodev': return { type, flow: 0, deviceId: '', deviceName: '' };
      case 'timer': return { type, seconds: 300 };
      case 'counter': return { type, start: 0, step: 1 };
      case 'wait': return { type, seconds: 2 };
      case 'camera': case 'phonemic': return { type, cmd: 'toggle' };
      default: return { type };
    }
  }

  function actionFields(b, edit, rerender) {
    const a = b.action;
    const box = h('div', { style: { marginTop: '4px' } });
    const setA = (patch, key, opts = {}) => edit((x) => { const prev = clone(x.action); Object.assign(x.action, patch); if (!opts.noAuto) applyAuto(x, prev, opts.extra || {}); }, key);
    switch (a.type) {
      case 'app': {
        const name = a.name || (a.path ? a.path.split(/[\\/]/).pop() : '');
        box.append(field('App', a.appId || a.path
          ? h('div', { class: 'chosen' }, b.icon && b.icon.kind === 'image' ? h('img', { src: b.icon.value }) : ic('app-window'), h('div', { class: 't' }, h('b', null, name || 'App'), h('small', null, a.path || a.appId)), h('button', { class: 'btn sm', onclick: () => openAppPicker(b.id, b._slot) }, 'Change'))
          : h('div', { class: 'btns' }, h('button', { class: 'btn primary', onclick: () => openAppPicker(b.id, b._slot) }, ic('search'), 'Choose an app'))));
        if (a.path) box.append(field('Arguments (optional)', text(a.args, (v) => setA({ args: v }, 'args', { noAuto: true }), { placeholder: 'e.g. --startstreaming' })));
        break;
      }
      case 'website': {
        box.append(field('Web address', text(a.url, (v) => setA({ url: v }, 'url', { noAuto: true }), { placeholder: 'youtube.com', multiline: true, rows: 2 }), 'Put several addresses on separate lines to open them as tabs.'));
        if (!U.browsers) pd.browsers().then((l) => { U.browsers = l; rerender(); }).catch(() => { U.browsers = []; });
        box.append(field('Open in', select([['default', 'Default browser'], ...(U.browsers || []).map((x) => [x.id, x.name])], a.browser || 'default', (v) => { setA({ browser: v }, null, { noAuto: true }); rerender(); })));
        if (a.browser && a.browser !== 'default') box.append(toggle(!!a.newWindow, 'Open in a new window', 'Needed if a scene should place this browser window', (v) => { setA({ newWindow: v }, null, { noAuto: true }); rerender(); }));
        box.append(h('div', { class: 'btns', style: { marginTop: '8px' } }, ...WEB_PRESETS.map(([n, url, emo]) => h('button', {
          class: 'btn sm', onclick: () => { edit((x) => { const prev = clone(x.action); x.action.url = url; applyAuto(x, prev, { label: n, icon: { kind: 'emoji', value: emo } }); }); rerender(); },
        }, emo + ' ' + n))));
        break;
      }
      case 'hotkey': box.append(hotkeyEditor(b, edit, rerender)); break;
      case 'text': {
        box.append(field('Text to type', text(a.text, (v) => setA({ text: v }, 'text', { noAuto: true }), { multiline: true, placeholder: 'Anything: emails, replies, prompts, emojis…' })));
        box.append(toggle(!!a.enter, 'Press Enter after typing', 'Handy for chat messages', (v) => { setA({ enter: v }, null, { noAuto: true }); rerender(); }));
        break;
      }
      case 'media':
        box.append(field('Media key', select(Object.entries(MEDIA).map(([k, v]) => [k, v[0]]), a.cmd, (v) => { setA({ cmd: v }); rerender(); }), 'Works with Spotify, YouTube, VLC and any player Windows can control.'));
        break;
      case 'volume':
        box.append(field('Set PC volume to', range(0, 100, 5, a.value ?? 50, (v) => v + '%', (v) => setA({ value: v }, 'vol'))));
        break;
      case 'system':
        box.append(field('Action', select(Object.entries(SYSTEM).map(([k, v]) => [k, v[0]]), a.cmd, (v) => { setA({ cmd: v }); rerender(); }),
          ['shutdown', 'restart', 'signout', 'sleep'].includes(a.cmd) ? 'Your phone asks “Are you sure?” before doing this.' : null));
        break;
      case 'obs': {
        const S = U.state.obs || {};
        box.append(field('OBS action', select(Object.entries(OBS).map(([k, v]) => [k, v[0]]), a.cmd, (v) => {
          const target = v === 'scene' ? (S.scenes || [])[0] || '' : v === 'mute' ? (S.inputs || [])[0] || '' : '';
          setA({ cmd: v, target }); rerender();
        })));
        if (a.cmd === 'scene' || a.cmd === 'mute') {
          const list = a.cmd === 'scene' ? S.scenes : S.inputs;
          const label = a.cmd === 'scene' ? 'Scene' : 'Audio source';
          box.append(field(label, list && list.length
            ? select(list.map((s) => [s, s]).concat(a.target && !list.includes(a.target) ? [[a.target, a.target + ' (missing)']] : []), a.target, (v) => { setA({ target: v }); rerender(); })
            : text(a.target, (v) => setA({ target: v }, 'target'), { placeholder: label + ' name exactly as in OBS' })));
        }
        if (!U.cfg.obs.enabled || !S.connected) box.append(h('div', { class: 'note info' }, ic('info'), h('div', null, 'Connect OBS in ', h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView('integrations'); } }, 'Integrations'), ' to pick scenes from a list and see live status on the buttons.')));
        break;
      }
      case 'folder': {
        const n = (a.buttons || []).filter(Boolean).length;
        box.append(h('div', { class: 'help', style: { margin: '10px 0 8px' } }, 'A folder opens a new screen of buttons on your phone. It has ' + n + ' button' + (n === 1 ? '' : 's') + '.'));
        box.append(h('button', { class: 'btn primary block', onclick: () => { U.folderId = b.id; postPreview({ type: 'openFolder', id: b.id }); U.selId = null; postPreview({ type: 'select', id: null }); renderStage(); renderInspector(); } }, ic('folder-open'), 'Open folder to add buttons'));
        break;
      }
      case 'page':
        box.append(field('Jump to', select([['__next', 'Next page →'], ['__prev', '← Previous page'], ...U.cfg.pages.map((p) => [p.id, p.name || PAGE_TYPES[p.type].name])], a.pageId, (v) => {
          setA({ pageId: v }, null, v === '__next' ? { extra: { label: 'Next page', icon: { kind: 'lucide', value: 'chevron-right' } } } : v === '__prev' ? { extra: { label: 'Previous page', icon: { kind: 'lucide', value: 'chevron-left' } } } : { noAuto: true }); rerender();
        })));
        break;
      case 'file':
        box.append(field('File or folder', h('div', { class: 'btns' },
          a.path ? h('div', { class: 'chosen', style: { width: '100%' } }, ic('file'), h('div', { class: 't' }, h('b', null, a.path.split(/[\\/]/).pop()), h('small', null, a.path))) : null,
          h('button', { class: 'btn', onclick: async () => { const p = await pd.pickFile({ title: 'Choose a file' }); if (p) { const icon = await pd.fileIcon(p).catch(() => null); edit((x) => { const prev = clone(x.action); x.action.path = p; applyAuto(x, prev, { label: p.split(/[\\/]/).pop().replace(/\.[^.]+$/, ''), icon: icon ? { kind: 'image', value: icon } : null }); }); rerender(); } } }, ic('file'), 'Choose file'),
          h('button', { class: 'btn', onclick: async () => { const p = await pd.pickFile({ folder: true, title: 'Choose a folder' }); if (p) { edit((x) => { const prev = clone(x.action); x.action.path = p; applyAuto(x, prev, { label: p.split(/[\\/]/).pop() || p, icon: { kind: 'lucide', value: 'folder-open' } }); }); rerender(); } } }, ic('folder'), 'Choose folder'))));
        break;
      case 'terminal': {
        box.append(field('Start in folder', h('div', { style: { display: 'flex', gap: '8px' } },
          text(a.dir, (v) => setA({ dir: v }, 'dir', { noAuto: true }), { placeholder: 'C:\\Users\\you\\Projects\\my-app' }),
          h('button', { class: 'btn sm', onclick: async () => { const p = await pd.pickFile({ folder: true, title: 'Folder to open the terminal in' }); if (p) { setA({ dir: p }, null, { noAuto: true }); rerender(); } } }, ic('folder-open'), 'Choose'))));
        box.append(field('Run this command (optional)', text(a.command, (v) => setA({ command: v }, 'tcmd', { noAuto: true }), { placeholder: 'e.g. npm run dev   or   claude' }), 'The terminal stays open afterwards.'));
        box.append(field('Shell', select([['default', 'Terminal\'s default'], ['powershell', 'Windows PowerShell'], ['pwsh', 'PowerShell 7'], ['cmd', 'Command Prompt']], a.shell || 'default', (v) => { setA({ shell: v }, null, { noAuto: true }); rerender(); })));
        box.append(field('Window title (optional)', text(a.title, (v) => setA({ title: v }, 'ttitle'), { placeholder: 'e.g. Server' })));
        box.append(toggle(a.app === 'console', 'Use the classic console window', 'Instead of Windows Terminal', (v) => { setA({ app: v ? 'console' : 'wt' }, null, { noAuto: true }); rerender(); }));
        break;
      }
      case 'window':
        box.append(field('What to do with the window in front on the PC', select(Object.entries(WINDOW).map(([k, v]) => [k, v[0]]), a.cmd, (v) => { setA({ cmd: v }); rerender(); })));
        break;
      case 'scene': {
        const scs = U.cfg.scenes || [];
        if (scs.length) box.append(field('Scene', select(scs.map((x) => [x.id, x.name || 'Scene']), a.sceneId, (v) => { setA({ sceneId: v }); rerender(); })));
        box.append(h('div', { class: 'btns', style: { marginTop: '8px' } },
          a.sceneId && findScene(a.sceneId) ? h('button', { class: 'btn sm', onclick: () => { U.sceneId = a.sceneId; setView('scenes'); } }, ic('pencil'), 'Edit this scene') : null,
          h('button', { class: 'btn sm' + (scs.length ? '' : ' primary'), onclick: () => { const id = newScene(); setA({ sceneId: id }); setView('scenes'); } }, ic('plus'), 'New scene')));
        box.append(h('div', { class: 'help', style: { marginTop: '6px' } }, 'A scene opens several apps, terminals and websites in one go and places their windows.'));
        break;
      }
      case 'sound': {
        box.append(seg([['play', 'Play a sound', 'play'], ['stop', 'Stop all sounds', 'square']], a.cmd || 'play', (v) => { setA({ cmd: v }); rerender(); }));
        if ((a.cmd || 'play') === 'play') {
          box.append(field('Sound file', h('div', { class: 'btns' },
            a.file ? h('div', { class: 'chosen', style: { width: '100%' } }, ic('audio-lines'), h('div', { class: 't' }, h('b', null, a.name || 'Sound'), h('small', null, a.file))) : null,
            h('button', { class: 'btn' + (a.file ? '' : ' primary'), onclick: async () => { const r = await pd.pickSound(); if (r) { setA({ file: r.url, name: r.name }, null, { extra: { label: r.name } }); rerender(); } } }, ic('upload'), a.file ? 'Change' : 'Choose a sound (mp3, wav…)'))));
          box.append(field('Play it on', seg([['pc', 'The PC', 'monitor'], ['phone', 'The phone', 'smartphone']], a.on || 'pc', (v) => { setA({ on: v }, null, { noAuto: true }); rerender(); })));
          box.append(field('Volume', range(0, 100, 5, Math.round((a.volume == null ? 1 : a.volume) * 100), (v) => v + '%', (v) => setA({ volume: v / 100 }, 'svol', { noAuto: true }))));
        }
        break;
      }
      case 'audiodev': {
        const flow = a.flow === 1 ? 1 : 0;
        box.append(seg([['0', 'Speakers / headphones', 'headphones'], ['1', 'Microphone', 'mic']], String(flow), (v) => { setA({ flow: +v, deviceId: '', deviceName: '' }); rerender(); }));
        const devs = U.audioDevs[flow];
        if (!devs) pd.audioDevices(flow).then((l) => { U.audioDevs[flow] = l; rerender(); }).catch(() => { U.audioDevs[flow] = []; rerender(); });
        box.append(field('Switch Windows to', devs
          ? select([['', 'Choose a device…'], ...devs.map((d) => [d.id, d.name + (d.isDefault ? '  (in use now)' : '')])].concat(a.deviceId && !devs.some((d) => d.id === a.deviceId) ? [[a.deviceId, (a.deviceName || 'Device') + ' (not connected)']] : []), a.deviceId, (v) => { const d = devs.find((x) => x.id === v); setA({ deviceId: v, deviceName: d ? d.name : '' }); rerender(); })
          : h('div', { class: 'help' }, 'Loading devices…'), 'Like Stream Deck\'s audio switcher: one tap moves all sound to this device.'));
        break;
      }
      case 'timer': {
        const sec = Number(a.seconds) || 300;
        box.append(field('Count down from', h('div', { class: 'row2' },
          h('label', { class: 'field', style: { margin: 0 } }, h('span', null, 'Minutes'), stepper(Math.floor(sec / 60), 0, 600, (v) => { setA({ seconds: Math.max(1, v * 60 + (sec % 60)) }); rerender(); })),
          h('label', { class: 'field', style: { margin: 0 } }, h('span', null, 'Seconds'), stepper(sec % 60, 0, 59, (v) => { setA({ seconds: Math.max(1, Math.floor(sec / 60) * 60 + v) }); rerender(); })))));
        box.append(h('div', { class: 'help' }, 'Tap to start or pause. Press and hold to reset. When it ends the phone beeps and vibrates.'));
        break;
      }
      case 'stopwatch':
        box.append(h('div', { class: 'help', style: { marginTop: '8px' } }, 'Tap to start or stop. Press and hold to reset. Runs on the phone, so it keeps going while the PC is busy.'));
        break;
      case 'counter':
        box.append(h('div', { class: 'row2' },
          field('Start at', stepper(Number(a.start) || 0, -999, 9999, (v) => { setA({ start: v }); rerender(); })),
          field('Each tap adds', stepper(Number(a.step) || 1, -100, 100, (v) => { setA({ step: v }); rerender(); }))));
        box.append(h('div', { class: 'help' }, 'Press and hold to reset. Handy for deaths, wins, people counted, push-ups…'));
        break;
      case 'phonemic':
        box.append(field('Action', select(Object.entries(PHONEMIC).map(([k, v]) => [k, v[0]]), a.cmd || 'toggle', (v) => { setA({ cmd: v }); rerender(); })));
        box.append(h('div', { class: 'help', style: { marginTop: '8px' } }, 'Uses the phone you tap it on as this PC\'s microphone. Set it up in the ',
          h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView('mic'); } }, 'Microphone'), ' tab.'));
        break;
      case 'camera':
        box.append(field('Action', select(Object.entries(CAMERA).map(([k, v]) => [k, v[0]]), a.cmd || 'toggle', (v) => { setA({ cmd: v }); rerender(); })));
        box.append(h('div', { class: 'help', style: { marginTop: '8px' } }, 'Uses the phone you tap it on as the PC\'s webcam (“PhoneDeck Camera”). Set it up in the ',
          h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView('camera'); } }, 'Camera'), ' tab.'));
        break;
      case 'wait':
        box.append(field('Wait', stepper(Number(a.seconds) || 1, 1, 120, (v) => { setA({ seconds: v }); rerender(); }), 'Seconds to pause before the next step.'));
        break;
      case 'command':
        box.append(field('Command line', text(a.command, (v) => setA({ command: v }, 'cmd', { noAuto: true }), { placeholder: 'e.g. notepad.exe  or  start spotify:' }), 'Runs with cmd.exe. Advanced: anything you could type in a terminal.'));
        box.append(toggle(!!a.showWindow, 'Show the console window', null, (v) => { setA({ showWindow: v }, null, { noAuto: true }); rerender(); }));
        break;
    }
    return box;
  }

  // ---------- hotkey editor ----------
  const MODS = ['ctrl', 'shift', 'alt', 'win'];
  function codeToKey(e) {
    const c = e.code;
    if (/^Key[A-Z]$/.test(c)) return c.slice(3).toLowerCase();
    if (/^Digit\d$/.test(c)) return c.slice(5);
    if (/^F\d{1,2}$/.test(c)) return c.toLowerCase();
    if (/^Numpad\d$/.test(c)) return 'num' + c.slice(6);
    const map = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', Escape: 'esc', Enter: 'enter', Tab: 'tab', Space: 'space', Backspace: 'backspace', Delete: 'delete', Insert: 'insert', Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown', PrintScreen: 'printscreen', Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Backslash: '\\', Semicolon: ';', Quote: "'", Comma: ',', Period: '.', Slash: '/', Backquote: '`', NumpadAdd: 'num+', NumpadSubtract: 'num-', NumpadMultiply: 'num*', NumpadDivide: 'num/', NumpadDecimal: 'num.', CapsLock: 'capslock', Pause: 'pause', ContextMenu: 'menu' };
    return map[c] || null;
  }
  function hotkeyEditor(b, edit, rerender) {
    const a = b.action;
    const keys = a.keys || [];
    const mods = keys.filter((k) => MODS.includes(k));
    const main = keys.filter((k) => !MODS.includes(k));
    const setKeys = (ks) => { edit((x) => { x.action.keys = ks; }); rerender(); };
    const box = h('div');
    box.append(h('div', { class: 'field' }, h('span', null, 'Shortcut'), h('div', { class: 'keys' }, keys.length ? keys.map((k) => h('span', { class: 'kbd' }, k === 'win' ? '⊞ Win' : k)) : h('span', { class: 'help' }, 'No keys yet'))));
    box.append(h('div', { class: 'keys', style: { marginTop: '10px' } }, ...MODS.map((m) => h('button', {
      class: 'modbtn' + (mods.includes(m) ? ' on' : ''), onclick: () => { const nm = mods.includes(m) ? mods.filter((x) => x !== m) : MODS.filter((x) => x === m || mods.includes(x)); setKeys([...nm, ...main]); },
    }, m === 'win' ? '⊞ Win' : m[0].toUpperCase() + m.slice(1)))));
    const rec = h('button', { class: 'btn block', style: { marginTop: '10px' } }, ic('keyboard'), main.length ? 'Key: ' + main.join(' + ') + ' (click to change)' : 'Click, then press a key');
    rec.addEventListener('click', () => {
      rec.classList.add('recording');
      rec.replaceChildren(ic('circle-dot'), 'Press a key or shortcut now…');
      const onKey = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) return;
        const k = codeToKey(e);
        removeEventListener('keydown', onKey, true);
        if (!k) { toast('That key can\'t be used', true); rerender(); return; }
        const m2 = [e.ctrlKey && 'ctrl', e.shiftKey && 'shift', e.altKey && 'alt', e.metaKey && 'win'].filter(Boolean);
        setKeys([...(m2.length ? m2 : mods), k]);
      };
      addEventListener('keydown', onKey, true);
    });
    box.append(rec);
    box.append(h('div', { class: 'help', style: { marginTop: '6px' } }, 'Tip: Windows-key shortcuts can\'t be recorded. Turn on ⊞ Win above, then press the other key.'));
    box.append(field('Or pick a common one', select([['', 'Choose…'], ...HOTKEY_PRESETS.map((p, i) => [String(i), p[0] + '  (' + p[1].join('+') + ')'])], '', (v) => {
      if (v === '') return;
      const p = HOTKEY_PRESETS[+v];
      edit((x) => { const prev = clone(x.action); x.action.keys = p[1]; applyAuto(x, prev, { label: p[0], icon: { kind: 'lucide', value: p[2] } }); });
      rerender();
    })));
    return box;
  }

  // ---------- icon section ----------
  function iconSection(b, edit, rerender, title) {
    const cur = b.icon || {};
    const tab = U.iconTab || (cur.kind === 'emoji' ? 'emoji' : cur.kind === 'image' || cur.kind === 'app' ? 'image' : cur.kind === 'lucide' ? 'icons' : 'none');
    const sect = h('div', { class: 'sect' }, h('div', { class: 'lab' }, title || 'Icon'));
    sect.append(seg([['icons', 'Icons', 'shapes'], ['emoji', 'Emoji', 'smile'], ['image', 'Image', 'image'], ['none', 'Text only', 'type']], tab, (v) => {
      U.iconTab = v;
      if (v === 'none') edit((x) => { x.icon = null; });
      rerender();
    }));
    if (tab === 'icons') {
      const q = h('input', { class: 'input', placeholder: 'Search 2,000+ icons (e.g. mic, game, cloud)', value: U.iconQuery, style: { marginTop: '8px' } });
      const grid = h('div', { class: 'icongrid' });
      const fill = () => {
        const s = q.value.trim().toLowerCase();
        let names = POPULAR_ICONS;
        if (s && U.lucideTags) {
          names = Object.keys(U.lucideTags).filter((n) => n.includes(s) || U.lucideTags[n].some((t) => t.includes(s)));
          names.sort((x, y) => (x.startsWith(s) ? 0 : 1) - (y.startsWith(s) ? 0 : 1));
          names = names.slice(0, 140);
        }
        grid.replaceChildren(...names.map((n) => h('button', { class: cur.kind === 'lucide' && cur.value === n ? 'on' : '', title: n, onclick: () => { edit((x) => { x.icon = { kind: 'lucide', value: n }; }); U.iconTab = 'icons'; rerender(); } }, ic(n))));
        if (!names.length) grid.replaceChildren(h('div', { class: 'help', style: { gridColumn: '1/-1', padding: '10px' } }, 'No icons match “' + s + '”'));
      };
      q.addEventListener('input', () => { U.iconQuery = q.value; if (!U.lucideTags) loadTags().then(fill); else fill(); });
      fill();
      if (U.iconQuery && !U.lucideTags) loadTags().then(fill);
      sect.append(q, grid);
    } else if (tab === 'emoji') {
      const own = h('input', { class: 'input', placeholder: 'Or paste any emoji here', style: { marginTop: '8px' } });
      own.addEventListener('change', () => { const v = own.value.trim(); if (v) { edit((x) => { x.icon = { kind: 'emoji', value: [...v].slice(0, 2).join('') }; }); rerender(); } });
      sect.append(own, h('div', { class: 'icongrid emoji' }, ...EMOJI.map((e) => h('button', { class: cur.kind === 'emoji' && cur.value === e ? 'on' : '', onclick: () => { edit((x) => { x.icon = { kind: 'emoji', value: e }; }); U.iconTab = 'emoji'; rerender(); } }, e))));
    } else if (tab === 'image') {
      sect.append(h('div', { class: 'btns', style: { marginTop: '10px' } },
        h('button', { class: 'btn', onclick: async () => { const url = await pd.pickImage(); if (url) { edit((x) => { x.icon = { kind: 'image', value: url }; }); rerender(); } } }, ic('upload'), 'Upload image'),
        b.action && (b.action.appId || b.action.path) ? h('button', { class: 'btn', onclick: async () => { const url = b.action.appId ? await pd.appIcon(b.action.appId) : await pd.fileIcon(b.action.path); edit((x) => { x.icon = { kind: 'image', value: url }; }); rerender(); } }, ic('app-window'), 'Use the app\'s icon') : null),
      h('div', { class: 'help', style: { marginTop: '8px' } }, 'PNG with a transparent background looks best. You can also drag an image file onto this panel.'));
    }
    return sect;
  }
  async function loadTags() { if (!U.lucideTags) { try { U.lucideTags = await (await fetch('/lucide-tags.json')).json(); } catch { U.lucideTags = {}; } } return U.lucideTags; }

  // drag & drop an image onto the inspector
  $('#inspector').addEventListener('dragover', (e) => { if (U.selId) e.preventDefault(); });
  $('#inspector').addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files && e.dataTransfer.files[0];
    if (!f || !U.selId) return;
    try {
      const url = await pd.importImage(pd.pathForFile(f));
      commit(() => { const x = findBtn(U.selId); if (x) x.b.icon = { kind: 'image', value: url }; });
      U.iconTab = 'image'; renderInspector();
    } catch (err) { toast(err.message || 'Not an image', true); }
  });

  function duplicate(id) {
    let newId = null;
    commit(() => {
      const f = findBtn(id); if (!f) return;
      const copy = clone(f.b);
      const reid = (b) => { b.id = uid(); if (b.action && b.action.type === 'folder') (b.action.buttons || []).forEach((x) => x && reid(x)); };
      reid(copy); newId = copy.id;
      let i = f.i + 1;
      while (f.list[i]) i++;
      f.list[i] = copy;
      for (let k = 0; k < f.list.length; k++) if (f.list[k] === undefined) f.list[k] = null;
    });
    if (newId) { U.selId = newId; postPreview({ type: 'select', id: newId }); renderInspector(); }
  }
  function removeBtn(id) {
    commit(() => { const f = findBtn(id); if (f) { f.list[f.i] = null; trim(f.list); } });
    U.selId = null; renderInspector();
    toast('Button deleted. Ctrl+Z to undo');
  }

  // ---------- page inspector ----------
  function pageInspector(p) {
    if (!p) return h('div', { class: 'empty' }, ic('layout-grid'), h('div', null, 'Add a page to get started'));
    const T = PAGE_TYPES[p.type] || { name: p.type, icon: 'square' };
    const edit = (fn, key) => commit(() => { const x = page(p.id); if (x) fn(x); }, key ? p.id + key : null);
    const rr = () => renderInspector();
    const root = h('div');
    root.append(h('div', { class: 'ins-head' }, h('div', { class: 'mini-tile', style: { background: T.color } }, ic(T.icon)), h('h2', null, p.name || T.name, h('span', { class: 'kind' }, T.name + ' page'))));
    root.append(field('Page name', text(p.name, (v) => { edit((x) => { x.name = v; }, 'name'); }, { placeholder: T.name })));

    const opt = h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Options'));
    switch (p.type) {
      case 'deck': {
        const n = (p.buttons || []).filter(Boolean).length;
        opt.append(h('div', { class: 'help' }, n + ' button' + (n === 1 ? '' : 's') + '. Click any empty “+” square in the preview to add one; drag buttons to rearrange. If you add more than fit on one screen, the page continues on the next swipe.'));
        opt.append(h('div', { class: 'btns', style: { marginTop: '10px' } }, h('button', { class: 'btn', onclick: () => { const list = p.buttons || []; let i = list.findIndex((x) => !x); if (i < 0) i = list.length; addButton({ pageId: p.id, index: i }); } }, ic('plus'), 'Add a button')));
        break;
      }
      case 'clock':
        opt.append(field('Style', seg([['digital', 'Digital'], ['analog', 'Analog'], ['minimal', 'Minimal']], p.style || 'digital', (v) => { edit((x) => { x.style = v; }); rr(); })));
        if ((p.style || 'digital') === 'digital') {
          opt.append(toggle(p.seconds !== false, 'Show seconds', null, (v) => { edit((x) => { x.seconds = v; }); rr(); }));
          opt.append(zonesEditor(p, edit, rr));
        }
        opt.append(toggle(!!U.cfg.look.clock24, '24-hour time', 'Applies to every page', (v) => { commit((c) => { c.look.clock24 = v; }); rr(); }));
        break;
      case 'weather': case 'forecast':
        if (p.type === 'forecast') {
          opt.append(field('Days', seg([[3, '3 days'], [5, '5 days'], [7, '7 days']], p.days || 7, (v) => { edit((x) => { x.days = v; }); rr(); })));
          opt.append(field('Show as', seg([['list', 'List', 'list'], ['cards', 'Cards', 'layout-grid'], ['chart', 'Chart', 'chart-line']], p.view || 'list', (v) => { edit((x) => { x.view = v; }); rr(); })));
        }
        opt.append(h('div', { class: 'note info' }, ic('map-pin'), h('div', null, U.cfg.weather.city ? 'City: ' + U.cfg.weather.city + '. ' : 'No city set yet. ', h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView('integrations'); } }, U.cfg.weather.city ? 'Change city' : 'Set your city'))));
        break;
      case 'hardware':
        opt.append(field('Style', seg([['cards', 'Gauges', 'gauge'], ['bars', 'Bars', 'chart-bar-big'], ['hud', 'HUD', 'scan-line']], p.style || 'cards', (v) => { edit((x) => { x.style = v; }); rr(); })));
        opt.append(h('div', { class: 'help', style: { marginTop: '8px' } }, 'GPU load, temperature and VRAM come from your NVIDIA driver. CPU temperature appears when Windows exposes it.'));
        break;
      case 'nowplaying':
        opt.append(field('Layout', seg([['big', 'Big cover'], ['compact', 'Compact']], p.style || 'big', (v) => { edit((x) => { x.style = v; }); rr(); })));
        opt.append(h('div', { class: 'help', style: { marginTop: '8px' } }, 'Shows whatever Windows is playing: YouTube in Chrome/Edge, Spotify, VLC… with play, skip and PC volume.'));
        break;
      case 'visualizer':
        opt.append(field('Style', seg([['bars', 'Bars', 'chart-column'], ['ring', 'Ring', 'circle-dashed'], ['wave', 'Wave', 'audio-waveform']], p.style || 'bars', (v) => { edit((x) => { x.style = v; }); rr(); })));
        opt.append(field('Colour', h('div', { class: 'swatches' },
          h('button', { class: 'swatch' + (!p.color ? ' on' : ''), style: { background: 'var(--accent)' }, title: 'Theme colour', onclick: () => { edit((x) => { x.color = ''; }); rr(); } }),
          h('button', { class: 'swatch' + (p.color === 'rainbow' ? ' on' : ''), style: { background: 'linear-gradient(90deg,#f43f5e,#f59e0b,#22c55e,#3b82f6,#a855f7)' }, title: 'Rainbow', onclick: () => { edit((x) => { x.color = 'rainbow'; }); rr(); } }),
          ...COLORS.slice(0, 13).map((c) => h('button', { class: 'swatch' + (p.color === c ? ' on' : ''), style: { background: c }, onclick: () => { edit((x) => { x.color = c; }); rr(); } })))));
        opt.append(toggle(p.showTitle !== false, 'Show song title', null, (v) => { edit((x) => { x.showTitle = v; }); rr(); }));
        break;
      case 'speaker':
        opt.append(field('Sound delay (buffer)', range(0.06, 0.4, 0.02, U.cfg.speaker.latency, (v) => Math.round(v * 1000) + ' ms', (v) => commit((c) => { c.speaker.latency = v; }, 'latency')), 'Lower = less delay. Raise it if the sound crackles on Wi-Fi.'));
        opt.append(h('div', { class: 'note info' }, ic('info'), 'On the phone, tap “Play PC sound here”. The phone keeps playing even when you swipe to other pages.'));
        break;
      case 'mirror':
        opt.append(mirrorPicker());
        opt.append(field('Fit', seg([['contain', 'Whole screen'], ['cover', 'Fill (crop)']], p.fit || 'contain', (v) => { edit((x) => { x.fit = v; }); rr(); })));
        opt.append(field('Smoothness', range(5, 30, 1, U.cfg.mirror.fps, (v) => v + ' fps', (v) => commit((c) => { c.mirror.fps = v; }, 'fps'))));
        opt.append(field('Quality', range(0.4, 0.9, 0.05, U.cfg.mirror.quality, (v) => Math.round(v * 100) + '%', (v) => commit((c) => { c.mirror.quality = v; }, 'q'))));
        opt.append(h('div', { class: 'help' }, 'There is a small delay. Great for keeping a YouTube video, chat or a timer on the phone.'));
        break;
      case 'dashboard':
        opt.append(field('Preset', seg([['gamer', 'Gamer', 'gamepad-2'], ['productivity', 'Productivity', 'briefcase']], p.preset || 'gamer', (v) => { edit((x) => { x.preset = v; }); rr(); })));
        opt.append(toggle(!!p.clockWeather, 'Show my city’s weather on the clock', U.cfg.weather.city ? 'City: ' + U.cfg.weather.city : 'Set your city in Integrations first', (v) => { edit((x) => { x.clockWeather = v; }); rr(); }));
        opt.append(zonesEditor(p, edit, rr));
        opt.append(h('div', { class: 'help' }, 'Up to 3 extra time zones show under the clock.'));
        break;
    }
    root.append(opt);

    const gen = h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Page'));
    if (U.cfg.rotate.enabled) gen.append(toggle(p.rotate !== false, 'Include in auto-slide', 'Turn off to skip this page when slides change by themselves', (v) => { edit((x) => { x.rotate = v; }); rr(); }));
    const idx = U.cfg.pages.indexOf(p);
    gen.append(h('div', { class: 'btns', style: { marginTop: '8px' } },
      h('button', { class: 'btn', disabled: idx === 0, onclick: () => { commit((c) => { const i = c.pages.findIndex((x) => x.id === p.id); c.pages.splice(i - 1, 0, c.pages.splice(i, 1)[0]); }); renderTop(); } }, ic('arrow-left'), 'Move left'),
      h('button', { class: 'btn', disabled: idx === U.cfg.pages.length - 1, onclick: () => { commit((c) => { const i = c.pages.findIndex((x) => x.id === p.id); c.pages.splice(i + 1, 0, c.pages.splice(i, 1)[0]); }); renderTop(); } }, 'Move right', ic('arrow-right')),
      h('button', { class: 'btn danger', disabled: U.cfg.pages.length < 2, onclick: () => {
        commit((c) => { c.pages = c.pages.filter((x) => x.id !== p.id); });
        U.pageId = U.cfg.pages[Math.max(0, idx - 1)].id; renderAll(); postPreview({ type: 'goto', pageId: U.pageId });
        toast('Page deleted. Ctrl+Z to undo');
      } }, ic('trash-2'), 'Delete page')));
    root.append(smartSwitch(p, edit, rr));
    root.append(gen);
    return root;
  }

  // Smart switch = Stream Deck "Smart Profiles": the phone follows the program in front on the PC.
  function smartSwitch(p, edit, rr) {
    const apps = p.autoApps || [];
    const sect = h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Smart switch'),
      h('div', { class: 'help' }, 'Your phone jumps to this page while one of these programs is in front on the PC, and goes back to where it was afterwards.'));
    sect.append(h('div', { class: 'chips' }, ...apps.map((x) => h('span', { class: 'chip app' }, ic('app-window'), x,
      h('button', { 'aria-label': 'Remove ' + x, onclick: () => { edit((y) => { y.autoApps = (y.autoApps || []).filter((z) => z !== x); }); rr(); } }, ic('x'))))));
    sect.append(h('div', { class: 'btns', style: { marginTop: '8px' } }, h('button', { class: 'btn sm', onclick: () => pickRunningApp((exe) => { edit((y) => { y.autoApps = [...new Set([...(y.autoApps || []), exe])]; }); rr(); }) }, ic('plus'), 'Add a program')));
    return sect;
  }
  async function pickRunningApp(onPick) {
    let close;
    const list = h('div', { class: 'runapps' }, h('div', { class: 'help' }, 'Looking at what\'s open on your PC…'));
    const own = h('input', { class: 'input', placeholder: 'Or type a program name, e.g. code.exe' });
    const addOwn = () => { let v = own.value.trim().toLowerCase(); if (!v) return; if (!/\.exe$/.test(v)) v += '.exe'; onPick(v); close(); };
    own.addEventListener('keydown', (e) => { if (e.key === 'Enter') addOwn(); });
    close = modal('Switch to this page when… is in front', h('div', null,
      h('p', { class: 'help', style: { marginTop: 0 } }, 'Programs with a window open right now. Open the one you want first if it is not listed.'), list,
      h('div', { style: { display: 'flex', gap: '8px', marginTop: '14px' } }, own, h('button', { class: 'btn primary', onclick: addOwn }, 'Add'))));
    let apps = [];
    try { apps = await pd.runningApps(); } catch {}
    list.replaceChildren(...apps.map((a) => {
      const im = h('span', { class: 'ai' }, ic('app-window'));
      pd.fileIcon(a.path).then((u) => { if (u) im.replaceChildren(h('img', { src: u, alt: '' })); }).catch(() => {});
      return h('button', { class: 'runapp', onclick: () => { onPick(a.exe); close(); } }, im, h('div', { class: 't' }, h('b', null, a.exe), h('small', null, a.title)));
    }));
    if (!apps.length) list.replaceChildren(h('div', { class: 'help' }, 'No windows found.'));
  }

  function zonesEditor(p, edit, rr) {
    let tzs = [];
    try { tzs = Intl.supportedValuesOf('timeZone'); } catch { tzs = ['UTC', 'America/New_York', 'Europe/London', 'Asia/Kolkata']; }
    const wrap = h('div', { class: 'field list-zones' }, h('span', null, 'Extra time zones'));
    (p.zones || []).forEach((z, i) => {
      wrap.append(h('div', { class: 'zone' },
        text(z.label, (v) => edit((x) => { x.zones[i].label = v; }, 'zl' + i), { placeholder: 'Label' }),
        select(tzs.map((t) => [t, t.replace(/_/g, ' ')]), z.tz, (v) => edit((x) => { x.zones[i].tz = v; })),
        h('button', { class: 'iconbtn', 'aria-label': 'Remove', onclick: () => { edit((x) => { x.zones.splice(i, 1); }); rr(); } }, ic('x'))));
    });
    if ((p.zones || []).length < 4) wrap.append(h('button', { class: 'btn sm', style: { alignSelf: 'flex-start', marginTop: '6px' }, onclick: () => { edit((x) => { x.zones = x.zones || []; x.zones.push({ label: 'New York', tz: 'America/New_York' }); }); rr(); } }, ic('plus'), 'Add time zone'));
    return wrap;
  }

  function mirrorPicker() {
    const box = h('div', { class: 'field' }, h('span', null, 'What to show'));
    const grid = h('div', { class: 'srcgrid', style: { gridTemplateColumns: '1fr 1fr' } }, h('div', { class: 'help' }, 'Loading screens and windows…'));
    box.append(grid, h('button', { class: 'btn sm', style: { alignSelf: 'flex-start' }, onclick: () => load() }, ic('refresh-cw'), 'Refresh list'));
    const load = async () => {
      const list = await pd.mirrorSources();
      const cur = U.cfg.mirror.sourceId;
      grid.replaceChildren(...list.slice(0, 16).map((s) => h('button', {
        class: 'srcbtn' + (s.id === cur || (!cur && s.screen && s === list.find((x) => x.screen)) ? ' on' : ''),
        onclick: () => { commit((c) => { c.mirror.sourceId = s.id; }); grid.querySelectorAll('.srcbtn').forEach((x) => x.classList.remove('on')); grid.children[list.indexOf(s)].classList.add('on'); },
      }, h('img', { src: s.thumb, alt: '' }), h('span', null, s.screen ? '🖥 ' + s.name : s.name))));
    };
    load();
    return box;
  }

  // ---------- look inspector ----------
  const THEMES = [
    ['midnight', 'Midnight', ['#0b1020', '#1c2847', '#4f8cff']], ['glass', 'Glass', ['#7c3aed', '#0ea5e9', '#db2777']],
    ['neon', 'Neon', ['#05050a', '#00f0ff', '#ff2bd6']], ['oled', 'Pure black', ['#000000', '#111111', '#f8fafc']],
    ['sunset', 'Sunset', ['#2b1031', '#3b1426', '#fb923c']], ['paper', 'Light', ['#eef2f7', '#ffffff', '#2563eb']],
    ['cyber', 'Cyberpunk', ['#140a22', '#1a0f2a', '#fcee0a'], 'linear-gradient(135deg,#ff00aa55,#140a22 45%,#00f0ff44)'],
    ['matrix', 'Matrix', ['#000000', '#001806', '#00ff66'], 'repeating-linear-gradient(0deg,#00ff6612 0 1px,transparent 1px 3px),#000'],
    ['synth', 'Synthwave', ['#261447', '#3b0f55', '#ff3ea5'], 'linear-gradient(180deg,#0d0221,#3b0f55 70%,#ff3ea5)'],
    ['tron', 'Tron', ['#01060f', '#021a2e', '#22d3ee'], 'linear-gradient(#22d3ee22 1px,transparent 1px) 0 0/12px 12px,linear-gradient(90deg,#22d3ee22 1px,transparent 1px) 0 0/12px 12px,#01060f'],
    ['carbon', 'Carbon', ['#131316', '#1f1f24', '#ef4444'], 'repeating-linear-gradient(45deg,#121214 0 4px,#19191c 4px 8px)'],
  ];
  const WALLPAPERS = [
    ['synthwave', 'Synthwave'], ['neon-city', 'Neon city'], ['circuit', 'Circuit'], ['hex', 'Hex grid'], ['matrix', 'Digital rain'],
    ['aurora', 'Aurora'], ['nebula', 'Nebula'], ['mesh', 'Soft glow'], ['mountains', 'Dusk'], ['carbon', 'Carbon'],
  ];
  const LIVE_WALLPAPERS = [
    ['synthwave-drive', 'Synthwave drive'], ['digital-rain', 'Digital rain'], ['warp-stars', 'Warp speed'], ['cyber-tunnel', 'Cyber tunnel'],
    ['neon-waves', 'Neon waves'], ['aurora-flow', 'Aurora'], ['particles', 'Bokeh'], ['glow-flow', 'Glow flow'],
  ];
  const isVideoUrl = (u) => /\.(mp4|webm|m4v|mov)$/i.test(u || '');
  const WALL_PRESETS = {
    vivid: { wallOpacity: 1, wallDim: 0.25, wallBlur: 0, tileBack: 0.3 },
    balanced: { wallOpacity: 1, wallDim: 0.5, wallBlur: 2, tileBack: 0.45 },
    clear: { wallOpacity: 1, wallDim: 0.62, wallBlur: 6, tileBack: 0.65 },
  };
  function lookInspector() {
    const L = U.cfg.look, R = U.cfg.rotate;
    const set = (fn, key) => commit((c) => fn(c), key);
    const rr = () => renderInspector();
    const root = h('div');
    root.append(h('div', { class: 'ins-head' }, h('div', { class: 'mini-tile', style: { background: 'linear-gradient(135deg,#4f8cff,#8b5cf6)' } }, ic('palette')), h('h2', null, 'Look', h('span', { class: 'kind' }, 'Everything updates live on your phone'))));
    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Theme'), h('div', { class: 'themes' }, ...THEMES.map(([id, name, sw]) => h('button', { class: 'theme' + (L.theme === id ? ' on' : ''), onclick: () => { set((c) => { c.look.theme = id; }); rr(); } },
      h('div', { class: 'sw', style: { background: id === 'glass' ? 'linear-gradient(135deg,#7c3aed,#0ea5e9)' : (THEMES.find((t) => t[0] === id)[3] || sw[0]) } }, h('i', { style: { background: sw[1], border: '1px solid rgba(255,255,255,.15)' } }), h('i', { style: { background: sw[2] } }), h('i', { style: { background: sw[1], border: '1px solid rgba(255,255,255,.15)' } }))
      , h('b', null, name))))));
    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Grid', h('span', { style: { textTransform: 'none', letterSpacing: 0, fontWeight: 500 } }, L.columns * L.rows + ' buttons per screen')),
      h('div', { class: 'row2' }, field('Columns', stepper(L.columns, 1, 10, (v) => { set((c) => { c.look.columns = v; }); rr(); })), field('Rows', stepper(L.rows, 1, 8, (v) => { set((c) => { c.look.rows = v; }); rr(); }))),
      toggle(L.portraitSwap !== false, 'Swap columns and rows in portrait', 'Keeps buttons square when you stand the phone up', (v) => { set((c) => { c.look.portraitSwap = v; }); rr(); })));
    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Buttons'),
      field('Shape', seg([['rounded', 'Rounded'], ['squircle', 'Squircle'], ['circle', 'Circle'], ['square', 'Square']], L.shape || 'rounded', (v) => { set((c) => { c.look.shape = v; }); rr(); })),
      field('Icon size', range(0.6, 1.5, 0.05, L.iconSize || 1, (v) => Math.round(v * 100) + '%', (v) => set((c) => { c.look.iconSize = v; }, 'iconSize'))),
      field('Spacing', range(2, 24, 1, L.gap ?? 10, (v) => v + ' px', (v) => set((c) => { c.look.gap = v; }, 'gap'))),
      toggle(L.showLabels !== false, 'Show button labels', 'Hide them for a cleaner, icon-only look', (v) => { set((c) => { c.look.showLabels = v; }); rr(); })));
    const custom = L.wallpaper && !L.wallpaper.startsWith('/p/wallpapers/');
    const customVideo = custom && isVideoUrl(L.wallpaper);
    const pickWall = (url, poster) => { set((c) => { c.look.wallpaper = url; c.look.wallPoster = poster || ''; }); rr(); };
    // Hovering a moving wallpaper plays it in the thumbnail.
    const hoverPlay = (btn, src) => {
      btn.addEventListener('mouseenter', () => { if (btn.querySelector('video')) return; const v = h('video', { src, muted: true, loop: true, playsinline: true }); v.muted = true; btn.prepend(v); v.play().catch(() => {}); });
      btn.addEventListener('mouseleave', () => { const v = btn.querySelector('video'); if (v && !btn.classList.contains('keep')) v.remove(); });
      return btn;
    };
    const ownTile = h('button', { class: 'wall upload' + (custom ? ' on' : '') + (customVideo ? ' keep' : ''), title: 'Use your own picture or video (MP4, WebM)',
      style: custom && !customVideo ? { backgroundImage: 'url("' + L.wallpaper + '")' } : null,
      onclick: async () => {
        const r = await pd.pickWallpaper();
        if (!r || !r.url) return;
        if (r.video && r.mb > 60) toast('That video is ' + r.mb + ' MB. It will work, but a short clip under 30 MB loads faster on the phone.');
        pickWall(r.url);
      } },
      customVideo ? h('video', { src: L.wallpaper + '#t=0.5', muted: true, preload: 'metadata', playsinline: true }) : null,
      custom ? null : ic('upload'), h('span', null, customVideo ? 'Your video' : custom ? 'Your picture' : 'Picture or video…'));
    if (customVideo) { ownTile.append(h('i', { class: 'play' }, ic('play'))); hoverPlay(ownTile, L.wallpaper); }
    const wallSect = h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Wallpaper'),
      h('div', { class: 'walls' },
        h('button', { class: 'wall none' + (!L.wallpaper ? ' on' : ''), title: 'No wallpaper', onclick: () => pickWall('') }, ic('ban'), h('span', null, 'None')),
        ...WALLPAPERS.map(([id, name]) => { const url = '/p/wallpapers/' + id + '.svg'; return h('button', { class: 'wall' + (L.wallpaper === url ? ' on' : ''), title: name, style: { backgroundImage: 'url("' + url + '")' }, onclick: () => pickWall(url) }, h('span', null, name)); }),
        ownTile),
      h('div', { class: 'lab sub' }, 'Animated', h('span', { style: { textTransform: 'none', letterSpacing: 0, fontWeight: 500 } }, 'Moving backgrounds · hover to preview')),
      h('div', { class: 'walls' },
        ...LIVE_WALLPAPERS.map(([id, name]) => {
          const url = '/p/wallpapers/live/' + id + '.mp4', poster = '/p/wallpapers/live/' + id + '.jpg';
          return hoverPlay(h('button', { class: 'wall live' + (L.wallpaper === url ? ' on' : ''), title: name, style: { backgroundImage: 'url("' + poster + '")' }, onclick: () => pickWall(url, poster) },
            h('i', { class: 'play' }, ic('play')), h('span', null, name)), url);
        })));
    if (L.wallpaper) {
      wallSect.append(
        field('Quick look', seg([['vivid', 'Vivid', 'sun'], ['balanced', 'Balanced', 'scale'], ['clear', 'Clear icons', 'eye']],
          Object.keys(WALL_PRESETS).find((k) => Object.entries(WALL_PRESETS[k]).every(([kk, v]) => (L[kk] ?? -1) === v)) || '',
          (v) => { set((c) => { Object.assign(c.look, WALL_PRESETS[v]); }); rr(); })),
        field('Wallpaper visibility', range(0.1, 1, 0.05, L.wallOpacity ?? 1, (v) => Math.round(v * 100) + '%', (v) => set((c) => { c.look.wallOpacity = v; }, 'wallOpacity'))),
        field('Darkness', range(0, 0.9, 0.05, L.wallDim ?? 0.55, (v) => Math.round(v * 100) + '%', (v) => set((c) => { c.look.wallDim = v; }, 'wallDim'))),
        field('Blur', range(0, 20, 1, L.wallBlur ?? 0, (v) => v + ' px', (v) => set((c) => { c.look.wallBlur = v; }, 'wallBlur'))),
        field('Button backing', range(0, 1, 0.05, L.tileBack ?? 0.4, (v) => Math.round(v * 100) + '%', (v) => set((c) => { c.look.tileBack = v; }, 'tileBack'))),
        h('div', { class: 'help' }, 'More darkness, a little blur and a stronger button backing make icons and labels easiest to see.'));
    }
    root.append(wallSect);
    root.append(h('div', { class: 'sect' }, h('div', { class: 'lab' }, 'Auto-slide'),
      toggle(R.enabled, 'Change pages by themselves', 'Tap a widget page on the phone to lock it in place', (v) => { set((c) => { c.rotate.enabled = v; }); rr(); }),
      R.enabled ? [
        field('Every', range(3, 60, 1, R.seconds, (v) => v + ' s', (v) => set((c) => { c.rotate.seconds = v; }, 'rs'))),
        field('Transition', seg([['slide', 'Slide'], ['fade', 'Fade']], R.transition || 'slide', (v) => { set((c) => { c.rotate.transition = v; }); rr(); })),
        field('After you touch the phone, wait', range(5, 120, 5, R.resumeAfter || 20, (v) => v + ' s', (v) => set((c) => { c.rotate.resumeAfter = v; }, 'ra'))),
      ] : null));
    return root;
  }

  // ===========================================================================
  //  FULL PANELS: connect / integrations / settings
  // ===========================================================================
  function renderPanel() {
    const panel = $('#panel');
    if (U.view === 'scenes') panel.replaceChildren(scenesPanel());
    else if (U.view === 'connect') panel.replaceChildren(connectPanel());
    else if (U.view === 'camera') panel.replaceChildren(cameraPanel());
    else if (U.view === 'mic') panel.replaceChildren(micPanel());
    else if (U.view === 'integrations') panel.replaceChildren(integrationsPanel());
    else if (U.view === 'settings') panel.replaceChildren(settingsPanel());
  }

  let qrCache = { url: null, img: null };
  async function loadQr() {
    const ip = U.qrIp || (U.state.lanIps[0] && U.state.lanIps[0].ip);
    if (!ip) return;
    const url = 'http://' + ip + ':' + U.state.port + '/?k=' + encodeURIComponent(U.cfg.token);
    if (qrCache.url !== url) { qrCache = { url, img: await pd.qr(url) }; }
    if (U.view === 'connect') renderPanel();
  }

  function unlockBox() {
    const st = U.state.unlock || {};
    const last = st.last && st.last.at ? st.last : null;
    const pin = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'off', placeholder: st.hasPin ? '•••• saved' : 'Phone PIN (leave empty for swipe-only)', style: { maxWidth: '240px' } });
    const save = async () => {
      try { await pd.unlockSetPin(pin.value); pin.value = ''; toast('PIN saved'); } catch (e) { toast(String(e.message || e).replace(/^.*Error: /, ''), true); }
    };
    return h('div', { class: 'sub', style: { margin: '0 0 10px 34px', display: 'grid', gap: '8px' } },
      h('div', { class: 'btns', style: { alignItems: 'center' } },
        pin,
        h('button', { class: 'btn sm primary', onclick: save }, ic('lock'), st.hasPin ? 'Change PIN' : 'Save PIN'),
        st.hasPin ? h('button', { class: 'btn sm', onclick: async () => { await pd.unlockSetPin(''); toast('PIN removed'); } }, ic('trash-2'), 'Remove PIN') : null,
        h('button', { class: 'btn sm', onclick: async () => { toast('Unlocking the phone…', false, 'smartphone'); const r = await pd.unlockTest(); toast(r.ok ? 'Done: ' + r.steps.join(', ') : r.error, !r.ok); } }, ic('play'), 'Try it now')),
      h('small', { style: { opacity: .75 } }, 'Only needed if your phone has a PIN. It is stored encrypted on this PC (Windows account only), never sent to the deck page or included in backups, and only typed into the phone over the USB cable. Patterns can’t be typed: switch the phone to a PIN or swipe.'),
      last ? h('small', { style: { opacity: .75 } }, (last.ok ? '✓ ' : '⚠ ') + 'Last time (' + new Date(last.at).toLocaleTimeString() + '): ' + (last.ok ? last.steps.join(', ') : last.error)) : null);
  }

  function connectPanel() {
    const S = U.state;
    const devs = S.devices || [];
    const phones = S.phones || [];
    const usb = h('div', { class: 'card' },
      h('h3', null, ic('usb'), 'USB cable', h('span', { class: 'chip ok', style: { marginLeft: 'auto' } }, 'Recommended')),
      h('p', null, 'Fastest and steadiest. Charges your phone too. Needs “USB debugging” turned on once.'),
      devs.length ? devs.map((d) => h('div', { class: 'devrow' }, h('span', { class: 'ic big', style: { '--m': 'url(/lucide/smartphone.svg)' } }),
        h('div', { class: 't' }, h('b', null, d.name || d.serial), h('small', null, d.state === 'device' ? (d.ready ? 'Ready · Android ' + (d.android || '') : (d.error || 'Setting up…')) : d.state === 'unauthorized' ? 'Look at your phone and tap “Allow” (tick “Always allow”)' : d.state)),
        d.state === 'device' ? h('span', { class: 'chip ok' }, ic('check'), 'Connected') : h('span', { class: 'chip warn' }, d.state === 'unauthorized' ? 'Waiting for Allow' : d.state),
        d.state === 'device' ? h('button', { class: 'btn primary sm', onclick: async () => { await pd.openOnPhone(d.serial); toast('Opening the deck on ' + (d.name || 'your phone')); } }, ic('external-link'), 'Open on phone') : null))
        : h('div', { class: 'devrow' }, h('span', { class: 'ic big', style: { '--m': 'url(/lucide/cable.svg)', color: 'var(--dim)' } }), h('div', { class: 't' }, h('b', null, 'No phone plugged in'), h('small', null, 'Plug in your phone. It shows up here in a few seconds.'))),
      toggle(U.cfg.adb.autoLaunch, 'Open the deck automatically when plugged in', null, (v) => { commit((c) => { c.adb.autoLaunch = v; }); renderPanel(); }),
      toggle(U.cfg.adb.stayAwake, 'Keep the phone screen on while plugged in', 'Uses Android\'s “Stay awake” setting', (v) => { commit((c) => { c.adb.stayAwake = v; }); renderPanel(); }),
      U.cfg.adb.stayAwake && devs.some((d) => d.stayAwakeBlocked)
        ? h('div', { class: 'note' }, ic('alert-triangle'), h('div', null, 'Your phone doesn’t let the PC switch this on. On the phone open ', h('b', null, 'Settings → Additional settings → Developer options'), ' and turn on ', h('b', null, 'Stay awake'), '. (While the deck is open it keeps the screen on by itself.)'))
        : null,
      toggle(U.cfg.adb.autoFullscreen !== false, 'Open the deck in full screen', 'PhoneDeck taps the phone for you, so Chrome hides its address bar', (v) => { commit((c) => { c.adb.autoFullscreen = v; }); renderPanel(); }),
      toggle(!!U.cfg.adb.autoUnlock, 'Unlock the phone automatically', 'When the PC starts or wakes up, and when you plug the phone in', (v) => { commit((c) => { c.adb.autoUnlock = v; }); renderPanel(); }),
      U.cfg.adb.autoUnlock ? unlockBox() : null,
      toggle(U.cfg.adb.sleepWithPc !== false, 'Turn the phone screen off when the PC shuts down', 'On shutdown the deck closes on the phone (Chrome closes, home screen). When the PC sleeps or PhoneDeck closes the screen just goes off. The deck comes back when the PC is back.', (v) => { commit((c) => { c.adb.sleepWithPc = v; }); renderPanel(); }),
      h('details', { class: 'howto', open: !devs.some((d) => d.state === 'device') },
        h('summary', null, ic('help-circle'), 'First time? Turn on USB debugging (any Android phone)'),
        h('ol', { class: 'steps' },
          h('li', null, h('span', null, 'On the phone open ', h('b', null, 'Settings → About phone'), ' and tap ', h('b', null, 'Build number'), ' 7 times until it says “You are now a developer”. ', h('small', { style: { display: 'block', opacity: .7, marginTop: '4px' } }, 'realme/OPPO: About phone → Version → Build number · Samsung: About phone → Software information → Build number · Xiaomi: About phone → MIUI / OS version.'))),
          h('li', null, h('span', null, 'Open ', h('b', null, 'Developer options'), ' (usually ', h('b', null, 'Settings → System'), ', or ', h('b', null, 'Additional settings'), ' on realme) and turn on ', h('b', null, 'USB debugging'), '. Turning on ', h('b', null, 'Stay awake'), ' there too keeps the screen on while charging.')),
          h('li', null, h('span', null, 'Plug the phone into this PC. On the phone tap ', h('b', null, 'Allow'), ' (tick ', h('b', null, 'Always allow from this computer'), ').')),
          h('li', null, h('span', null, 'Done: the deck opens on your phone by itself. In Chrome tap ', h('b', null, '⋮ → Add to Home screen → Install'), ' for a fullscreen app icon.'))),
        h('div', { class: 'note info' }, ic('info'), h('div', null, 'Phone not showing up? Use a cable that can copy files (many cheap cables only charge), plug into a port on the back of the PC, then pull down the phone’s notification bar, tap “USB charging” and choose ', h('b', null, 'File transfer'), '.'))),
      h('div', { class: 'btns', style: { marginTop: '12px' } }, h('button', { class: 'btn sm', onclick: async () => { await pd.adbReconnect(); toast('USB connection refreshed'); } }, ic('refresh-cw'), 'Refresh USB connection')));

    const ips = S.lanIps || [];
    const wifi = h('div', { class: 'card' },
      h('h3', null, ic('wifi'), 'Wi-Fi (no cable)'),
      h('p', null, 'Scan this with your phone\'s camera. Phone and PC must be on the same Wi-Fi.'),
      ips.length ? h('div', { class: 'qrbox' },
        qrCache.img ? h('img', { src: qrCache.img, alt: 'QR code to open PhoneDeck on your phone' }) : h('div', { class: 'spinner' }),
        h('div', { style: { flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: '10px' } },
          h('ol', { class: 'steps', style: { margin: 0 } },
            h('li', null, h('span', null, 'Open the camera and point it at the code.')),
            h('li', null, h('span', null, 'Tap the link: the deck opens in Chrome.')),
            h('li', null, h('span', null, 'Tap ', h('b', null, '⋮ → Add to Home screen'), ' to keep it.'))),
          ips.length > 1 ? field('Network', select(ips.map((x) => [x.ip, x.ip + ' · ' + x.name]), U.qrIp || ips[0].ip, (v) => { U.qrIp = v; loadQr(); })) : null,
          h('div', { class: 'urlbox' }, qrCache.url || ''))) : h('div', { class: 'empty' }, ic('wifi-off'), h('div', null, 'This PC isn\'t on a network right now.')),
      h('div', { class: 'note' }, ic('shield-alert'), h('div', null, 'Not loading on the phone? Allow PhoneDeck in Windows Firewall (Private networks). If NordVPN is on, enable ', h('b', null, 'Allow LAN / local network discovery'), '.')),
      h('div', { class: 'btns', style: { marginTop: '12px' } }, h('button', { class: 'btn sm danger', onclick: async () => { await pd.resetToken(); qrCache = {}; toast('New key made. Wi-Fi phones need to scan again.'); } }, ic('key-round'), 'New access key (disconnect Wi-Fi phones)')));

    const list = h('div', { class: 'card', style: { gridColumn: '1 / -1' } }, h('h3', null, ic('monitor-smartphone'), 'Connected now'),
      phones.length ? phones.map((p) => h('div', { class: 'devrow' }, h('span', { class: 'ic big', style: { '--m': 'url(/lucide/' + (p.via === 'usb' ? 'usb' : 'wifi') + '.svg)' } }),
        h('div', { class: 't' }, h('b', null, deviceName(p.info)), h('small', null, (p.via === 'usb' ? 'USB cable' : 'Wi-Fi · ' + p.ip.replace('::ffff:', '')) + (p.info && p.info.standalone ? ' · installed app' : ' · in browser'))),
        h('span', { class: 'chip ok' }, h('span', { class: 'dot ok' }), 'Live')))
        : h('div', { class: 'help' }, 'Nothing connected yet. Use either method above.'));
    return h('div', { class: 'cards' }, usb, wifi, list);
  }
  function deviceName(info) {
    const ua = (info && info.ua) || '';
    const m = ua.match(/Android [\d.]+; ([^;)]+)/);
    const model = m ? m[1].trim() : 'Phone';
    if (/RMX1901/i.test(model)) return 'realme X';
    // Newer Chrome hides the model and sends just "K".
    return model === 'K' ? 'Android phone' : model;
  }

  // ---------- phone as microphone ----------
  const micBar = h('i'), micMeter = h('div', { class: 'micmeter', role: 'img', 'aria-label': 'Microphone level' }, micBar);
  function micLevel(v) {
    const db = v > 0 ? 20 * Math.log10(v) : -60;
    micBar.style.width = Math.max(0, Math.min(100, (db + 60) / 60 * 100)) + '%';
    micBar.className = db > -1.5 ? 'hot' : '';
  }
  // A cable installer can make itself the default speaker, and then the PC goes silent.
  async function micCheckDefault() {
    try { const d = (await pd.audioDevices(0)).find((x) => x.isDefault); U.micCableDefault = !!(d && /^CABLE In/i.test(d.name)); } catch { U.micCableDefault = false; }
    if (U.view === 'mic') renderPanel();
  }
  function micRefresh() {
    if (U.view !== 'mic' || JSON.stringify(U.state.mic) === U.micDrawn) return;
    if (document.activeElement && document.activeElement.closest('#panel input')) return;
    renderPanel();
  }
  function micPanel() {
    U.micDrawn = JSON.stringify(U.state.mic);
    const M = U.state.mic || {}, out = M.out || {}, ph = M.phone, set = U.cfg.mic;
    const setM = (patch) => { commit((c) => { Object.assign(c.mic, patch); }); renderPanel(); };
    const cmd = async (c) => { const r = await pd.micCommand(c); if (!r.ok) toast(r.error, true); };
    const link = (text, v) => h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView(v); } }, text);
    const isVb = /^CABLE Input/i.test(out.device || '');
    const pickName = isVb ? 'CABLE Output' : 'the recording side of ' + out.device;
    if (!ph) micLevel(0);

    const cable = h('div', { class: 'card' }, h('h3', null, ic('cable'), 'Virtual cable'),
      out.device ? h('div', { class: 'devrow' }, ic('circle-check'), h('div', { class: 't' }, h('b', null, 'Ready'), h('small', null, 'In your apps, pick “' + pickName + '” as the microphone')))
        : [h('p', null, 'Windows needs a small free driver, VB-CABLE, so apps can see your phone as a microphone. Install it once: download it, unzip it, right-click VBCABLE_Setup_x64 and choose “Run as administrator”, then restart the PC.'),
          h('div', { class: 'btns', style: { marginTop: '10px' } }, h('button', { class: 'btn primary', onclick: () => pd.openExternal('https://vb-audio.com/Cable/') }, ic('download'), 'Get VB-CABLE'))],
      U.micCableDefault ? h('div', { class: 'note', style: { marginTop: '10px' } }, ic('triangle-alert'), h('div', null, 'Windows is playing all PC sound into the cable, so you won\'t hear anything and others will hear your PC. Choose your speakers as the output again. ',
        h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); pd.openExternal('ms-settings:sound'); } }, 'Open Windows sound settings'))) : null,
      (out.devices || []).length ? field('Send the sound to', select([['', 'Find the cable automatically'], ...out.devices.map((d) => [d, d])], set.output, (v) => setM({ output: v })), 'Only change this if you use another virtual cable, such as VoiceMeeter.') : null);

    let line;
    if (ph) line = h('div', { class: 'help' }, ph.muted ? 'Muted' : 'Phone microphone is on. Speak and watch the bar move.');
    else if (M.error) line = h('div', { class: 'note' }, ic('triangle-alert'), h('div', null, M.error));
    else if (M.capable) line = h('div', { class: 'help' }, 'The first time, Chrome on the phone asks to use the microphone: tap “Allow”.');
    else if (M.wifiOnly) line = h('div', { class: 'note' }, ic('usb'), h('div', null, 'Your phone is connected over Wi-Fi. Chrome only shares the microphone over USB, so plug the phone in with a cable.'));
    else line = h('div', { class: 'note info' }, ic('smartphone'), h('div', null, 'Connect your phone with a USB cable (see ', link('Connect phone', 'connect'), ').'));
    const live = h('div', { class: 'card' }, h('h3', null, ic('mic'), 'Phone microphone', ph && !ph.muted ? h('span', { class: 'chip bad', style: { marginLeft: 'auto' } }, '● On') : null),
      micMeter, line,
      h('div', { class: 'btns', style: { marginTop: '10px' } },
        ph ? h('button', { class: 'btn', onclick: () => cmd('stop') }, ic('mic-off'), 'Stop') : h('button', { class: 'btn primary', disabled: !M.capable, onclick: () => cmd('start') }, ic('mic'), 'Start phone microphone'),
        ph ? h('button', { class: 'btn' + (ph.muted ? ' primary' : ''), onclick: () => cmd('mute') }, ic(ph.muted ? 'mic' : 'mic-off'), ph.muted ? 'Unmute' : 'Mute') : null));

    const opts = h('div', { class: 'card' }, h('h3', null, ic('sliders-horizontal'), 'Sound'),
      field('Loudness', range(0, 4, 0.1, set.gain, (v) => Math.round(v * 100) + '%', (v) => commit((c) => { c.mic.gain = v; }))),
      toggle(set.clean, 'Clean up my voice', 'Removes background noise and echo and evens out the level. Good for calls. Turn it off for music or voice recording', (v) => setM({ clean: v })),
      toggle(set.autoStart, 'Start when the phone connects', 'The microphone turns on by itself each time the deck opens on the phone', (v) => setM({ autoStart: v })));
    return h('div', { class: 'cards' }, live, cable, opts);
  }

  // ---------- phone as webcam ----------
  // The preview picture is one <img> kept across re-renders so it doesn't flicker.
  const camImg = h('img', { class: 'camprev-img', alt: '', title: 'Click to focus here' });
  // Click the preview to focus there: map the 1280x720 picture back to the phone camera's own picture.
  camImg.addEventListener('click', async (e) => {
    const ph = U.state.camera && U.state.camera.phone, set = U.cfg.camera;
    if (!ph || !ph.w || !ph.h || !(ph.adj && ph.adj.focusAt && ph.adj.caps && ph.adj.caps.focusMode)) return; // fixed-focus camera: nothing to do
    const r = camImg.getBoundingClientRect();
    let X = (e.clientX - r.left) / r.width * 1280, Y = (e.clientY - r.top) / r.height * 720;
    if (set.mirror) X = 1280 - X;
    const landscape = ph.w >= ph.h;
    const sc = landscape || set.fit === 'cover' ? Math.max(1280 / ph.w, 720 / ph.h) : Math.min(1280 / ph.w, 720 / ph.h);
    const x = (X - (1280 - ph.w * sc) / 2) / (ph.w * sc), y = (Y - (720 - ph.h * sc) / 2) / (ph.h * sc);
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    const dot = h('span', { class: 'camprev-ring', style: { left: e.clientX - r.left + 'px', top: e.clientY - r.top + 'px' } });
    camImg.parentNode.append(dot); setTimeout(() => dot.remove(), 1200);
    const res = await pd.camCommand('focusAt', { x, y });
    if (!res.ok) toast(res.error, true);
  });
  // Redraw the Camera tab when its state changed since it was last drawn (not while a slider is being dragged).
  function camRefresh() {
    if (U.view !== 'camera' || JSON.stringify(U.state.camera) === U.camDrawn) return;
    if (document.activeElement && document.activeElement.closest('#panel input')) return;
    renderPanel();
  }
  function cameraPanel() {
    U.camDrawn = JSON.stringify(U.state.camera);
    const C = U.state.camera || {};
    const D = C.driver || {};
    const set = U.cfg.camera;
    const ph = C.phone;
    const setC = (patch) => { commit((c) => { Object.assign(c.camera, patch); }); renderPanel(); };
    const cmd = async (c, v) => { const r = await pd.camCommand(c, v); if (!r.ok) toast(r.error, true); };

    // 1. the driver
    let drv;
    if (!D.supported) drv = h('div', { class: 'note' }, ic('triangle-alert'), h('div', null, 'The PhoneDeck Camera needs Windows 11.'));
    else if (!D.shipped) drv = h('div', { class: 'note' }, ic('triangle-alert'), h('div', null, 'This copy of PhoneDeck was built without the camera driver.'));
    else if (!D.installed || !D.upToDate) drv = [
      h('p', null, D.installed ? 'A newer version of the camera driver comes with this PhoneDeck.' : 'Install it once. Windows asks for permission (“Yes” on the admin prompt) because cameras are shared by every app on the PC.'),
      h('div', { class: 'btns' }, h('button', { class: 'btn primary', disabled: D.busy, onclick: async () => {
        const r = await pd.camInstall();
        r.ok ? toast('PhoneDeck Camera installed') : toast(r.error, true);
      } }, ic('download'), D.busy ? 'Installing…' : D.installed ? 'Update the camera' : 'Install PhoneDeck Camera')),
    ];
    else drv = [
      h('div', { class: 'devrow', style: { marginTop: '6px' } }, ic('webcam'), h('div', { class: 't' }, h('b', null, 'PhoneDeck Camera'),
        h('small', null, !set.enabled ? 'Turned off' : D.host === 'ready' ? (D.inUse ? 'In use by ' + D.inUse + (D.inUse > 1 ? ' apps' : ' app') + ' right now' : 'Ready: pick it as the camera in your video app') : D.host === 'error' ? 'Could not start (' + (D.hostError || 'error') + ')' : 'Starting…')),
        h('span', { class: 'chip ' + (!set.enabled ? '' : D.host === 'ready' ? 'ok' : D.host === 'error' ? 'bad' : 'warn') }, !set.enabled ? 'Off' : D.host === 'ready' ? (D.inUse ? 'Live' : 'Ready') : D.host === 'error' ? 'Error' : '…')),
      toggle(set.enabled, 'Show “PhoneDeck Camera” in apps', 'Turn off to hide it from the camera list', (v) => setC({ enabled: v })),
    ];
    const driver = h('div', { class: 'card' }, h('h3', null, ic('webcam'), 'PhoneDeck Camera'), drv);

    // 2. live preview + controls
    const capable = C.capable || [];
    let phoneLine;
    if (ph) phoneLine = h('div', { class: 'help' }, (ph.error ? ph.error : 'Phone camera on' + (ph.w ? ' · ' + ph.w + '×' + ph.h : '') + ' · ' + (ph.facing === 'environment' ? 'back camera' : 'front camera') + ' · ' + (ph.via === 'usb' ? 'USB' : 'Wi-Fi')));
    else if (capable.length) phoneLine = h('div', { class: 'help' }, set.autoStart ? 'Your phone camera starts by itself when an app opens “PhoneDeck Camera”. Or start it now:' : 'Start it here or with the Camera button on the phone.');
    else if (C.wifiOnly) phoneLine = h('div', { class: 'note' }, ic('usb'), h('div', null, 'Your phone is connected over Wi-Fi. Chrome only lets a web page use the camera over a secure connection, so plug the phone in with a USB cable for the camera.'));
    else phoneLine = h('div', { class: 'note info' }, ic('smartphone'), h('div', null, 'Connect your phone with a USB cable (see ', h('a', { href: '#', style: { color: '#fff' }, onclick: (e) => { e.preventDefault(); setView('connect'); } }, 'Connect phone'), ').'));
    const caps = (ph && ph.caps) || {};
    const preview = h('div', { class: 'card' }, h('h3', null, ic('video'), 'Preview', ph && D.inUse ? h('span', { class: 'chip bad', style: { marginLeft: 'auto' } }, '● Live') : null),
      h('div', { class: 'camprev' + (ph ? ' on' : '') }, ph ? camImg : h('div', { class: 'camprev-off' }, ic('video-off'), h('span', null, 'Phone camera is off'))),
      phoneLine,
      h('div', { class: 'btns', style: { marginTop: '10px' } },
        ph ? h('button', { class: 'btn', onclick: () => cmd('stop') }, ic('video-off'), 'Stop') : h('button', { class: 'btn primary', disabled: !capable.length, onclick: () => cmd('start') }, ic('video'), 'Start phone camera'),
        ph ? h('button', { class: 'btn', onclick: () => cmd('flip') }, ic('switch-camera'), 'Switch camera') : null,
        ph && caps.torch ? h('button', { class: 'btn' + (ph.torch ? ' primary' : ''), onclick: () => cmd('torch') }, ic('flashlight'), 'Flashlight') : null),
      ph && caps.zoom && caps.zoom.max > caps.zoom.min ? field('Zoom', range(caps.zoom.min, caps.zoom.max, caps.zoom.step || 0.1, ph.zoom || caps.zoom.min, (v) => v.toFixed(1) + '×', (v) => { clearTimeout(U.zoomT); U.zoomT = setTimeout(() => cmd('zoom', v), 120); })) : null);

    // 2b. exposure, focus, white balance, image: what this phone's camera offers
    let adjCard = null;
    const A = ph && ph.adj;
    if (A) {
      const c = A.caps || {}, s = A.set || {};
      U.adjT = U.adjT || {};
      const adj = (patch) => cmd('adj', patch);
      const MODE = { continuous: 'Auto', manual: 'Manual', 'single-shot': 'Locked' };
      const FMT = {
        exposureTime: (v) => { const t = v / 10000; return !(t > 0) ? '–' : t >= 1 ? t.toFixed(1) + ' s' : '1/' + Math.round(1 / t) + ' s'; },
        iso: (v) => 'ISO ' + Math.round(v),
        exposureCompensation: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' EV',
        colorTemperature: (v) => Math.round(v) + ' K',
        focusDistance: (v) => v.toFixed(2),
      };
      const modes = (k) => c[k] ? seg(c[k].filter((m) => m !== 'single-shot' || s[k] === m).map((m) => [m, MODE[m]]), s[k], (v) => adj({ [k]: v })) : null;
      const slider = (k, label, help) => {
        const r = c[k];
        if (!r) return null;
        const fmt = FMT[k] || ((v) => String(Math.round(v * 10) / 10));
        const send = (v) => { clearTimeout(U.adjT[k]); U.adjT[k] = setTimeout(() => adj({ [k]: v }), 80); };
        const val = Math.min(r.max, Math.max(r.min, s[k] != null ? s[k] : r.min));
        if (r.log) { // 0..1000 on a log scale (shutter)
          const toV = (p) => r.min * Math.pow(r.max / r.min, p / 1000);
          return field(label, range(0, 1000, 1, Math.round(1000 * Math.log(val / r.min) / Math.log(r.max / r.min)), (p) => fmt(toV(p)), (p) => send(toV(p))), help);
        }
        return field(label, range(r.min, r.max, r.step || (r.max - r.min) / 100, val, fmt, send), help);
      };
      const expManual = s.exposureMode === 'manual' || !c.exposureMode;
      const rows = [
        c.exposureMode ? field('Exposure', modes('exposureMode'), expManual ? 'You set the shutter and ISO. Faster shutter = less blur but darker.' : 'The phone sets the light by itself.') : null,
        expManual ? [slider('exposureTime', 'Shutter'), slider('iso', 'ISO')] : null,
        !expManual || !c.exposureTime ? slider('exposureCompensation', 'Exposure brightness') : null,
        c.focusMode ? field('Focus', modes('focusMode'), A.focusAt ? 'Click the preview (or tap the phone screen) to focus on that spot.' : null) : null,
        s.focusMode === 'manual' ? slider('focusDistance', 'Focus distance') : null, // fixed-focus lenses (most selfie cameras) have no manual focus
        c.whiteBalanceMode ? field('White balance', modes('whiteBalanceMode')) : null,
        s.whiteBalanceMode === 'manual' || !c.whiteBalanceMode ? slider('colorTemperature', 'Colour temperature', 'Lower = warmer (orange), higher = cooler (blue).') : null,
        slider('brightness', 'Brightness'), slider('contrast', 'Contrast'), slider('saturation', 'Colour (saturation)'), slider('sharpness', 'Sharpness'),
      ].flat().filter(Boolean);
      adjCard = h('div', { class: 'card' }, h('h3', null, ic('aperture'), 'Camera controls'),
        rows.length ? rows : h('p', null, 'This phone camera doesn’t offer manual controls in Chrome.'),
        toggle(!!ph.grid, 'Framing grid on the phone', 'Thirds lines on the phone screen to line up the shot (not shown in the video)', (v) => cmd('grid', v)),
        rows.length ? h('div', { class: 'btns', style: { marginTop: '10px' } }, h('button', { class: 'btn', onclick: () => cmd('adjreset') }, ic('rotate-ccw'), 'Everything back to auto')) : null,
        h('div', { class: 'help' }, 'Saved on the phone for the ' + (ph.facing === 'environment' ? 'back' : 'front') + ' camera; the other camera keeps its own.'));
    }

    // 3. settings
    const opts = h('div', { class: 'card' }, h('h3', null, ic('sliders-horizontal'), 'Picture'),
      toggle(set.autoStart, 'Start the phone camera automatically', 'When Zoom, Meet, Teams… open “PhoneDeck Camera”, and stop it again when they close it', (v) => setC({ autoStart: v })),
      field('Camera', seg([['user', 'Front (selfie)', 'smile'], ['environment', 'Back (better)', 'camera']], set.facing, (v) => setC({ facing: v }))),
      field('Phone held upright', seg([['contain', 'Show everything'], ['cover', 'Fill (crop)']], set.fit, (v) => setC({ fit: v })), 'Turn the phone sideways for a full wide picture. Upright, “Show everything” adds soft blurred sides.'),
      field('Quality', seg([['sd', 'Light'], ['hd', 'HD'], ['fhd', 'Full HD']], set.quality, (v) => setC({ quality: v })), 'The camera always sends 1280 × 720. Full HD from the phone gives a slightly sharper picture but uses more battery.'),
      toggle(!!set.mirror, 'Mirror the picture', 'Video apps already mirror your own view, so leave this off unless text looks backwards to others', (v) => setC({ mirror: v })));

    const how = h('div', { class: 'card' }, h('h3', null, ic('help-circle'), 'How to use it'),
      h('ol', { class: 'steps' },
        h('li', null, h('span', null, 'Plug the phone in with USB so the deck opens on it.')),
        h('li', null, h('span', null, 'In Zoom, Google Meet, Teams, Discord or OBS pick ', h('b', null, 'PhoneDeck Camera'), ' as the camera. Some apps list it as “PhoneDeck Camera (Windows Virtual Camera)”.')),
        h('li', null, h('span', null, 'The phone camera starts by itself. The first time, Chrome on the phone asks to allow the camera: tap ', h('b', null, 'Allow'), '.')),
        h('li', null, h('span', null, 'Put the phone on a stand, sideways, back camera towards you for the best picture. The phone screen dims after a minute to save battery.'))),
      D.installed ? h('div', { class: 'btns', style: { marginTop: '10px' } }, h('button', { class: 'btn sm', disabled: D.busy, onclick: async () => {
        const r = await pd.camUninstall();
        r.ok ? toast('PhoneDeck Camera removed') : toast(r.error, true);
      } }, ic('trash-2'), 'Remove the camera driver')) : null);
    return h('div', { class: 'cards' }, driver, preview, adjCard, opts, how);
  }

  function integrationsPanel() {
    const W = U.cfg.weather, O = U.cfg.obs, S = U.state.obs || {};
    const results = h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '8px' } });
    const q = h('input', { class: 'input', placeholder: 'Type your city, e.g. London', value: '' });
    let qt = null;
    q.addEventListener('input', () => {
      clearTimeout(qt);
      const v = q.value.trim();
      if (v.length < 2) { results.replaceChildren(); return; }
      qt = setTimeout(async () => {
        try {
          const list = await pd.searchCity(v);
          results.replaceChildren(...(list.length ? list.map((c) => h('button', { class: 'devrow', style: { marginTop: 0, textAlign: 'left' }, onclick: () => {
            commit((cfg) => { cfg.weather.city = c.name; cfg.weather.lat = c.lat; cfg.weather.lon = c.lon; });
            q.value = ''; results.replaceChildren(); renderPanel(); toast('Weather set to ' + c.name);
          } }, ic('map-pin'), h('div', { class: 't' }, h('b', null, c.name), h('small', null, c.region)))) : [h('div', { class: 'help' }, 'No match. Try the nearest big city.')]));
        } catch { results.replaceChildren(h('div', { class: 'help' }, 'Couldn\'t search: is this PC online?')); }
      }, 350);
    });
    const weather = h('div', { class: 'card' }, h('h3', null, ic('cloud-sun'), 'Weather'), h('p', null, 'Free forecast from Open-Meteo. No account needed.'),
      W.city ? h('div', { class: 'devrow', style: { marginTop: 0 } }, ic('map-pin'), h('div', { class: 't' }, h('b', null, W.city), h('small', null, W.lat.toFixed(2) + ', ' + W.lon.toFixed(2))), h('span', { class: 'chip ok' }, 'Active')) : null,
      field(W.city ? 'Change city' : 'Your city', q), results,
      field('Units', seg([['c', '°C · km/h'], ['f', '°F · mph']], W.units, (v) => { commit((c) => { c.weather.units = v; }); renderPanel(); })));

    const pass = h('input', { class: 'input', type: 'password', value: O.password, placeholder: 'From OBS → Tools → WebSocket Server Settings' });
    pass.addEventListener('change', () => commit((c) => { c.obs.password = pass.value; }));
    const host = h('input', { class: 'input', value: O.host });
    host.addEventListener('change', () => commit((c) => { c.obs.host = host.value.trim() || '127.0.0.1'; }));
    const port = h('input', { class: 'input', type: 'number', value: O.port });
    port.addEventListener('change', () => commit((c) => { c.obs.port = +port.value || 4455; }));
    const obs = h('div', { class: 'card' }, h('h3', null, ic('radio'), 'OBS Studio', O.enabled ? h('span', { class: 'chip ' + (S.connected ? 'ok' : 'bad'), style: { marginLeft: 'auto' } }, S.connected ? 'Connected' : S.error || 'Connecting…') : null),
      h('p', null, 'Switch scenes, go live, record and mute from your phone. Buttons glow when they\'re active.'),
      toggle(O.enabled, 'Connect to OBS', null, (v) => { commit((c) => { c.obs.enabled = v; }); renderPanel(); }),
      O.enabled ? [h('div', { class: 'row2' }, field('Computer', host), field('Port', port)), field('Password', pass),
        S.connected ? h('div', { class: 'help', style: { marginTop: '10px' } }, (S.scenes || []).length + ' scenes · ' + (S.inputs || []).length + ' audio/video sources found. Add an OBS button on the Deck page.') : null] : null,
      h('details', { class: 'howto' }, h('summary', null, ic('help-circle'), 'How to turn this on in OBS'),
        h('ol', { class: 'steps' }, h('li', null, h('span', null, 'In OBS open ', h('b', null, 'Tools → WebSocket Server Settings'), '.')), h('li', null, h('span', null, 'Tick ', h('b', null, 'Enable WebSocket server'), '. Click ', h('b', null, 'Show Connect Info'), ' and copy the password here.')), h('li', null, h('span', null, 'Keep port ', h('b', null, '4455'), ' and computer ', h('b', null, '127.0.0.1'), ' if OBS runs on this PC.')))));

    const mirror = h('div', { class: 'card' }, h('h3', null, ic('cast'), 'Screen mirror'), h('p', null, 'Choose which screen or window the “Screen mirror” page shows.'), mirrorPicker());
    return h('div', { class: 'cards' }, weather, obs, mirror);
  }

  function settingsPanel() {
    const A = U.cfg.app;
    const general = h('div', { class: 'card' }, h('h3', null, ic('power'), 'Startup'),
      toggle(!!U.state.loginItem, 'Start PhoneDeck with Windows', 'Your phone deck is ready as soon as the PC boots', async (v) => { await pd.setLogin(v); U.state.loginItem = v; commit((c) => { c.app.startWithWindows = v; }); renderPanel(); }),
      toggle(A.startMinimized, 'Start hidden in the tray', 'Runs quietly in the background', (v) => { commit((c) => { c.app.startMinimized = v; }); renderPanel(); }),
      toggle(A.closeToTray, 'Closing the window keeps PhoneDeck running', 'Right-click the tray icon to quit', (v) => { commit((c) => { c.app.closeToTray = v; }); renderPanel(); }));
    const spk = h('div', { class: 'card' }, h('h3', null, ic('speaker'), 'Phone speaker'),
      field('Sound delay (buffer)', range(0.06, 0.4, 0.02, U.cfg.speaker.latency, (v) => Math.round(v * 1000) + ' ms', (v) => commit((c) => { c.speaker.latency = v; }, 'latency')), 'Lower = less delay. Raise it if you hear crackles, especially on Wi-Fi.'));
    const about = h('div', { class: 'card' }, h('h3', null, ic('info'), 'About'),
      h('p', null, 'PhoneDeck ' + U.state.version + ' · server on port ' + U.state.port + '. Free and open source: github.com/vinitdeep/Own-Controller-Deck · Weather data by Open-Meteo.com'),
      h('div', { class: 'help' }, 'Your settings are saved automatically. Uploaded images and app icons live in:'), h('div', { class: 'urlbox', style: { marginTop: '6px' } }, U.state.mediaDir || ''));
    const backup = h('div', { class: 'card' }, h('h3', null, ic('archive'), 'Backup and restore'),
      h('p', null, 'Save your pages, buttons, scenes and every picture and sound they use into one file. Restore it after reinstalling Windows or on another PC.'),
      h('div', { class: 'btns' },
        h('button', { class: 'btn primary', onclick: async () => { try { const r = await pd.exportSetup(); if (r) toast('Saved with ' + r.files + ' picture/sound file' + (r.files === 1 ? '' : 's') + (r.skipped ? ' (' + r.skipped + ' big video left out)' : '')); } catch (e) { toast(e.message, true); } } }, ic('download'), 'Save a backup…'),
        h('button', { class: 'btn', onclick: async () => { try { const r = await pd.importSetup(); if (r) toast('Restored ' + r.pages + ' page' + (r.pages === 1 ? '' : 's') + ' and ' + r.scenes + ' scene' + (r.scenes === 1 ? '' : 's')); } catch (e) { toast(String(e.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''), true); } } }, ic('archive-restore'), 'Restore from a file…')),
      h('div', { class: 'help', style: { marginTop: '8px' } }, 'Your Wi-Fi access key and OBS password are not saved in the file.'));
    return h('div', { class: 'cards' }, general, backup, spk, about);
  }

  // ===========================================================================
  //  SCENES (Stream Deck "Multi Action" + window layouts)
  // ===========================================================================
  const STEP_TYPES = ['app', 'terminal', 'website', 'obs', 'hotkey', 'text', 'command', 'wait', 'window', 'media', 'volume', 'sound', 'audiodev', 'scene', 'system', 'file'];
  const typeInfo = (t) => (t === 'wait' ? { type: 'wait', name: 'Wait', icon: 'hourglass' } : ACTIONS.find((a) => a.type === t) || { type: t, name: t, icon: 'circle' });

  function stepOf(type, o = {}) {
    const st = { id: uid(), label: o.label || '', icon: o.icon || null, action: { ...defaultAction(type), ...(o.action || {}) }, place: o.place || (LAUNCHES.includes(type) ? { screen: -1, area: 'none' } : null), wait: o.wait || 0 };
    if (o.reuse === false) st.reuse = false;
    const au = autoFor(st.action) || {};
    if (!st.label) st.label = au.label || typeInfo(type).name;
    if (!st.icon && au.icon) st.icon = { kind: 'lucide', value: au.icon };
    return st;
  }
  function newScene(tpl) {
    const sc = { id: uid(), name: 'New scene', icon: 'layers', color: '#4f8cff', closeOnSecondPress: true, steps: [], ...(tpl || {}) };
    commit((c) => { c.scenes = c.scenes || []; c.scenes.push(sc); });
    U.sceneId = sc.id;
    return sc.id;
  }
  const editScene = (id, fn, key) => commit((c) => { const x = (c.scenes || []).find((y) => y.id === id); if (x) fn(x); }, key ? id + key : null);

  function placeText(pl) {
    if (!pl || !pl.area || pl.area === 'none') return '';
    const a = AREA_OPTS.find((x) => x[0] === pl.area);
    const scr = pl.screen == null || pl.screen < 0 ? 'main screen' : 'screen ' + (Number(pl.screen) + 1);
    return (a ? a[1] : pl.area) + ' on ' + scr;
  }

  // ---------- ready-made scenes, laid out for the screens this PC has ----------
  async function loadSceneHelpers() {
    if (!U.monitors) U.monitors = await pd.monitors().catch(() => []);
    if (!U.apps) U.apps = await pd.listApps().catch(() => []);
  }
  function screensPlan() {
    const mons = U.monitors || [];
    const prim = Math.max(0, mons.findIndex((m) => m.primary));
    const others = mons.map((m, i) => i).filter((i) => i !== prim);
    return { n: Math.max(1, mons.length), A: others.length ? others[0] : -1, B: others.length > 1 ? others[1] : others.length ? others[0] : -1 };
  }
  async function appStep(re, o = {}) {
    const a = (U.apps || []).find((x) => re.test(x.name));
    if (!a) return null;
    let icon = null;
    try { icon = { kind: 'image', value: await pd.appIcon(a.id) }; } catch {}
    return stepOf('app', { ...o, action: { appId: a.id, name: a.name }, label: o.label || a.name, icon });
  }
  const scr = (i) => (i < 0 ? -1 : i);
  const TEMPLATES = [
    { name: 'Coding', icon: 'code', desc: '3 terminals in your projects folder, Chrome, OBS (and VS Code if installed), each on its own spot', make: async () => {
      await loadSceneHelpers();
      const { n, A, B } = screensPlan();
      const dir = U.state.projectsDir || U.state.home || '';
      const term = (k, place) => stepOf('terminal', { action: { dir, title: 'Terminal ' + k }, label: 'Terminal ' + k, place });
      const steps = [];
      const code = await appStep(/^visual studio code$/i, { place: { screen: -1, area: n >= 3 ? 'max' : n === 2 ? 'left' : 'max' } });
      if (code) steps.push(code);
      if (n >= 2) {
        steps.push(term(1, { screen: scr(A), area: 'left' }), term(2, { screen: scr(A), area: 'top-right' }), term(3, { screen: scr(A), area: 'bottom-right' }));
      } else {
        steps.push(term(1, { screen: -1, area: 'top-left' }), term(2, { screen: -1, area: 'bottom-left' }), term(3, { screen: -1, area: 'bottom-right' }));
      }
      steps.push(stepOf('website', { action: { url: 'https://github.com', browser: (U.browsers || []).some((x) => x.id === 'chrome') || !U.browsers ? 'chrome' : 'default', newWindow: true }, label: 'Chrome', icon: { kind: 'emoji', value: '🌐' },
        place: n >= 3 ? { screen: scr(B), area: 'left' } : n === 2 ? { screen: -1, area: 'right' } : { screen: -1, area: 'top-right' } }));
      const obs = await appStep(/^obs studio/i, { place: n >= 3 ? { screen: scr(B), area: 'right' } : { screen: -1, area: 'min' }, wait: 0 });
      if (obs) steps.push(obs);
      return { name: 'Coding', icon: 'code', color: '#22c55e', closeOnSecondPress: true, steps };
    } },
    { name: 'Streaming', icon: 'radio', desc: 'OBS full screen, YouTube Studio next to it, volume set', make: async () => {
      await loadSceneHelpers();
      const { A } = screensPlan();
      const steps = [];
      const obs = await appStep(/^obs studio/i, { place: { screen: -1, area: 'max' }, wait: 3 });
      if (obs) steps.push(obs);
      steps.push(stepOf('website', { action: { url: 'https://studio.youtube.com', browser: 'chrome', newWindow: true }, label: 'YouTube Studio', icon: { kind: 'emoji', value: '▶️' }, place: { screen: scr(A), area: A < 0 ? 'right' : 'max' } }));
      steps.push(stepOf('volume', { action: { value: 60 } }));
      return { name: 'Streaming', icon: 'radio', color: '#ef4444', closeOnSecondPress: true, steps };
    } },
    { name: 'Meeting', icon: 'video', desc: 'Google Meet in a big window, sound up, notes on the side', make: async () => {
      await loadSceneHelpers();
      const { A } = screensPlan();
      return { name: 'Meeting', icon: 'video', color: '#0ea5e9', closeOnSecondPress: true, steps: [
        stepOf('website', { action: { url: 'https://meet.google.com', browser: 'chrome', newWindow: true }, label: 'Google Meet', icon: { kind: 'emoji', value: '📹' }, place: { screen: -1, area: A < 0 ? 'left-two-thirds' : 'max' } }),
        stepOf('website', { action: { url: 'https://docs.google.com/document/create', browser: 'chrome', newWindow: true }, label: 'Notes', icon: { kind: 'emoji', value: '📝' }, place: { screen: scr(A), area: A < 0 ? 'right-third' : 'right' } }),
        stepOf('volume', { action: { value: 70 } }),
      ] };
    } },
  ];

  function scenesPanel() {
    const scs = U.cfg.scenes || [];
    if (!scs.find((x) => x.id === U.sceneId)) U.sceneId = scs[0] ? scs[0].id : null;
    const sc = findScene(U.sceneId);
    if (!U.monitors) pd.monitors().then((m) => { U.monitors = m; if (U.view === 'scenes') renderPanel(); }).catch(() => { U.monitors = []; });
    if (!U.browsers) pd.browsers().then((l) => { U.browsers = l; }).catch(() => { U.browsers = []; });
    const side = h('div', { class: 'scene-side' },
      ...scs.map((x) => {
        const st = U.sceneState[x.id] || {};
        return h('button', { class: 'scene-item' + (x.id === U.sceneId ? ' on' : ''), onclick: () => { U.sceneId = x.id; renderPanel(); } },
          h('span', { class: 'mini-tile', style: { background: x.color || '#4f8cff' } }, ic(x.icon || 'layers')),
          h('div', { class: 't' }, h('b', null, x.name || 'Scene'), h('small', null, (x.steps || []).length + ' step' + ((x.steps || []).length === 1 ? '' : 's'))),
          st.running ? h('span', { class: 'chip warn' }, st.step + '/' + st.total) : st.active ? h('span', { class: 'chip ok' }, 'open') : null);
      }),
      h('button', { class: 'btn block', onclick: () => { newScene(); renderPanel(); } }, ic('plus'), 'New empty scene'),
      h('div', { class: 'lab', style: { margin: '18px 0 8px' } }, 'Or start from a ready-made one'),
      ...TEMPLATES.map((t) => h('button', { class: 'tpl', onclick: async (e) => {
        const btn = e.currentTarget; btn.disabled = true;
        try { const tpl = await t.make(); newScene(tpl); U.stepOpen = new Set(); renderPanel(); toast(t.name + ' scene added. Check the steps, then press Run.'); }
        finally { btn.disabled = false; }
      } }, ic(t.icon), h('div', { class: 't' }, h('b', null, t.name), h('small', null, t.desc)))));
    const main = sc ? sceneEditor(sc) : h('div', { class: 'card scene-intro' },
      h('h3', null, ic('layers'), 'What is a scene?'),
      h('p', null, 'One button on your phone that gets your whole PC ready. For example “Coding”: three terminals in your project folder, VS Code, Chrome and OBS, each window snapped to its own screen and side.'),
      h('p', null, 'Make one on the left, or start from a ready-made scene and change it.'));
    return h('div', { class: 'scenes' }, side, main);
  }

  function sceneEditor(sc) {
    const edit = (fn, key) => editScene(sc.id, fn, key);
    const rr = () => renderPanel();
    const st = U.sceneState[sc.id] || {};
    const steps = sc.steps || [];
    const head = h('div', { class: 'card' },
      h('div', { class: 'scene-head' },
        h('span', { class: 'mini-tile big', style: { background: sc.color || '#4f8cff' } }, ic(sc.icon || 'layers')),
        (() => { const t = text(sc.name, (v) => { edit((x) => { x.name = v; }, 'name'); const it = document.querySelector('.scene-item.on b'); if (it) it.textContent = v || 'Scene'; }, { placeholder: 'Scene name' }); t.classList.add('title'); return t; })(),
        h('button', { class: 'btn primary', disabled: !!st.running || !steps.length, onclick: async (e) => {
          const btn = e.currentTarget; btn.disabled = true;
          const r = await pd.runScene(sc.id);
          if (r.ok) toast(r.closed ? 'Closed ' + r.closed + ' window' + (r.closed > 1 ? 's' : '') : 'Done' + (r.windows ? ': ' + r.windows + ' window' + (r.windows > 1 ? 's' : '') + ' placed' : ''));
          else toast(r.error, true);
          btn.disabled = false;
        } }, ic(st.running ? 'loader' : st.active && sc.closeOnSecondPress ? 'square' : 'play'), st.running ? 'Running ' + st.step + '/' + st.total : st.active && sc.closeOnSecondPress ? 'Close its windows' : 'Run now'),
        h('button', { class: 'btn', title: 'Put a button for this scene on your phone', onclick: () => addSceneButton(sc) }, ic('smartphone'), 'Add to phone'),
        h('button', { class: 'iconbtn', title: 'Duplicate scene', onclick: () => {
          const copy = clone(sc); copy.id = uid(); copy.name = (sc.name || 'Scene') + ' copy'; copy.steps = (copy.steps || []).map((x) => ({ ...x, id: uid() }));
          commit((c) => { c.scenes.push(copy); }); U.sceneId = copy.id; rr();
        } }, ic('copy')),
        h('button', { class: 'iconbtn', title: 'Delete scene', onclick: () => {
          commit((c) => { c.scenes = c.scenes.filter((x) => x.id !== sc.id); }); U.sceneId = null; rr(); toast('Scene deleted. Ctrl+Z to undo');
        } }, ic('trash-2'))),
      h('div', { class: 'scene-look' },
        h('div', { class: 'icongrid small' }, ...SCENE_ICONS.map((n) => h('button', { class: sc.icon === n ? 'on' : '', title: n, onclick: () => { edit((x) => { x.icon = n; }); rr(); } }, ic(n)))),
        h('div', { class: 'swatches' }, ...COLORS.map((c) => h('button', { class: 'swatch' + (sc.color === c ? ' on' : ''), style: { background: c }, title: c, onclick: () => { edit((x) => { x.color = c; }); rr(); } })))),
      toggle(!!sc.closeOnSecondPress, 'Press again to close what it opened', 'Windows this scene opened close on the second press. Apps that were already open stay.', (v) => { edit((x) => { x.closeOnSecondPress = v; }); rr(); }));

    const list = h('div', { class: 'card' }, h('h3', null, ic('list-ordered'), 'Steps', h('small', { class: 'muted' }, 'run from top to bottom')));
    if (!steps.length) list.append(h('div', { class: 'help', style: { margin: '6px 0 12px' } }, 'No steps yet. Add the first one below: an app, a terminal, a website…'));
    steps.forEach((step, i) => list.append(stepCard(sc, step, i, steps.length)));
    list.append(h('div', { class: 'addsteps' }, h('div', { class: 'lab' }, 'Add a step'),
      h('div', { class: 'atypes four' }, ...STEP_TYPES.map((t) => { const A = typeInfo(t); return h('button', { class: 'atype', onclick: () => {
        const ns = stepOf(t);
        edit((x) => { x.steps = x.steps || []; x.steps.push(ns); });
        U.stepOpen.add(ns.id); rr();
        if (t === 'app') openAppPicker(ns.id);
        setTimeout(() => { const el = document.querySelector('[data-step="' + ns.id + '"]'); if (el) el.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 60);
      } }, ic(A.icon), A.name); }))));
    return h('div', { class: 'scene-main' }, head, list);
  }

  function stepCard(sc, step, i, total) {
    const open = U.stepOpen.has(step.id);
    const rr = () => renderPanel();
    const editStep = (fn, key) => commit(() => { const f = findBtn(step.id); if (f) fn(f.b); }, key ? step.id + key : null);
    const move = (d) => editScene(sc.id, (x) => { const a = x.steps; const j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; });
    const T = typeInfo(step.action && step.action.type);
    const off = step.enabled === false;
    const sum = [T.name, placeText(step.place), step.wait ? 'then wait ' + step.wait + ' s' : ''].filter(Boolean).join(' · ');
    const card = h('div', { class: 'step' + (open ? ' open' : '') + (off ? ' off' : ''), 'data-step': step.id });
    card.append(h('div', { class: 'step-head', onclick: (e) => { if (e.target.closest('button')) return; open ? U.stepOpen.delete(step.id) : U.stepOpen.add(step.id); rr(); } },
      h('span', { class: 'num' }, i + 1), miniTile(step),
      h('div', { class: 't' }, h('b', null, step.label || T.name), h('small', null, off ? 'Skipped' : sum)),
      h('button', { class: 'iconbtn', title: 'Move up', disabled: i === 0, onclick: () => { move(-1); rr(); } }, ic('chevron-up')),
      h('button', { class: 'iconbtn', title: 'Move down', disabled: i === total - 1, onclick: () => { move(1); rr(); } }, ic('chevron-down')),
      h('button', { class: 'iconbtn', title: off ? 'Turn this step back on' : 'Skip this step', onclick: () => { editStep((x) => { if (off) delete x.enabled; else x.enabled = false; }); rr(); } }, ic(off ? 'eye-off' : 'eye')),
      h('button', { class: 'iconbtn', title: 'Delete step', onclick: () => { editScene(sc.id, (x) => { x.steps.splice(i, 1); }); rr(); } }, ic('trash-2')),
      h('span', { class: 'chev' }, ic(open ? 'chevron-up' : 'chevron-down'))));
    if (!open) return card;
    const body = h('div', { class: 'step-body' });
    body.append(field('Step name', text(step.label, (v) => { editStep((x) => { x.label = v; }, 'label'); const b = card.querySelector('.step-head b'); if (b) b.textContent = v || T.name; }, { placeholder: T.name })));
    body.append(actionFields(step, editStep, rr));
    if (LAUNCHES.includes(step.action.type)) body.append(placementEditor(step, editStep, rr));
    if (step.action.type === 'app') body.append(toggle(step.reuse !== false, 'If it is already open, use that window', 'Stops a second OBS or Spotify from starting', (v) => { editStep((x) => { if (v) delete x.reuse; else x.reuse = false; }); rr(); }));
    body.append(h('div', { class: 'row2', style: { alignItems: 'end' } },
      field('Then wait', stepper(Number(step.wait) || 0, 0, 120, (v) => { editStep((x) => { x.wait = v; }); rr(); }), 'Seconds before the next step. Slow apps like OBS like 2–3 s.'),
      step.action.type !== 'wait' && !PHONE_ONLY.includes(step.action.type) ? h('button', { class: 'btn sm', onclick: async () => { const r = await pd.testAction(findBtn(step.id).b.action); r.ok ? toast('Ran this step (without placing the window)') : toast(r.error, true); } }, ic('play'), 'Test this step') : h('span')));
    card.append(body);
    return card;
  }

  // Which screen and which part of it the window goes to.
  function placementEditor(step, editStep, rr) {
    const pl = step.place || { screen: -1, area: 'none' };
    const mons = U.monitors || [];
    const setPl = (patch) => { editStep((x) => { x.place = { ...(x.place || { screen: -1, area: 'none' }), ...patch }; }); rr(); };
    const box = h('div', { class: 'place' }, h('div', { class: 'lab' }, 'Put its window'));
    const area = AREA_OPTS.find((a) => a[0] === (pl.area || 'none'));
    if (mons.length > 1) {
      const xs = mons.flatMap((m) => [m.bounds[0], m.bounds[2]]), ys = mons.flatMap((m) => [m.bounds[1], m.bounds[3]]);
      const minX = Math.min(...xs), minY = Math.min(...ys), W = Math.max(...xs) - minX, H = Math.max(...ys) - minY;
      const k = Math.min(340 / W, 130 / H);
      const prim = mons.findIndex((m) => m.primary);
      const sel = pl.screen == null || pl.screen < 0 ? prim : Number(pl.screen);
      const map = h('div', { class: 'monmap', style: { width: Math.round(W * k) + 'px', height: Math.round(H * k) + 'px' } });
      mons.forEach((m, i) => {
        const r = area && area[2];
        map.append(h('button', {
          class: 'mon' + (i === sel ? ' on' : ''), title: 'Screen ' + (i + 1) + (m.primary ? ' (main)' : ''),
          style: { left: Math.round((m.bounds[0] - minX) * k) + 'px', top: Math.round((m.bounds[1] - minY) * k) + 'px', width: Math.round((m.bounds[2] - m.bounds[0]) * k - 3) + 'px', height: Math.round((m.bounds[3] - m.bounds[1]) * k - 3) + 'px' },
          onclick: () => setPl({ screen: m.primary ? -1 : i }),
        }, i === sel && r ? h('i', { class: 'win', style: { left: r[0] * 100 + '%', top: r[1] * 100 + '%', width: r[2] * 100 + '%', height: r[3] * 100 + '%' } }) : null,
        h('span', null, (i + 1) + (m.primary ? ' · main' : ''))));
      });
      box.append(map, h('div', { class: 'help', style: { margin: '6px 0 10px' } }, 'Click a screen. They are drawn the way Windows arranges them.'));
    }
    box.append(h('div', { class: 'areas' }, ...AREA_OPTS.map(([key, name, r]) => h('button', { class: 'area' + ((pl.area || 'none') === key ? ' on' : ''), title: name, onclick: () => setPl({ area: key }) },
      h('span', { class: 'pic' }, r && key !== 'max' ? h('i', { style: { left: r[0] * 100 + '%', top: r[1] * 100 + '%', width: r[2] * 100 + '%', height: r[3] * 100 + '%' } }) : ic(key === 'min' ? 'minimize-2' : key === 'max' ? 'maximize-2' : 'ban')),
      h('small', null, name)))));
    if (step.action.type === 'website' && (!step.action.browser || step.action.browser === 'default' || !step.action.newWindow) && pl.area && pl.area !== 'none') {
      box.append(h('div', { class: 'note info', style: { marginTop: '10px' } }, ic('info'), h('div', null, 'To place a browser window, choose a browser above and turn on “Open in a new window”.')));
    }
    return box;
  }

  function addSceneButton(sc) {
    const deck = page(U.pageId) && page(U.pageId).type === 'deck' ? page(U.pageId) : U.cfg.pages.find((p) => p.type === 'deck');
    if (!deck) { toast('Add a Buttons page first', true); return; }
    const b = { id: uid(), label: sc.name || 'Scene', icon: { kind: 'lucide', value: sc.icon || 'layers' }, color: sc.color || '', action: { type: 'scene', sceneId: sc.id } };
    commit((c) => { const p = c.pages.find((x) => x.id === deck.id); p.buttons = p.buttons || []; let i = p.buttons.findIndex((x) => !x); if (i < 0) i = p.buttons.length; p.buttons[i] = b; });
    toast('Added a “' + b.label + '” button to ' + (deck.name || 'your deck'));
  }

  // ===========================================================================
  //  MODALS
  // ===========================================================================
  function modal(title, body, wide) {
    const m = $('#modal');
    const close = () => { m.hidden = true; m.replaceChildren(); document.removeEventListener('keydown', esc); };
    const esc = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', esc);
    m.replaceChildren(h('div', { class: 'dialog', style: wide ? { width: 'min(980px,94vw)' } : null, role: 'dialog', 'aria-label': title },
      h('header', null, h('h2', null, title), h('button', { class: 'iconbtn', 'aria-label': 'Close', onclick: close }, ic('x'))), h('div', { class: 'body' }, body)));
    m.hidden = false;
    m.onclick = (e) => { if (e.target === m) close(); };
    return close;
  }

  function openPageGallery() {
    let close;
    const make = (type, extra = {}) => {
      const T = PAGE_TYPES[type];
      const p = { id: uid(), type, name: extra.name || T.name, ...extra };
      if (type === 'deck') p.buttons = [];
      if (type === 'clock') { p.style = 'digital'; p.seconds = true; p.zones = []; }
      if (type === 'dashboard') { p.zones = [{ label: 'New York', tz: 'America/New_York' }]; p.clockWeather = (extra.preset || 'gamer') === 'gamer'; }
      commit((c) => { c.pages.push(p); });
      close();
      U.pageId = p.id; U.selId = null; U.folderId = null;
      if (U.view !== 'deck') setView('deck'); else renderAll();
      setTimeout(() => postPreview({ type: 'goto', pageId: p.id }), 120);
      if ((type === 'weather' || type === 'forecast' || type === 'dashboard') && !U.cfg.weather.city) toast('Tip: set your city in Integrations for weather');
    };
    const cards = Object.entries(PAGE_TYPES).flatMap(([type, T]) => type === 'dashboard'
      ? [['dashboard', { ...T, name: 'Gamer widgets', desc: 'Clock, CPU, GPU, temps, RAM, network, now playing.' }, { preset: 'gamer', name: 'Gamer' }],
         ['dashboard', { ...T, name: 'Productivity widgets', icon: 'briefcase', desc: 'Clock, weather, next days, now playing, CPU.' }, { preset: 'productivity', name: 'Today' }]]
      : [[type, T, {}]]);
    close = modal('Add a page', h('div', { class: 'gallery' }, ...cards.map(([type, T, extra]) => h('button', { class: 'gcard', onclick: () => make(type, extra) },
      h('div', { class: 'gi', style: { background: T.color } }, ic(T.icon)), h('div', null, h('b', null, T.name), h('small', null, T.desc))))));
  }

  function rerenderEditor() { if (U.view === 'scenes') renderPanel(); else renderInspector(); }
  async function openAppPicker(btnId, slot) {
    let close;
    const grid = h('div', { class: 'appgrid' }, h('div', { class: 'help' }, 'Loading your apps…'));
    const q = h('input', { class: 'input', placeholder: 'Search apps: Chrome, OBS, Spotify, Steam…', autofocus: true });
    const browse = h('button', { class: 'btn', onclick: async () => {
      const p = await pd.pickFile({ title: 'Choose a program', filters: [{ name: 'Programs & shortcuts', extensions: ['exe', 'lnk', 'bat', 'cmd', 'url'] }, { name: 'All files', extensions: ['*'] }] });
      if (!p) return;
      const icon = await pd.fileIcon(p).catch(() => null);
      const name = p.split(/[\\/]/).pop().replace(/\.(exe|lnk|bat|cmd|url)$/i, '');
      choose({ type: 'app', path: p, name }, name, icon);
    } }, ic('folder-search'), 'Browse for a program (.exe)…');
    const choose = (action, name, iconUrl) => {
      commit(() => {
        const f = findBtn(btnId); if (!f) return;
        if (slot && slot !== 'action') { slotSet(f.b, slot, action); return; }
        const prev = f.b.action; f.b.action = action;
        applyAuto(f.b, prev, { label: name, forceLabel: true, icon: iconUrl ? { kind: 'image', value: iconUrl } : null, forceIcon: !!iconUrl });
      });
      close(); rerenderEditor();
      toast(name + ' added');
    };
    close = modal('Choose an app', h('div', null, h('div', { style: { display: 'flex', gap: '10px' } }, q, browse), grid), true);
    setTimeout(() => q.focus(), 50);
    if (!U.apps) { try { U.apps = await pd.listApps(); } catch { U.apps = []; } }
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const el = en.target; io.unobserve(el);
        pd.appIcon(el.dataset.id).then((url) => { el.replaceChildren(h('img', { src: url, alt: '' })); el.dataset.url = url; }).catch(() => {});
      }
    }, { root: $('#modal .body') });
    const fill = () => {
      const s = q.value.trim().toLowerCase();
      const list = U.apps.filter((a) => !s || a.name.toLowerCase().includes(s)).slice(0, 300);
      grid.replaceChildren(...list.map((a) => {
        const ai = h('div', { class: 'ai', 'data-id': a.id }, h('div', { class: 'ph' }));
        io.observe(ai);
        return h('button', { class: 'appbtn', title: a.name, onclick: async () => { const url = ai.dataset.url || await pd.appIcon(a.id).catch(() => null); choose({ type: 'app', appId: a.id, name: a.name }, a.name, url); } }, ai, h('span', null, a.name));
      }));
      if (!list.length) grid.replaceChildren(h('div', { class: 'help' }, 'No app called “' + q.value + '”. Use “Browse for a program”.'));
    };
    q.addEventListener('input', fill);
    fill();
  }

  // ===========================================================================
  //  KEYBOARD + BOOT
  // ===========================================================================
  function onEditKey(key, ctrl, shift, prevent) {
    if (!$('#modal').hidden) return;
    if (ctrl && /^z$/i.test(key) && !shift) { prevent(); undo(); }
    else if (ctrl && (/^y$/i.test(key) || (shift && /^z$/i.test(key)))) { prevent(); redo(); }
    else if ((key === 'Delete' || key === 'Backspace') && U.selId) { prevent(); removeBtn(U.selId); }
    else if (key === 'Escape' && U.selId) { U.selId = null; postPreview({ type: 'select', id: null }); renderInspector(); }
  }
  document.addEventListener('keydown', (e) => {
    if (/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName) || document.activeElement.tagName === 'IFRAME') return;
    onEditKey(e.key, e.ctrlKey, e.shiftKey, () => e.preventDefault());
  });

  async function boot() {
    U.state = await pd.getState();
    U.cfg = clone(U.state.config);
    U.pageId = U.cfg.pages[0] && U.cfg.pages[0].id;
    renderAll();
    setTimeout(fitDevice, 50);
    pd.on('state', (s) => {
      const external = pending === 0 && JSON.stringify(s.config) !== JSON.stringify(U.cfg);
      U.state = s;
      if (external) { U.cfg = clone(s.config); afterExternal(); return; }
      renderNav();
      camRefresh(); micRefresh();
      const typing = document.activeElement && document.activeElement.type === 'password' && $('#panel').contains(document.activeElement);
      if (U.view === 'connect' && !typing) { if (!qrCache.url || !qrCache.url.includes(encodeURIComponent(U.cfg.token))) loadQr(); else renderPanel(); }
    });
    try { U.sceneState = await pd.scenesState() || {}; } catch {}
    pd.on('scenes', (st) => {
      U.sceneState = st || {};
      if (U.view === 'scenes' && !(document.activeElement && document.activeElement.closest('#panel input, #panel textarea'))) renderPanel();
    });
    pd.on('cam:frame', (url) => { camImg.src = url; });
    // No preview frames while the window is hidden in the tray.
    document.addEventListener('visibilitychange', () => { if (U.view === 'camera') pd.camPreview(document.visibilityState === 'visible'); });
    pd.on('mic', (m) => { U.state.mic = m; micRefresh(); });
    pd.on('mic:level', micLevel);
    pd.on('camera', (c) => { U.state.camera = c; camRefresh(); });
    pd.on('obs', (o) => {
      U.state.obs = o;
      renderNav();
      if (U.view === 'integrations' && !document.activeElement.closest('#panel input')) renderPanel();
    });
    new ResizeObserver(fitDevice).observe($('#frameWrap'));
  }
  boot();
})();
