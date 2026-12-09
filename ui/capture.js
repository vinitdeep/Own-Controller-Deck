// Hidden capture window: PC sound -> phone speaker + visualizer, screen -> phone mirror.
// Binary frames: [type, 0, 0, 0, ...payload]  type 1 = PCM s16 stereo 48k, 2 = JPEG, 3 = spectrum
let ws = null;
let need = { speaker: false, spectrum: false, mirror: null };

// ---------------- connection ----------------
function connect() {
  ws = new WebSocket('ws://' + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'capture' }));
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') return;
    const m = JSON.parse(e.data);
    if (m.t === 'need') apply(m);
    else if (m.t === 'play') playSound(m);
    else if (m.t === 'stopsounds') stopSounds();
  };
  ws.onclose = () => { setTimeout(connect, 1500); };
}
const canSend = (limit) => ws && ws.readyState === 1 && ws.bufferedAmount < limit;

function frame(type, payload) {
  const out = new Uint8Array(4 + payload.byteLength);
  out[0] = type;
  out.set(new Uint8Array(payload), 4);
  return out.buffer;
}

// ---------------- soundboard (sounds played on the PC) ----------------
const sounds = new Set();
function playSound(m) {
  const a = new Audio(m.url);
  a.volume = Math.max(0, Math.min(1, m.volume == null ? 1 : m.volume));
  sounds.add(a);
  a.onended = a.onerror = () => sounds.delete(a);
  a.play().catch(() => sounds.delete(a));
}
function stopSounds() { for (const a of sounds) { a.pause(); a.src = ''; } sounds.clear(); }

// ---------------- audio ----------------
const audio = { stream: null, ctx: null, analyser: null, node: null, timer: null, starting: false };

const WORKLET = `
class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.n = 960; this.buf = new Int16Array(this.n * 2); this.i = 0; this.on = true;
    this.port.onmessage = (e) => { this.on = e.data; }; }
  process(inputs) {
    const inp = inputs[0];
    if (!this.on || !inp || !inp.length) return true;
    const L = inp[0], R = inp[1] || inp[0];
    for (let k = 0; k < L.length; k++) {
      let l = Math.max(-1, Math.min(1, L[k])), r = Math.max(-1, Math.min(1, R[k]));
      this.buf[this.i++] = l < 0 ? l * 0x8000 : l * 0x7fff;
      this.buf[this.i++] = r < 0 ? r * 0x8000 : r * 0x7fff;
      if (this.i >= this.buf.length) { this.port.postMessage(this.buf.buffer.slice(0)); this.i = 0; }
    }
    return true;
  }
}
registerProcessor('pcm-tap', Tap);`;

async function startAudio() {
  if (audio.stream || audio.starting) return;
  audio.starting = true;
  try {
    await window.pd.capturePrepare('audio');
    const s = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
    s.getVideoTracks().forEach((t) => t.stop());
    if (!s.getAudioTracks().length) throw new Error('No system audio track');
    audio.stream = s;
    const ctx = new AudioContext({ sampleRate: 48000 });
    audio.ctx = ctx;
    const src = ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks()));
    const an = ctx.createAnalyser();
    an.fftSize = 2048; an.smoothingTimeConstant = 0.72;
    src.connect(an);
    audio.analyser = an;
    const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    const node = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [2] });
    const silent = ctx.createGain(); silent.gain.value = 0;
    src.connect(node); node.connect(silent); silent.connect(ctx.destination);
    node.port.onmessage = (e) => { if (need.speaker && canSend(256 * 1024)) ws.send(frame(1, e.data)); };
    audio.node = node;
    // Spectrum: 64 log-spaced bands, ~30 fps.
    const bins = new Uint8Array(an.frequencyBinCount);
    const bands = 64, edges = [];
    for (let b = 0; b <= bands; b++) edges.push(Math.round(Math.pow(b / bands, 2.2) * (bins.length * 0.75)) + 1);
    audio.timer = setInterval(() => {
      if (!need.spectrum || !canSend(64 * 1024)) return;
      an.getByteFrequencyData(bins);
      const out = new Uint8Array(bands);
      for (let b = 0; b < bands; b++) {
        let m = 0;
        for (let k = edges[b]; k < Math.max(edges[b + 1], edges[b] + 1); k++) m = Math.max(m, bins[k] || 0);
        out[b] = m;
      }
      ws.send(frame(3, out.buffer));
    }, 33);
    s.getAudioTracks()[0].onended = () => { stopAudio(); setTimeout(() => apply(need), 1000); };
  } catch (e) {
    console.error('audio capture failed', e);
    stopAudio();
  } finally { audio.starting = false; }
}

function stopAudio() {
  clearInterval(audio.timer);
  if (audio.stream) audio.stream.getTracks().forEach((t) => t.stop());
  if (audio.ctx) audio.ctx.close().catch(() => {});
  Object.assign(audio, { stream: null, ctx: null, analyser: null, node: null, timer: null });
}

// ---------------- screen mirror ----------------
const mirror = { stream: null, timer: null, key: '', starting: false };
const video = document.getElementById('v');
const canvas = document.getElementById('c');
const c2d = canvas.getContext('2d');

async function startMirror(opts) {
  const key = JSON.stringify(opts);
  if (mirror.stream && mirror.key === key) return;
  if (mirror.starting) return;
  stopMirror();
  mirror.starting = true;
  try {
    await window.pd.capturePrepare('video');
    const s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: opts.fps || 15 }, audio: false });
    mirror.stream = s; mirror.key = key;
    video.srcObject = s;
    await video.play();
    const fps = Math.max(2, Math.min(30, opts.fps || 15));
    let busy = false;
    mirror.timer = setInterval(() => {
      if (busy || !video.videoWidth || !canSend(800 * 1024)) return;
      const scale = Math.min(1, (opts.maxWidth || 1280) / video.videoWidth);
      const w = Math.round(video.videoWidth * scale), h = Math.round(video.videoHeight * scale);
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
      c2d.drawImage(video, 0, 0, w, h);
      busy = true;
      canvas.toBlob(async (blob) => {
        busy = false;
        if (blob && canSend(800 * 1024)) ws.send(frame(2, await blob.arrayBuffer()));
      }, 'image/jpeg', opts.quality || 0.7);
    }, 1000 / fps);
    s.getVideoTracks()[0].onended = () => { stopMirror(); };
  } catch (e) {
    console.error('mirror failed', e);
    stopMirror();
  } finally { mirror.starting = false; }
}

function stopMirror() {
  clearInterval(mirror.timer);
  if (mirror.stream) mirror.stream.getTracks().forEach((t) => t.stop());
  video.srcObject = null;
  Object.assign(mirror, { stream: null, timer: null, key: '' });
}

function apply(m) {
  need = m;
  if (m.speaker || m.spectrum) startAudio(); else stopAudio();
  if (audio.node) audio.node.port.postMessage(!!m.speaker);
  if (m.mirror) startMirror(m.mirror); else stopMirror();
}

connect();
