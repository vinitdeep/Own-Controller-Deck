// Real-time hardware stats: CPU, RAM, GPU (NVIDIA via nvidia-smi), network, disks.
const os = require('os');
const { execFile } = require('child_process');

let si = null;
try { si = require('systeminformation'); } catch {}

let timer = null;
let prevCpu = null;
let prevNet = null;
let disks = [];
let cpuTemp = null;
let gpuAvailable = true;
let lastDisk = 0;

function cpuSample() {
  const cpus = os.cpus();
  const now = cpus.map((c) => { const t = c.times; return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }; });
  let loads = now.map(() => 0);
  let total = 0;
  if (prevCpu && prevCpu.length === now.length) {
    let ti = 0, tt = 0;
    loads = now.map((n, i) => {
      const di = n.idle - prevCpu[i].idle, dt = n.total - prevCpu[i].total;
      ti += di; tt += dt;
      return dt > 0 ? Math.round((1 - di / dt) * 100) : 0;
    });
    total = tt > 0 ? Math.round((1 - ti / tt) * 100) : 0;
  }
  prevCpu = now;
  return { load: total, cores: loads, model: (cpus[0] && cpus[0].model || '').replace(/\s+/g, ' ').trim(), speed: cpus[0] ? cpus[0].speed : 0 };
}

function run(cmd, args, timeout = 3000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout));
  });
}

async function gpuSample() {
  if (!gpuAvailable) return null;
  const out = await run('nvidia-smi', ['--query-gpu=name,temperature.gpu,utilization.gpu,memory.used,memory.total,power.draw,fan.speed,clocks.gr', '--format=csv,noheader,nounits']);
  if (!out) { gpuAvailable = false; return null; }
  const [name, temp, util, memUsed, memTotal, power, fan, clock] = out.trim().split('\n')[0].split(',').map((s) => s.trim());
  const num = (v) => (isNaN(parseFloat(v)) ? null : parseFloat(v));
  return { name, temp: num(temp), load: num(util), memUsed: num(memUsed), memTotal: num(memTotal), power: num(power), fan: num(fan), clock: num(clock) };
}

async function netSample() {
  const out = await run('netstat', ['-e']);
  if (!out) return null;
  const line = out.split('\n').find((l) => /^\s*Bytes/i.test(l));
  if (!line) return null;
  const [rx, tx] = line.trim().split(/\s+/).slice(1).map(Number);
  const now = Date.now();
  let res = { down: 0, up: 0 };
  if (prevNet) {
    const dt = (now - prevNet.t) / 1000;
    if (dt > 0) res = { down: Math.max(0, (rx - prevNet.rx) / dt), up: Math.max(0, (tx - prevNet.tx) / dt) };
  }
  prevNet = { rx, tx, t: now };
  return res;
}

async function diskSample() {
  if (!si || Date.now() - lastDisk < 60000) return;
  lastDisk = Date.now();
  try {
    const fsz = await si.fsSize();
    disks = fsz.filter((d) => d.size > 0).map((d) => ({ name: d.mount || d.fs, used: d.used, size: d.size, pct: Math.round(d.use) }));
  } catch {}
}

async function sample() {
  const cpu = cpuSample();
  const [gpu, net] = await Promise.all([gpuSample(), netSample()]);
  diskSample();
  const total = os.totalmem(), free = os.freemem();
  return {
    t: Date.now(),
    cpu: { ...cpu, temp: cpuTemp },
    ram: { used: total - free, total, pct: Math.round(((total - free) / total) * 100) },
    gpu, net, disks,
    uptime: os.uptime(),
    host: os.hostname(),
  };
}

function start(onData, intervalMs = 1500) {
  if (timer) return;
  if (si && cpuTemp === null) {
    si.cpuTemperature().then((t) => { if (t && t.main > 0) cpuTemp = Math.round(t.main); }).catch(() => {});
  }
  cpuSample();
  const tick = async () => { try { onData(await sample()); } catch {} };
  tick();
  timer = setInterval(tick, intervalMs);
}

function stop() { clearInterval(timer); timer = null; }

module.exports = { start, stop, running: () => !!timer };
