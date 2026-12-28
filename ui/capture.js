// Hidden capture window: PC sound -> phone speaker + visualizer, screen -> phone mirror,
// phone camera -> "PhoneDeck Camera" frames.
// Binary frames: [type, 0, 0, 0, ...payload]  type 1 = PCM s16 stereo 48k, 2 = JPEG, 3 = spectrum,
// 5 = camera NV12 1280x720 (to the driver), 6 = camera preview JPEG (to the configurator).
// In: type 7 = phone microphone, PCM s16 mono 48k. Type 4 = phone camera packet [4, flags, codec, 0, w u16, h u16, ms u32, data].
let ws = null;
let need = { speaker: false, spectrum: false, mirror: null, cam: null, mic: null };

// ---------------- connection ----------------
function connect() {
  ws = new WebSocket('ws://' + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { ws.send(JSON.stringify({ t: 'hello', role: 'capture' })); micReport(); };
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') {
      const type = new Uint8Array(e.data, 0, 1)[0];
      if (type === 4) onCamPacket(e.data); else if (type === 7) onMicPacket(e.data);
      return;
    }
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

// ---------------- phone camera -> PhoneDeck Camera ----------------
// Decodes the phone's H.264/VP8 stream, fits it into 1280x720 (contain = blurred sides,
// cover = crop), optionally mirrors, converts to NV12 for the driver and makes a small
// JPEG now and then for the configurator's preview.
const CW = 1280, CH = 720;
const cam = { decoder: null, key: '', needKey: true, keyAsked: 0, out: null, ctx: null, blur: null, bctx: null, prev: null, pctx: null, lastPrev: 0, frames: 0, busy: 0 };
const CODECS = { 1: 'avc1.42e01f', 2: 'vp8', 3: 'avc1.4d401f' };

function askKey() {
  const now = performance.now();
  if (now - cam.keyAsked < 700) return;
  cam.keyAsked = now;
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'cam:key' }));
}

function camReset() {
  if (cam.decoder) { try { cam.decoder.close(); } catch {} }
  cam.decoder = null; cam.key = ''; cam.needKey = true;
}

function onCamPacket(buf) {
  if (!need.cam || !('VideoDecoder' in window)) return;
  const dv = new DataView(buf);
  const flags = dv.getUint8(1), codec = dv.getUint8(2), w = dv.getUint16(4, true), h = dv.getUint16(6, true), ms = dv.getUint32(8, true);
  const isKey = !!(flags & 1);
  const key = codec + ':' + w + 'x' + h;
  if (!cam.decoder || cam.decoder.state === 'closed' || cam.key !== key) {
    camReset();
    cam.key = key;
    cam.decoder = new VideoDecoder({
      output: (f) => { try { camFrame(f); } finally { f.close(); } },
      error: (e) => { console.error('camera decode', e); camReset(); askKey(); },
    });
    const cfg = { codec: CODECS[codec] || 'avc1.42e01f', optimizeForLatency: true, codedWidth: w, codedHeight: h };
    if (codec !== 2) cfg.avc = { format: 'annexb' };
    try { cam.decoder.configure(cfg); } catch (e) { console.error('camera configure', e); camReset(); return; }
  }
  if (cam.needKey && !isKey) { askKey(); return; }
  cam.needKey = false;
  // Too far behind (slow PC): skip to the next key frame instead of building delay.
  if (cam.decoder.decodeQueueSize > 6) { cam.needKey = true; askKey(); return; }
  try { cam.decoder.decode(new EncodedVideoChunk({ type: isKey ? 'key' : 'delta', timestamp: ms * 1000, data: new Uint8Array(buf, 12) })); }
  catch (e) { console.error('camera decode call', e); camReset(); askKey(); }
}

function camFrame(f) {
  const o = need.cam || {};
  if (!cam.out) {
    cam.out = new OffscreenCanvas(CW, CH);
    cam.ctx = cam.out.getContext('2d', { willReadFrequently: true, alpha: false });
    cam.blur = new OffscreenCanvas(48, 27);
    cam.bctx = cam.blur.getContext('2d', { alpha: false });
    cam.mid = new OffscreenCanvas(192, 108);
    cam.mctx = cam.mid.getContext('2d', { alpha: false });
    cam.mctx.filter = 'blur(4px)';
  }
  const ctx = cam.ctx;
  const fw = f.displayWidth, fh = f.displayHeight;
  ctx.setTransform(o.mirror ? -1 : 1, 0, 0, 1, o.mirror ? CW : 0, 0);
  const sCover = Math.max(CW / fw, CH / fh), sFit = Math.min(CW / fw, CH / fh);
  const sameShape = Math.abs(fw / fh - CW / CH) < 0.01;
  if (o.fit === 'cover' || sameShape) {
    const w = fw * sCover, h = fh * sCover;
    ctx.drawImage(f, (CW - w) / 2, (CH - h) / 2, w, h);
  } else {
    // a tiny copy stretched over the frame = soft blurred sides
    const b = cam.bctx, bw = 48, bh = 27, bs = Math.max(bw / fw, bh / fh);
    b.drawImage(f, (bw - fw * bs) / 2, (bh - fh * bs) / 2, fw * bs, fh * bs);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    cam.mctx.drawImage(cam.blur, -8, -8, 208, 124); // soften in two steps so the sides don't look blocky
    ctx.drawImage(cam.mid, 0, 0, CW, CH);
    ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.fillRect(0, 0, CW, CH);
    const w = fw * sFit, h = fh * sFit;
    ctx.drawImage(f, (CW - w) / 2, (CH - h) / 2, w, h);
  }
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  cam.frames++;

  if (o.feed && canSend(8 * 1024 * 1024)) ws.send(toNv12(ctx.getImageData(0, 0, CW, CH).data));
  const now = performance.now();
  if (o.preview && now - cam.lastPrev > 100 && !cam.busy && canSend(2 * 1024 * 1024)) {
    cam.lastPrev = now;
    if (!cam.prev) { cam.prev = new OffscreenCanvas(480, 270); cam.pctx = cam.prev.getContext('2d', { alpha: false }); }
    cam.pctx.drawImage(cam.out, 0, 0, 480, 270);
    cam.busy = 1;
    cam.prev.convertToBlob({ type: 'image/jpeg', quality: 0.72 }).then(async (blob) => { cam.busy = 0; if (canSend(2 * 1024 * 1024)) ws.send(frame(6, await blob.arrayBuffer())); }).catch(() => { cam.busy = 0; });
  }
}

// RGBA -> NV12 (BT.601 limited range, same maths as the driver), with the 4-byte type header.
const NV12_BYTES = CW * CH * 3 / 2;
function toNv12(rgba) {
  const out = new Uint8Array(4 + NV12_BYTES);
  out[0] = 5;
  const Y = 4, UV = 4 + CW * CH;
  for (let y = 0; y < CH; y += 2) {
    let i0 = y * CW * 4, i1 = i0 + CW * 4, y0 = Y + y * CW, y1 = y0 + CW, uv = UV + (y >> 1) * CW;
    for (let x = 0; x < CW; x += 2, i0 += 8, i1 += 8, y0 += 2, y1 += 2, uv += 2) {
      const r0 = rgba[i0], g0 = rgba[i0 + 1], b0 = rgba[i0 + 2];
      const r1 = rgba[i0 + 4], g1 = rgba[i0 + 5], b1 = rgba[i0 + 6];
      const r2 = rgba[i1], g2 = rgba[i1 + 1], b2 = rgba[i1 + 2];
      const r3 = rgba[i1 + 4], g3 = rgba[i1 + 5], b3 = rgba[i1 + 6];
      out[y0] = ((66 * r0 + 129 * g0 + 25 * b0 + 128) >> 8) + 16;
      out[y0 + 1] = ((66 * r1 + 129 * g1 + 25 * b1 + 128) >> 8) + 16;
      out[y1] = ((66 * r2 + 129 * g2 + 25 * b2 + 128) >> 8) + 16;
      out[y1 + 1] = ((66 * r3 + 129 * g3 + 25 * b3 + 128) >> 8) + 16;
      const r = (r0 + r1 + r2 + r3) >> 2, g = (g0 + g1 + g2 + g3) >> 2, b = (b0 + b1 + b2 + b3) >> 2;
      out[uv] = ((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128;
      out[uv + 1] = ((112 * r - 94 * g - 18 * b + 128) >> 8) + 128;
    }
  }
  return out.buffer;
}
window.camDebug = () => ({ frames: cam.frames, key: cam.key, decoder: cam.decoder && cam.decoder.state, queue: cam.decoder && cam.decoder.decodeQueueSize });

// ---------------- phone microphone -> virtual audio cable ----------------
// A small jitter buffer that speeds up or slows down by a hair (max 0.5 %) so the phone's
// clock and the PC's never drift apart: no clicks and no growing delay on long recordings.
// Starts at 50 ms and grows 20 ms (up to 200) each time it runs dry, because phones deliver
// sound in uneven bursts; the realme X does.
const MIC_WORKLET = `
class MicPlay extends AudioWorkletProcessor {
  constructor(o) {
    super();
    this.N = 48000; this.buf = new Float32Array(this.N); this.w = 0; this.r = 0; // absolute sample positions
    this.target = o.processorOptions.target; this.avg = this.target; this.run = false; this.g = 0;
    this.under = 0; this.trim = 0; this.t = 0;
    this.port.onmessage = (e) => { const d = e.data; for (let i = 0; i < d.length; i++) this.buf[this.w++ % this.N] = d[i]; };
  }
  process(_i, outs) {
    const out = outs[0], L = out[0], N = this.N, b = this.buf;
    let have = this.w - this.r;
    if (have > this.target + 9600) { this.r = this.w - this.target; have = this.target; this.avg = have; this.trim++; } // far behind: catch up
    if (!this.run && have >= this.target) { this.run = true; this.avg = have; this.g = 0; }
    this.avg += (have - this.avg) * 0.004;
    const step = 1 + Math.max(-0.005, Math.min(0.005, (this.avg - this.target) / this.target * 0.01));
    for (let k = 0; k < L.length; k++) {
      if (this.run && this.w - this.r < 4) { this.run = false; this.under++; this.target = Math.min(9600, this.target + 960); }
      if (!this.run) { L[k] = 0; continue; }
      const i = Math.floor(this.r), f = this.r - i;
      const a = b[(i + N - 1) % N], p = b[i % N], q = b[(i + 1) % N], z = b[(i + 2) % N];
      const c1 = (q - a) / 2, c2 = a - 2.5 * p + 2 * q - z / 2, c3 = (z - a) / 2 + 1.5 * (p - q);
      if (this.g < 1) this.g = Math.min(1, this.g + 1 / 240); // soft start
      L[k] = (((c3 * f + c2) * f + c1) * f + p) * this.g;
      this.r += step;
    }
    for (let c = 1; c < out.length; c++) out[c].set(L);
    if (++this.t % 40 === 0) this.port.postMessage({ ms: Math.round(this.avg / 48), target: this.target / 48, under: this.under, trim: this.trim });
    return true;
  }
}
registerProcessor('mic-play', MicPlay);`;
const mic = { ctx: null, node: null, gain: null, key: null, gen: 0, device: '', error: '', packets: 0, peak: 0, lastAt: 0, maxGap: 0, stats: {} };
const outputs = async () => (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
// Never falls back to the speakers: that would howl.
const pickCable = (list, want) => (want ? list.find((d) => d.label === want)
  : list.find((d) => /^CABLE Input/i.test(d.label)) || list.find((d) => /virtual cable|voicemeeter.*input/i.test(d.label))) || null;

async function micReport() {
  const list = await outputs().catch(() => []);
  const cable = pickCable(list, need.mic ? need.mic.output : '');
  if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'mic:out', devices: list.map((d) => d.label), device: mic.device || (cable && cable.label) || '', error: mic.error }));
}
function micClose() {
  mic.gen++;
  if (mic.ctx) mic.ctx.close().catch(() => {});
  Object.assign(mic, { ctx: null, node: null, gain: null, key: null, device: '', error: '' });
}
async function micApply(m) {
  if (!m) { if (mic.key !== null) { micClose(); micReport(); } return; }
  if (mic.key === m.output) { if (mic.gain) mic.gain.gain.value = m.gain; return; }
  micClose();
  mic.key = m.output;
  const gen = mic.gen;
  let ctx = null;
  try {
    const dev = pickCable(await outputs(), m.output);
    if (gen !== mic.gen) return;
    if (!dev) { mic.error = 'nocable'; micReport(); return; }
    ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive', sinkId: dev.deviceId });
    const url = URL.createObjectURL(new Blob([MIC_WORKLET], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    if (gen !== mic.gen) { ctx.close(); return; }
    const node = new AudioWorkletNode(ctx, 'mic-play', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2],
      processorOptions: { target: Math.max(2400, Math.min(9600, +localStorage.getItem('micTarget') || 2400)) } });
    node.port.onmessage = (e) => {
      if (e.data.target !== mic.stats.target) localStorage.setItem('micTarget', e.data.target * 48); // what this phone needs, for next time
      mic.stats = e.data;
    };
    const gain = ctx.createGain(); gain.gain.value = need.mic ? need.mic.gain : m.gain;
    node.connect(gain); gain.connect(ctx.destination);
    Object.assign(mic, { ctx, node, gain, device: dev.label });
  } catch (e) {
    console.error('microphone output', e);
    if (ctx) ctx.close().catch(() => {});
    if (gen !== mic.gen) return;
    mic.error = e.message;
  }
  micReport();
}
function onMicPacket(buf) {
  if (!need.mic) return;
  const now = performance.now();
  if (mic.lastAt) mic.maxGap = Math.max(mic.maxGap, now - mic.lastAt);
  mic.lastAt = now;
  const pcm = new Int16Array(buf, 4), out = new Float32Array(pcm.length);
  let peak = mic.peak;
  for (let i = 0; i < pcm.length; i++) { out[i] = pcm[i] / 32768; const a = Math.abs(out[i]); if (a > peak) peak = a; }
  mic.peak = peak;
  if (++mic.packets % 8 === 0) { ws.send(JSON.stringify({ t: 'mic:level', v: Math.min(1, peak * need.mic.gain) })); mic.peak = 0; }
  if (mic.node) mic.node.port.postMessage(out, [out.buffer]);
}
// The cable was installed, removed or switched off while we run.
navigator.mediaDevices.addEventListener('devicechange', async () => {
  const cable = need.mic && pickCable(await outputs(), need.mic.output);
  if (need.mic && (cable ? cable.label : '') !== mic.device) { mic.key = null; micApply(need.mic); } else micReport();
});
window.micDebug = () => ({ maxGapMs: Math.round(mic.maxGap), packets: mic.packets, device: mic.device, error: mic.error, state: mic.ctx && mic.ctx.state, ...mic.stats, outMs: mic.ctx && Math.round((mic.ctx.outputLatency || 0) * 1000) });

function apply(m) {
  need = m;
  micApply(m.mic);
  if (!m.cam) camReset();
  if (m.speaker || m.spectrum) startAudio(); else stopAudio();
  if (audio.node) audio.node.port.postMessage(!!m.speaker);
  if (m.mirror) startMirror(m.mirror); else stopMirror();
}

connect();
