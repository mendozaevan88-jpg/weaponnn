/* Smart Surveillance System – frontend logic
 * Cameras: any camera the browser can see. Colour, sharp, high-resolution by default.
 * Detection: YOLOv8 ONNX in the browser (models/yolov8-weapons.onnx) or demo mode if no model is found.
 * Weapons: any class listed in "Weapon classes" (handgun, rifle, knife...) counts as a visible weapon.
 * Metal: pulse induction detector over Web Serial. Red LED turns on whenever metal is detected.
 */
const DEFAULTS = {
  v: 2,
  modelUrl: 'models/yolov8-weapons.onnx',
  classes: ['person', 'handgun', 'rifle', 'knife'],   // must match your training class order
  personClass: 'person',
  gunClasses: ['handgun', 'rifle', 'knife'],          // every class here is treated as a visible weapon
  inputSize: 640, detectEveryMs: 150, requireInside: true,
  camRes: '1920x1080', grayscale: false, mirror: false,
  baudRate: 115200, m2Enabled: true,
  ledRedMode: 'metal', sirenMode: 'high', sirenVolume: 0.12,
  smsEndpoint: '', smsMessage: 'HIGH ALERT: weapon and metal detected at checkpoint',
  maxRows: 20,
};
const CONFIG = Object.assign({}, DEFAULTS);
try {
  const saved = JSON.parse(localStorage.getItem('settings') || '{}');
  if (saved.v === DEFAULTS.v) Object.assign(CONFIG, saved);   // older saved settings (grayscale, 1 gun class) are dropped
} catch (e) { /* storage unavailable */ }

const $ = (id) => document.getElementById(id);
const el = {
  sysState: $('sysState'), btnStart: $('btnStart'), btnStop: $('btnStop'),
  statusCard: $('statusCard'), statusText: $('statusText'), statusDesc: $('statusDesc'),
  clock: $('clock'), smsNote: $('smsNote'),
  video: $('video'), overlay: $('overlay'), feedMsg: $('feedMsg'), detSummary: $('detSummary'),
  camSelect: $('camSelect'), btnRefreshCams: $('btnRefreshCams'),
  evGun: $('evGun'), evM1: $('evM1'), evM2: $('evM2'),
  btnSerial: $('btnSerial'), serialState: $('serialState'), simM1: $('simM1'), simM2: $('simM2'),
  ledG: $('ledG'), ledA: $('ledA'), ledR: $('ledR'),
  ledGt: $('ledGt'), ledAt: $('ledAt'), ledRt: $('ledRt'), sirenState: $('sirenState'),
  confRange: $('confRange'), confVal: $('confVal'), filterRange: $('filterRange'), filterVal: $('filterVal'),
  btnSave: $('btnSave'), btnReport: $('btnReport'), eventRows: $('eventRows'),
};

const state = {
  running: false, stream: null, session: null, demo: false, demoGun: false,
  detections: [], detTime: 0, detTimer: null, evalTimer: null, busy: false,
  conf: 0.5, filterMs: 200,
  raw: [false, false], since: [0, 0],
  serial: { port: null, writer: null, reader: null },
  lastKey: '', lastLedCmd: '', events: [],
};

/* ---------- clock ---------- */
const pad = (n) => String(n).padStart(2, '0');
const hms = (d = new Date()) => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
setInterval(() => { el.clock.textContent = hms(); }, 500);
el.clock.textContent = hms();

/* ---------- thresholds ---------- */
function loadThresholds() {
  try {
    const t = JSON.parse(localStorage.getItem('thresholds') || '{}');
    if (t.conf) state.conf = t.conf;
    if (t.filterMs !== undefined) state.filterMs = t.filterMs;
  } catch (e) { /* storage unavailable */ }
  el.confRange.value = state.conf; el.filterRange.value = state.filterMs;
  showThresholds();
}
function showThresholds() {
  el.confVal.textContent = Number(el.confRange.value).toFixed(2);
  el.filterVal.textContent = el.filterRange.value;
}
el.confRange.addEventListener('input', showThresholds);
el.filterRange.addEventListener('input', showThresholds);
el.btnSave.addEventListener('click', () => {
  state.conf = Number(el.confRange.value);
  state.filterMs = Number(el.filterRange.value);
  try { localStorage.setItem('thresholds', JSON.stringify({ conf: state.conf, filterMs: state.filterMs })); } catch (e) {}
  el.btnSave.textContent = 'Saved';
  setTimeout(() => (el.btnSave.textContent = 'Save Thresholds'), 1200);
});
loadThresholds();

/* ---------- cameras ---------- */
function applyLook() {   // colour + clarity applied straight to the video element
  el.video.style.filter = CONFIG.grayscale
    ? 'grayscale(1) contrast(1.15)'
    : 'saturate(1.25) contrast(1.08) brightness(1.03)';
  el.video.style.imageRendering = 'auto';
  el.video.style.transform = CONFIG.mirror ? 'scaleX(-1)' : '';
}
async function listCameras() {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const cams = devices.filter((d) => d.kind === 'videoinput');
    const current = el.camSelect.value;
    el.camSelect.innerHTML = '<option value="">Default camera</option>' +
      cams.map((c, i) => `<option value="${c.deviceId}">${c.label || 'Camera ' + (i + 1)}</option>`).join('');
    el.camSelect.value = current;
  } catch (e) { console.warn('Camera list failed', e); }
}
async function openCamera() {
  closeCamera();
  const id = el.camSelect.value;
  const [rw, rh] = CONFIG.camRes.split('x').map(Number);
  const size = { width: { ideal: rw }, height: { ideal: rh }, frameRate: { ideal: 30 } };
  const video = id ? { deviceId: { exact: id }, ...size } : { ...size };
  state.stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
  // ask for sharper image where the camera supports it (ignored otherwise)
  try {
    const track = state.stream.getVideoTracks()[0], caps = track.getCapabilities ? track.getCapabilities() : {};
    const adv = {};
    if (caps.focusMode && caps.focusMode.includes('continuous')) adv.focusMode = 'continuous';
    if (caps.exposureMode && caps.exposureMode.includes('continuous')) adv.exposureMode = 'continuous';
    if (caps.whiteBalanceMode && caps.whiteBalanceMode.includes('continuous')) adv.whiteBalanceMode = 'continuous';
    if (Object.keys(adv).length) await track.applyConstraints({ advanced: [adv] });
  } catch (e) { /* not supported */ }
  el.video.srcObject = state.stream;
  await el.video.play();
  applyLook();
  await listCameras();
  const active = state.stream.getVideoTracks()[0].getSettings().deviceId;
  if (active) el.camSelect.value = active;
  el.feedMsg.classList.add('hide');
}
function closeCamera() {
  if (state.stream) state.stream.getTracks().forEach((t) => t.stop());
  state.stream = null; el.video.srcObject = null;
}
el.camSelect.addEventListener('change', async () => {
  if (state.running) { try { await openCamera(); } catch (e) { showFeedError(e); } }
});
el.btnRefreshCams.addEventListener('click', listCameras);
navigator.mediaDevices && navigator.mediaDevices.addEventListener &&
  navigator.mediaDevices.addEventListener('devicechange', listCameras);

function showFeedError(e) {
  el.feedMsg.classList.remove('hide');
  el.feedMsg.textContent = 'Camera unavailable: ' + (e.message || e.name) +
    '. Check permissions, close other apps using the camera, and serve this page from localhost or https.';
}

/* ---------- YOLOv8 (ONNX Runtime Web) ---------- */
async function loadModel() {
  if (state.session || state.demo) return;
  const tried = [];
  try {
    if (typeof ort === 'undefined') throw new Error('onnxruntime-web not loaded (check the script tag in index.html)');
    if (ort.env && ort.env.wasm) {   // multi-thread only works when the page is cross-origin isolated (see serve.py)
      ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;
      ort.env.wasm.simd = true;
    }
    // Auto-find the model: the configured path first, then common file names in models/
    const candidates = [...new Set([state.modelOverride, CONFIG.modelUrl, 'models/yolov8-weapons.onnx', 'models/best.onnx',
      'models/yolov8-knife.onnx', 'models/yolov8-handgun.onnx'].filter(Boolean))];
    for (const src of candidates) {
      try {
        const head = await fetch(src, { method: 'HEAD' });
        if (!head.ok) { tried.push(src + ' (HTTP ' + head.status + ')'); continue; }
      } catch (e) { tried.push(src + ' (not reachable)'); continue; }
      try {
        try {   // GPU first, CPU if this ONNX Runtime build has no WebGPU
          state.session = await ort.InferenceSession.create(src, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' });
        } catch (gpuErr) {
          state.session = await ort.InferenceSession.create(src, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        }
        console.log('Model loaded from', src);
        return;
      } catch (e) { tried.push(src + ' (' + (e.message || e) + ')'); }
    }
    throw new Error('no model found. Tried: ' + tried.join('; '));
  } catch (e) {
    console.warn('Model not loaded, using demo mode:', e);
    state.demoReason = (e && e.message) || String(e);
    state.demo = true;
  }
}
const prep = document.createElement('canvas');
prep.width = prep.height = CONFIG.inputSize;
const pctx = prep.getContext('2d', { willReadFrequently: true });
pctx.imageSmoothingQuality = 'high';

const isWeapon = (name) => CONFIG.gunClasses.includes(name);

async function detect() {
  const vw = el.video.videoWidth, vh = el.video.videoHeight;
  if (!vw) return [];
  if (state.demo) return demoDetections(vw, vh);

  const S = CONFIG.inputSize, r = Math.min(S / vw, S / vh);
  const nw = Math.round(vw * r), nh = Math.round(vh * r);
  const dx = Math.floor((S - nw) / 2), dy = Math.floor((S - nh) / 2);
  pctx.fillStyle = '#727272'; pctx.fillRect(0, 0, S, S);
  pctx.drawImage(el.video, dx, dy, nw, nh);
  const px = pctx.getImageData(0, 0, S, S).data, n = S * S, input = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) {
    input[i] = px[i * 4] / 255; input[n + i] = px[i * 4 + 1] / 255; input[2 * n + i] = px[i * 4 + 2] / 255;
  }
  const out = await state.session.run({ [state.session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S, S]) });
  const t = out[state.session.outputNames[0]];       // [1, 4+nc, N]
  const nc = t.dims[1] - 4, N = t.dims[2], d = t.data, found = [];
  for (let i = 0; i < N; i++) {
    let best = 0, score = 0;
    for (let c = 0; c < nc; c++) { const s = d[(4 + c) * N + i]; if (s > score) { score = s; best = c; } }
    if (score < state.conf) continue;
    const name = CONFIG.classes[best] || 'class' + best;
    const cx = d[i], cy = d[N + i], w = d[2 * N + i], h = d[3 * N + i];
    found.push({
      label: name, weapon: isWeapon(name), score,
      x1: (cx - w / 2 - dx) / r, y1: (cy - h / 2 - dy) / r, x2: (cx + w / 2 - dx) / r, y2: (cy + h / 2 - dy) / r,
    });
  }
  return nms(found, 0.45);
}
function nms(boxes, thr) {
  boxes.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const b of boxes) {
    if (keep.every((k) => k.label !== b.label || iou(k, b) < thr)) keep.push(b);
  }
  return keep;
}
function iou(a, b) {
  const w = Math.max(0, Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1));
  const h = Math.max(0, Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1));
  const inter = w * h;
  return inter / ((a.x2 - a.x1) * (a.y2 - a.y1) + (b.x2 - b.x1) * (b.y2 - b.y1) - inter);
}
function demoDetections(vw, vh) {   // no model: shows a person box; press G to simulate a weapon
  const list = [{ label: CONFIG.personClass, weapon: false, score: 0.97, x1: vw * 0.38, y1: vh * 0.08, x2: vw * 0.62, y2: vh * 0.95 }];
  if (state.demoGun) list.push({ label: CONFIG.gunClasses[0] || 'handgun', weapon: true, score: 0.91, x1: vw * 0.48, y1: vh * 0.42, x2: vw * 0.55, y2: vh * 0.6 });
  return list;
}
window.addEventListener('keydown', (e) => {
  if (state.demo && e.key.toLowerCase() === 'g') state.demoGun = !state.demoGun;
});

/* ---------- overlay drawing ---------- */
function draw() {
  const c = el.overlay, dpr = window.devicePixelRatio || 1;
  const cw = c.clientWidth, ch = c.clientHeight;
  if (c.width !== cw * dpr || c.height !== ch * dpr) { c.width = cw * dpr; c.height = ch * dpr; }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0); ctx.clearRect(0, 0, cw, ch);
  const vw = el.video.videoWidth, vh = el.video.videoHeight;
  if (!vw || !state.running) return;
  const s = Math.min(cw / vw, ch / vh), ox = (cw - vw * s) / 2, oy = (ch - vh * s) / 2;
  ctx.font = '600 12px Inter, sans-serif'; ctx.textBaseline = 'middle';
  for (const d of state.detections) {
    const col = d.weapon ? '#ff4d4d' : '#3ddc97';
    const x = ox + (CONFIG.mirror ? vw - d.x2 : d.x1) * s, y = oy + d.y1 * s, w = (d.x2 - d.x1) * s, h = (d.y2 - d.y1) * s;
    ctx.lineWidth = d.weapon ? 3 : 2; ctx.strokeStyle = col; ctx.strokeRect(x, y, w, h);
    const text = `${d.weapon ? '⚠ ' : ''}${d.label} ${d.score.toFixed(2)}`, tw = ctx.measureText(text).width + 12;
    ctx.fillStyle = col; ctx.fillRect(x, y - 18, tw, 18);
    ctx.fillStyle = '#10151c'; ctx.fillText(text, x + 6, y - 9);
  }
}
(function frame() { draw(); requestAnimationFrame(frame); })();

/* ---------- metal detector input ---------- */
function setRawMetal(i, on) {
  if (on && !state.raw[i]) state.since[i] = performance.now();
  state.raw[i] = on;
}
function metalActive(i) {
  return state.raw[i] && performance.now() - state.since[i] >= state.filterMs;
}
function parseSerialLine(line) {
  const a = line.match(/m1\D*([01])/i), b = line.match(/m2\D*([01])/i), c = line.match(/metal\D*([01])/i);
  if (a) setRawMetal(0, a[1] === '1');
  if (b) setRawMetal(1, b[1] === '1');
  if (!a && !b && c) setRawMetal(0, c[1] === '1');
}
async function connectSerial() {
  if (!('serial' in navigator)) { el.serialState.textContent = 'Web Serial not supported. Use Chrome or Edge.'; return; }
  try {
    const port = await navigator.serial.requestPort();
    await port.open({ baudRate: CONFIG.baudRate });
    state.serial.port = port; state.serial.writer = port.writable.getWriter();
    el.serialState.textContent = 'Connected'; el.btnSerial.textContent = 'Disconnect';
    readSerial(port);
  } catch (e) { el.serialState.textContent = 'Not connected (' + (e.message || e.name) + ')'; }
}
async function readSerial(port) {
  const decoder = new TextDecoderStream();
  port.readable.pipeTo(decoder.writable).catch(() => {});
  const reader = decoder.readable.getReader(); state.serial.reader = reader;
  let buf = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { parseSerialLine(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    }
  } catch (e) { /* port unplugged */ }
  disconnectSerial();
}
async function disconnectSerial() {
  const s = state.serial;
  try { if (s.reader) await s.reader.cancel(); } catch (e) {}
  try { if (s.writer) s.writer.releaseLock(); } catch (e) {}
  try { if (s.port) await s.port.close(); } catch (e) {}
  state.serial = { port: null, writer: null, reader: null };
  setRawMetal(0, false); setRawMetal(1, false);
  el.serialState.textContent = 'Not connected'; el.btnSerial.textContent = 'Connect detector';
}
el.btnSerial.addEventListener('click', () => (state.serial.port ? disconnectSerial() : connectSerial()));

[el.simM1, el.simM2].forEach((btn, i) => btn.addEventListener('click', () => {
  const on = btn.getAttribute('aria-pressed') !== 'true';
  btn.setAttribute('aria-pressed', on); setRawMetal(i, on);
}));

/* ---------- decision logic ---------- */
function weaponVerified() {
  const people = state.detections.filter((d) => d.label === CONFIG.personClass);
  const weapons = state.detections.filter((d) => d.weapon);
  if (!CONFIG.requireInside) return weapons.length > 0;
  return weapons.some((g) => {
    const cx = (g.x1 + g.x2) / 2, cy = (g.y1 + g.y2) / 2;
    return people.some((p) => cx >= p.x1 && cx <= p.x2 && cy >= p.y1 && cy <= p.y2);
  });
}
function evaluate() {
  if (!state.running) return;
  if (performance.now() - state.detTime > 800) state.detections = [];
  const gun = weaponVerified(), m1 = metalActive(0), m2 = CONFIG.m2Enabled && metalActive(1), metal = m1 || m2;
  const level = gun && metal ? 'high' : gun || metal ? 'secondary' : 'clear';

  setEvidence(gun, m1, m2);
  setStatus(level, gun, metal);

  const red = CONFIG.ledRedMode === 'metal' ? metal || level === 'high' : level === 'high';
  const amber = !red && level === 'secondary', green = level === 'clear';
  const siren = CONFIG.sirenMode === 'high' ? level === 'high' : CONFIG.sirenMode === 'red' ? red : false;
  setLeds(red, amber, green);
  setSiren(siren);
  sendLedCommand(red, amber, green, siren);

  const key = level + gun + metal;
  if (key !== state.lastKey) {
    if (level === 'high' && !state.lastKey.startsWith('high')) sendSms();
    if (level !== 'high') el.smsNote.textContent = '';
    state.lastKey = key; logEvent(level, gun, metal);
  }
}
const TEXT = {
  clear: ['CLEAR', 'No weapon or metal detected.', 'status-clear'],
  secondary: ['SECONDARY INSPECTION', '', 'status-secondary'],
  high: ['HIGH ALERT', 'Weapon verified on person and metal detected.', 'status-high'],
};
function setStatus(level, gun, metal) {
  const [t, d, cls] = TEXT[level];
  el.statusText.textContent = t;
  el.statusDesc.textContent = level !== 'secondary' ? d
    : gun ? 'Weapon seen but no metal signal. Inspect manually.' : 'Metal detected but no weapon seen. Inspect manually.';
  el.statusCard.className = 'card status ' + cls;
}
function setEvidence(gun, m1, m2) {
  const set = (node, on, onText, offText) => { node.textContent = on ? onText : offText; node.className = 'val ' + (on ? 'val-bad' : 'val-muted'); };
  set(el.evGun, gun, 'Verified', 'Not verified');
  set(el.evM1, m1, 'Detected', 'Not detected');
  set(el.evM2, m2, 'Detected', 'Not detected');
  const people = state.detections.filter((d) => d.label === CONFIG.personClass).length;
  const names = state.detections.filter((d) => d.weapon).map((d) => d.label);
  el.detSummary.title = state.demoReason || ''; el.detSummary.textContent = `YOLOv8${state.demo ? ' (demo: ' + String(state.demoReason || '').slice(0, 90) + ')' : ' ' + Math.round(state.inferMs || 0) + ' ms'}: ${people} person, ${names.length} weapon${names.length ? ' (' + [...new Set(names)].join(', ') + ')' : ''}`;
}
function setLeds(r, a, g) {
  [[el.ledR, el.ledRt, r, 'Red'], [el.ledA, el.ledAt, a, 'Amber'], [el.ledG, el.ledGt, g, 'Green']].forEach(([led, txt, on, name]) => {
    led.classList.toggle('on', on); txt.textContent = `${name} ${on ? 'on' : 'off'}`;
    txt.parentElement.classList.toggle('is-on', on);
  });
}
function sendLedCommand(r, a, g, siren) {
  const cmd = `LED R=${+r} A=${+a} G=${+g} SIREN=${+siren}\n`;
  if (cmd === state.lastLedCmd || !state.serial.writer) return;
  state.lastLedCmd = cmd;
  state.serial.writer.write(new TextEncoder().encode(cmd)).catch(() => {});
}

/* ---------- siren (Web Audio) ---------- */
let audio = null, sirenOn = false, sirenTimer = null;
function setSiren(on) {
  if (on === sirenOn) return;
  sirenOn = on;
  el.sirenState.textContent = on ? 'Sounding' : 'Silent';
  el.sirenState.className = on ? 'sounding' : '';
  if (!audio) return;
  audio.gain.gain.value = on ? CONFIG.sirenVolume : 0;
  clearInterval(sirenTimer);
  if (on) { let hi = false; sirenTimer = setInterval(() => { audio.osc.frequency.value = (hi = !hi) ? 950 : 700; }, 400); }
}
function initAudio() {
  if (audio) return;
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const osc = ctx.createOscillator(), gain = ctx.createGain();
  osc.type = 'square'; osc.frequency.value = 800; gain.gain.value = 0;
  osc.connect(gain); gain.connect(ctx.destination); osc.start();
  audio = { ctx, osc, gain };
}

/* ---------- SMS (needs your own backend) ---------- */
async function sendSms() {
  if (!CONFIG.smsEndpoint) { el.smsNote.textContent = 'SMS not configured'; return; }
  try {
    const r = await fetch(CONFIG.smsEndpoint, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: CONFIG.smsMessage, time: new Date().toISOString() }),
    });
    el.smsNote.textContent = r.ok ? 'SMS sent to Security Staff' : 'SMS failed';
  } catch (e) { el.smsNote.textContent = 'SMS failed'; }
}

/* ---------- events + report ---------- */
function logEvent(level, gun, metal) {
  const ev = { time: hms(), level, gun, metal, iso: new Date().toISOString() };
  state.events.unshift(ev);
  const cls = { high: 's-high', secondary: 's-sec', clear: 's-clear' }[level];
  const row = `<tr><td>${ev.time}</td><td class="${cls}">${TEXT[level][0]}</td><td>${gun ? 'Yes' : 'No'}</td><td>${metal ? 'Yes' : 'No'}</td></tr>`;
  const empty = el.eventRows.querySelector('.empty'); if (empty) empty.remove();
  el.eventRows.insertAdjacentHTML('afterbegin', row);
  while (el.eventRows.rows.length > CONFIG.maxRows) el.eventRows.deleteRow(-1);
}
el.btnReport.addEventListener('click', () => {
  if (!state.events.length) return;
  const rows = ['Timestamp,Status,Weapon,Metal',
    ...state.events.map((e) => `${e.iso},${TEXT[e.level][0]},${e.gun ? 'Yes' : 'No'},${e.metal ? 'Yes' : 'No'}`)];
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = `surveillance-report-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click(); URL.revokeObjectURL(a.href);
});

/* ---------- start / stop ---------- */
async function detectLoop() {
  if (!state.running || state.busy) return;
  state.busy = true;
  try { const t0 = performance.now(); state.detections = await detect(); state.detTime = performance.now(); state.inferMs = state.detTime - t0; }
  catch (e) { console.warn('Detection error', e); }
  state.busy = false;
}
async function start() {
  if (state.running) return;
  initAudio(); if (audio.ctx.state === 'suspended') audio.ctx.resume();
  el.btnStart.disabled = true;
  el.feedMsg.classList.remove('hide'); el.feedMsg.textContent = 'Starting camera and loading model…';
  try {
    await openCamera();
    await loadModel();
  } catch (e) { showFeedError(e); el.btnStart.disabled = false; return; }
  if (state.demo) {
    el.feedMsg.classList.remove('hide');
    el.feedMsg.textContent = 'MODEL NOT LOADED (' + state.demoReason + '). Showing fake demo boxes. Check models/yolov8-weapons.onnx and the onnxruntime script in index.html.';
    setTimeout(() => el.feedMsg.classList.add('hide'), 15000);
  }
  state.running = true; state.lastKey = '';
  el.sysState.textContent = 'System running'; el.sysState.classList.add('on');
  state.detTimer = setInterval(detectLoop, CONFIG.detectEveryMs);
  state.evalTimer = setInterval(evaluate, 100);
  el.btnStart.disabled = false;
}
function stop() {
  if (!state.running) return;
  state.running = false;
  clearInterval(state.detTimer); clearInterval(state.evalTimer);
  closeCamera(); state.detections = [];
  setSiren(false); setLeds(false, false, false); sendLedCommand(false, false, false, false);
  setEvidence(false, false, false); setStatus('clear', false, false);
  el.statusDesc.textContent = 'System stopped.'; el.smsNote.textContent = '';
  el.sysState.textContent = 'System stopped'; el.sysState.classList.remove('on');
  el.feedMsg.classList.remove('hide'); el.feedMsg.textContent = 'Press Start to open the camera';
  el.detSummary.textContent = 'YOLOv8: idle';
}
el.btnStart.addEventListener('click', start);
el.btnStop.addEventListener('click', stop);
listCameras();

/* ---------- settings panel ---------- */
const FIELDS = {   // form element id -> [CONFIG key, type]
  setCamRes: ['camRes', 'text'], setGray: ['grayscale', 'bool'], setMirror: ['mirror', 'bool'],
  setModelUrl: ['modelUrl', 'text'], setClasses: ['classes', 'list'],
  setPersonClass: ['personClass', 'text'], setGunClass: ['gunClasses', 'list'],   // comma-separated weapon classes
  setInputSize: ['inputSize', 'num'], setDetMs: ['detectEveryMs', 'num'], setRequireInside: ['requireInside', 'bool'],
  setBaud: ['baudRate', 'num'], setM2: ['m2Enabled', 'bool'],
  setRedMode: ['ledRedMode', 'text'], setSirenMode: ['sirenMode', 'text'], setVolume: ['sirenVolume', 'num'],
  setSmsUrl: ['smsEndpoint', 'text'], setSmsMsg: ['smsMessage', 'text'], setMaxRows: ['maxRows', 'num'],
};
const dlg = $('settingsDlg');
function fillForm(src = CONFIG) {
  for (const [id, [key, type]] of Object.entries(FIELDS)) {
    const n = $(id); if (!n) continue;
    if (type === 'bool') n.checked = !!src[key];
    else n.value = type === 'list' ? src[key].join(', ') : src[key];
  }
}
function readForm() {
  const out = { v: DEFAULTS.v };
  for (const [id, [key, type]] of Object.entries(FIELDS)) {
    const n = $(id); if (!n) continue;
    if (type === 'bool') out[key] = n.checked;
    else if (type === 'num') out[key] = Number.isFinite(Number(n.value)) && n.value !== '' ? Number(n.value) : DEFAULTS[key];
    else if (type === 'list') out[key] = n.value.split(',').map((x) => x.trim()).filter(Boolean);
    else out[key] = n.value.trim();
  }
  if (!out.classes.length) out.classes = DEFAULTS.classes;
  if (!out.gunClasses.length) out.gunClasses = DEFAULTS.gunClasses;
  return out;
}
async function applySettings(prev = {}) {
  prep.width = prep.height = CONFIG.inputSize;
  $('feed').classList.toggle('color', !CONFIG.grayscale);
  applyLook();
  el.evM2.parentElement.hidden = !CONFIG.m2Enabled; el.simM2.hidden = !CONFIG.m2Enabled;
  if (audio && sirenOn) audio.gain.gain.value = CONFIG.sirenVolume;
  const modelChanged = state.modelFileChanged || prev.modelUrl !== CONFIG.modelUrl || prev.inputSize !== CONFIG.inputSize;
  if (modelChanged && prev.modelUrl !== undefined) {
    state.session = null; state.demo = false; state.modelFileChanged = false;
    if (state.running) await loadModel();
  }
  if (state.running) {
    clearInterval(state.detTimer); state.detTimer = setInterval(detectLoop, CONFIG.detectEveryMs);
    if (prev.camRes && prev.camRes !== CONFIG.camRes) { try { await openCamera(); } catch (e) { showFeedError(e); } }
  }
}
$('btnSettings').addEventListener('click', () => { fillForm(); dlg.showModal(); });
$('btnSetCancel').addEventListener('click', () => dlg.close());
$('setModelFile').addEventListener('change', (e) => {
  const f = e.target.files[0]; if (!f) return;
  state.modelOverride = URL.createObjectURL(f); state.modelFileChanged = true;
});
$('settingsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const prev = { ...CONFIG };
  Object.assign(CONFIG, readForm());
  try { localStorage.setItem('settings', JSON.stringify(CONFIG)); } catch (err) {}
  dlg.close();
  await applySettings(prev);
});
$('btnSetReset').addEventListener('click', () => fillForm(DEFAULTS));
applySettings();
