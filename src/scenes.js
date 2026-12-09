// Scenes (Stream Deck "Multi Action", plus window layouts): one press runs a list of
// steps in order. Steps that open a window can place it on a screen (left half,
// right third, maximized…). The scene remembers the windows it opened so a second
// press can close them again.
const path = require('path');
const helper = require('./winhelper');
const actions = require('./actions');

let getScenes = () => [];
let onState = () => {};
const state = {}; // sceneId -> { running, active, hwnds: [], step, total, error }

function init(o) { getScenes = o.getScenes; onState = o.onState; }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const base = (p) => path.basename(String(p || '')).toLowerCase();

function publicState() {
  const out = {};
  for (const [id, s] of Object.entries(state)) out[id] = { running: s.running, active: s.active, step: s.step, total: s.total };
  return out;
}
function emit() { onState(publicState()); }

function areaOf(place) {
  if (place.area === 'max') return { mode: 'max', r: [0, 0, 1, 1] };
  if (place.area === 'min') return { mode: 'min', r: [0, 0, 1, 1] };
  if (place.area === 'custom' && Array.isArray(place.rect)) return { mode: 'rect', r: place.rect };
  return { mode: 'rect', r: actions.AREAS[place.area] || actions.AREAS.full };
}

// Waits for a window that was not there before the step ran. Prefers one from the
// expected program; falls back to any new window, then to the program's window in front.
// `grabFront`: a browser tab or a single-instance app may show up in a window that was
// already open; then take that program's window in front. Never used for terminals,
// where the window in front could be the user's own terminal.
async function waitForWindow(before, hint, timeoutMs, grabFront) {
  const end = Date.now() + timeoutMs;
  let anyNew = null;
  while (Date.now() < end) {
    await sleep(250);
    let list;
    try { list = await helper.windows(); } catch { continue; }
    const fresh = list.filter((w) => !before.has(w.hwnd) && !/phonedeck/i.test(base(w.exe)));
    const match = hint ? fresh.find((w) => base(w.exe) === hint) : fresh[0];
    if (match) return match;
    if (fresh.length && !anyNew) anyNew = { w: fresh[0], at: Date.now() };
    // Something new appeared but not from the expected program: wait a little, then take it
    // (e.g. a Start-menu app whose program name we don't know, or a console inside Terminal).
    if (anyNew && Date.now() - anyNew.at > (hint ? 4000 : 1500)) return anyNew.w;
  }
  if (anyNew) return anyNew.w;
  if (!grabFront) return null;
  try {
    const fg = await helper.foreground();
    if (fg && hint && base(fg.exe) === hint) return fg; // e.g. a tab opened in a browser window that was already open
  } catch {}
  return null;
}

async function place(w, step) {
  const { mode, r } = areaOf(step.place);
  const screen = step.place.screen == null ? -1 : Number(step.place.screen);
  await helper.place(w.hwnd, screen, r, mode);
  // Many apps (Chrome, Terminal, OBS) restore their saved size just after they show: place again.
  setTimeout(() => { helper.place(w.hwnd, screen, r, mode).catch(() => {}); }, 900);
  setTimeout(() => { helper.place(w.hwnd, screen, r, mode).catch(() => {}); }, 2500);
}

async function runStep(step, ctx, s) {
  const a = step.action;
  if (!a || !a.type) return;
  const launches = ['app', 'terminal', 'website', 'file', 'command'].includes(a.type);
  const wantsPlace = launches && step.place && step.place.area && step.place.area !== 'none';
  let before = null;
  let hint = '';
  if (a.type === 'app' && a.path) hint = base(a.path);
  // Start-menu desktop apps have ids like "{6D80…}\obs-studio\bin\64bit\obs64.exe".
  if (a.type === 'app' && !a.path && /\.exe$/i.test(a.appId || '')) hint = base(a.appId);
  if (a.type === 'website' && a.browser && actions.BROWSERS[a.browser]) hint = actions.BROWSERS[a.browser].exe;
  if (a.type === 'terminal') hint = 'windowsterminal.exe';

  if (wantsPlace || (a.type === 'app' && step.reuse !== false)) {
    const list = await helper.windows().catch(() => []);
    before = new Set(list.map((w) => w.hwnd));
    // "Use it if it's already open": don't start a second OBS / Spotify, just place it.
    if (a.type === 'app' && step.reuse !== false && hint) {
      const open = list.find((w) => base(w.exe) === hint);
      if (open) {
        if (wantsPlace) await place(open, step);
        else await helper.focusWindow(open.hwnd).catch(() => {});
        return;
      }
    }
  }
  const res = await actions.run(a, { depth: (ctx.depth || 0) + 1 });
  if (wantsPlace) {
    const timeout = (Number(step.timeout) || (a.type === 'app' ? 20 : 10)) * 1000;
    const w = await waitForWindow(before, (res && res.exe ? res.exe.toLowerCase() : hint), timeout, a.type === 'website' || a.type === 'app');
    if (!w) throw new Error('its window did not appear');
    s.hwnds.push(w.hwnd);
    await place(w, step);
  }
}

function stepName(step, i) {
  return step.label || (step.action && step.action.type) || 'Step ' + (i + 1);
}

async function run(id, ctx = {}) {
  if ((ctx.depth || 0) > 3) throw new Error('Scenes inside scenes go too deep');
  const scene = getScenes().find((x) => x.id === id);
  if (!scene) throw new Error('That scene no longer exists');
  const s = state[id] || (state[id] = { running: false, active: false, hwnds: [] });
  if (s.running) throw new Error(scene.name + ' is already starting');

  // Second press closes what the scene opened (if the scene is set up that way).
  if (scene.closeOnSecondPress && s.active) {
    const alive = new Set((await helper.windows().catch(() => [])).map((w) => w.hwnd));
    const mine = s.hwnds.filter((h) => alive.has(h));
    if (mine.length) {
      for (const h of mine) await helper.closeWindow(h).catch(() => {});
      s.active = false; s.hwnds = [];
      emit();
      return { closed: mine.length };
    }
  }

  const steps = (scene.steps || []).filter((st) => st && st.action && st.enabled !== false);
  s.running = true; s.active = false; s.hwnds = []; s.step = 0; s.total = steps.length;
  emit();
  const errors = [];
  try {
    for (let i = 0; i < steps.length; i++) {
      s.step = i + 1; emit();
      try { await runStep(steps[i], ctx, s); }
      catch (e) { errors.push(stepName(steps[i], i) + ': ' + e.message); }
      const wait = Number(steps[i].wait) || 0;
      await sleep(wait > 0 ? Math.min(wait, 120) * 1000 : 350);
    }
  } finally {
    s.running = false; s.active = s.hwnds.length > 0; s.step = 0;
    emit();
  }
  if (errors.length) throw new Error(errors.length + ' of ' + steps.length + ' steps failed. ' + errors.join(' · '));
  return { ok: true, windows: s.hwnds.length };
}

// Forget scenes whose windows were all closed by hand (keeps the "active" light honest).
async function refresh() {
  const act = Object.values(state).filter((s) => s.active && s.hwnds.length);
  if (!act.length) return;
  const alive = new Set((await helper.windows().catch(() => null) || []).map((w) => w.hwnd));
  if (!alive.size) return;
  let changed = false;
  for (const s of act) {
    s.hwnds = s.hwnds.filter((h) => alive.has(h));
    if (!s.hwnds.length) { s.active = false; changed = true; }
  }
  if (changed) emit();
}

module.exports = { init, run, refresh, publicState };
