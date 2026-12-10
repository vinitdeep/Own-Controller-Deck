// Hidden capture window: PC sound -> phone speaker + visualizer, screen -> phone mirror,
// phone camera -> "PhoneDeck Camera" frames.
// Binary frames: [type, 0, 0, 0, ...payload]  type 1 = PCM s16 stereo 48k, 2 = JPEG, 3 = spectrum,
// 5 = camera NV12 1280x720 (to the driver), 6 = camera preview JPEG (to the configurator).
// In: type 4 = phone camera packet [4, flags, codec, 0, w u16, h u16, ms u32, data].
let ws = null;
let need = { speaker: false, spectrum: false, mirror: null, cam: null };

// ---------------- connection ----------------
function connect() {
  ws = new WebSocket('ws://' + location.host + '/ws');
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', role: 'capture' }));
  ws.onmessage = (e) => {
    if (typeof e.data !== 'string') { if (new Uint8Array(e.data, 0, 1)[0] === 4) onCamPacket(e.data); return; }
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

function apply(m) {
  need = m;
  if (!m.cam) camReset();
  if (m.speaker || m.spectrum) startAudio(); else stopAudio();
  if (audio.node) audio.node.port.postMessage(!!m.speaker);
  if (m.mirror) startMirror(m.mirror); else stopMirror();
}

connect();
