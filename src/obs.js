// OBS Studio control through obs-websocket v5 (built into OBS 28+).
const { OBSWebSocket } = require('obs-websocket-js');

const obs = new OBSWebSocket();
let settings = null;
let connected = false;
let connecting = false;
let retryTimer = null;
let onState = () => {};
let lastError = '';

const state = {
  connected: false, scene: '', scenes: [], inputs: [],
  streaming: false, recording: false, recordPaused: false, virtualcam: false, replay: false,
  mutes: {},
};

function push() { state.connected = connected; state.error = lastError; onState({ ...state }); }

async function refresh() {
  const [scenes, cur, stream, rec, inputs] = await Promise.all([
    obs.call('GetSceneList'), obs.call('GetCurrentProgramScene'), obs.call('GetStreamStatus'),
    obs.call('GetRecordStatus'), obs.call('GetInputList'),
  ]);
  state.scenes = scenes.scenes.map((s) => s.sceneName).reverse();
  state.scene = cur.currentProgramSceneName || cur.sceneName;
  state.streaming = stream.outputActive;
  state.recording = rec.outputActive;
  state.recordPaused = rec.outputPaused;
  state.inputs = inputs.inputs.map((i) => i.inputName);
  state.mutes = {};
  await Promise.all(state.inputs.map(async (name) => {
    try { state.mutes[name] = (await obs.call('GetInputMute', { inputName: name })).inputMuted; } catch {}
  }));
  try { state.virtualcam = (await obs.call('GetVirtualCamStatus')).outputActive; } catch {}
  try { state.replay = (await obs.call('GetReplayBufferStatus')).outputActive; } catch {}
  push();
}

obs.on('CurrentProgramSceneChanged', (e) => { state.scene = e.sceneName; push(); });
obs.on('SceneListChanged', (e) => { state.scenes = e.scenes.map((s) => s.sceneName).reverse(); push(); });
obs.on('StreamStateChanged', (e) => { state.streaming = e.outputActive; push(); });
obs.on('RecordStateChanged', (e) => { state.recording = e.outputActive; state.recordPaused = e.outputState === 'OBS_WEBSOCKET_OUTPUT_PAUSED'; push(); });
obs.on('VirtualcamStateChanged', (e) => { state.virtualcam = e.outputActive; push(); });
obs.on('ReplayBufferStateChanged', (e) => { state.replay = e.outputActive; push(); });
obs.on('InputMuteStateChanged', (e) => { state.mutes[e.inputName] = e.inputMuted; push(); });
obs.on('InputCreated', () => refresh().catch(() => {}));
obs.on('InputRemoved', () => refresh().catch(() => {}));
obs.on('InputNameChanged', () => refresh().catch(() => {}));
obs.on('ConnectionClosed', () => {
  const was = connected;
  connected = false;
  if (was) push();
  scheduleRetry();
});

function scheduleRetry() {
  clearTimeout(retryTimer);
  if (settings && settings.enabled) retryTimer = setTimeout(connect, 5000);
}

async function connect() {
  if (!settings || !settings.enabled || connected || connecting) return;
  connecting = true;
  try {
    await obs.connect('ws://' + settings.host + ':' + settings.port, settings.password || undefined);
    connected = true;
    lastError = '';
    await refresh();
  } catch (e) {
    connected = false;
    lastError = /authentication/i.test(e.message || '') ? 'Wrong password' : 'OBS not reachable';
    push();
    scheduleRetry();
  } finally { connecting = false; }
}

async function configure(s, cb) {
  if (cb) onState = cb;
  const changed = JSON.stringify(s) !== JSON.stringify(settings);
  settings = { ...s };
  if (!changed) return;
  clearTimeout(retryTimer);
  if (connected) { try { await obs.disconnect(); } catch {} connected = false; }
  lastError = '';
  if (settings.enabled) connect(); else push();
}

async function run(a) {
  if (!connected) throw new Error('OBS is not connected');
  switch (a.cmd) {
    case 'scene': return obs.call('SetCurrentProgramScene', { sceneName: a.target });
    case 'stream': return obs.call('ToggleStream');
    case 'record': return obs.call('ToggleRecord');
    case 'pause': return obs.call('ToggleRecordPause');
    case 'mute': return obs.call('ToggleInputMute', { inputName: a.target });
    case 'virtualcam': return obs.call('ToggleVirtualCam');
    case 'replay': return obs.call('SaveReplayBuffer');
    case 'studio': {
      const { studioModeEnabled } = await obs.call('GetStudioModeEnabled');
      return obs.call('SetStudioModeEnabled', { studioModeEnabled: !studioModeEnabled });
    }
    default: throw new Error('Unknown OBS action');
  }
}

module.exports = { configure, run, state: () => ({ ...state, connected, error: lastError }) };
