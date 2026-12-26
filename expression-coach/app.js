// 표정 거울: 등록한 표정과 지금 얼굴을 비교해 맞으면 알려준다.
// 얼굴 분석은 MediaPipe Face Landmarker가 내는 52개 블렌드셰이프(근육 움직임 수치)를 쓴다.
import { FaceLandmarker, FilesetResolver } from './vendor/vision_bundle.mjs';

const KEY = 'expression-mirror-v1';
const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------- 저장 ----------
const store = {
  neutral: null,        // 무표정 벡터
  expressions: [],      // {id, name, vec, thumb}
  activeId: null,
  threshold: 0.7,
  hold: 0.6,
  sound: true,
  vibrate: true,
  hint: false,
};
try {
  Object.assign(store, JSON.parse(localStorage.getItem(KEY) || '{}'));
} catch { /* 저장소를 못 쓰면 이번 방문 동안만 유지 */ }
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(store)); } catch { /* 무시 */ }
}
const activeExpr = () => store.expressions.find((e) => e.id === store.activeId) || null;

// ---------- 비교 ----------
let weights = null; // 블렌드셰이프별 가중치
function weightFor(name) {
  if (name === '_neutral' || name.startsWith('eyeLook')) return 0; // 시선 방향은 표정이 아님
  if (name.startsWith('eyeBlink')) return 0.35;                    // 깜빡임에 덜 흔들리게
  return 1;
}
// 0 = 무표정과 같음, 1 = 등록한 표정과 같음
function similarity(cur, target, neutral) {
  let d = 0, r = 0;
  for (let i = 0; i < cur.length; i++) {
    const w = weights[i];
    const a = cur[i] - target[i];
    const b = target[i] - (neutral ? neutral[i] : 0);
    d += w * a * a;
    r += w * b * b;
  }
  const ref = Math.max(Math.sqrt(r), 0.35); // 무표정과 거의 같은 표정이 잡음에 흔들리지 않게
  return clamp(1 - Math.sqrt(d) / ref, 0, 1);
}

// ---------- 상태 ----------
const video = $('video');
const mirror = $('mirror');
let landmarker = null;
let running = false;
let mode = 'mirror';
let smooth = null;          // 부드럽게 한 일치도
let aboveSince = null;      // 기준을 넘기 시작한 시각
let belowSince = null;
let episode = null;         // 진행 중인 일치 구간 {start, peak}
let collecting = null;      // 등록용 프레임 수집
let lastFaceAt = 0;
const blind = { hits: 0, last: null, best: null };
let session = null;         // 관찰 기록
let lastSampleAt = 0;
let audioCtx = null;
let wakeLock = null;

function setStatus(state, text) {
  $('status').dataset.state = state;
  $('statusText').textContent = text;
}

// ---------- 카메라와 모델 ----------
async function loadModel() {
  const files = await FilesetResolver.forVisionTasks('./vendor/wasm');
  const make = (delegate) => FaceLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetPath: './vendor/face_landmarker.task', delegate },
    runningMode: 'VIDEO',
    numFaces: 1,
    outputFaceBlendshapes: true,
  });
  try { return await make('GPU'); } catch { return await make('CPU'); }
}

async function start() {
  const btn = $('startBtn');
  btn.disabled = true;
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); } catch { /* 소리 없이 진행 */ }
  let stream;
  try {
    btn.textContent = '카메라 여는 중';
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
      audio: false,
    });
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '카메라 켜기';
    const denied = err && err.name === 'NotAllowedError';
    setStatus('error', denied
      ? '카메라 권한이 없습니다. 허용한 뒤 다시 누르거나, 휴대폰이라면 Claude 앱 대신 브라우저에서 여세요.'
      : '이 기기에서 카메라를 찾지 못했습니다.');
    return;
  }
  video.srcObject = stream;
  await video.play().catch(() => {});
  try {
    btn.textContent = '얼굴 인식 준비 중';
    setStatus('off', '얼굴 인식 모델을 불러오는 중 (처음 한 번은 몇 초 걸립니다)');
    landmarker = landmarker || await loadModel();
  } catch (err) {
    stream.getTracks().forEach((t) => t.stop());
    btn.disabled = false;
    btn.textContent = '카메라 켜기';
    setStatus('error', '얼굴 인식 모델을 불러오지 못했습니다. 새로고침 후 다시 시도하세요.');
    console.error(err);
    return;
  }
  btn.hidden = true;
  running = true;
  keepAwake();
  refreshUI();
  requestAnimationFrame(tick);
}

async function keepAwake() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 지원하지 않으면 넘어감 */ }
}
document.addEventListener('visibilitychange', () => {
  if (running && document.visibilityState === 'visible') keepAwake();
});

// ---------- 프레임 처리 ----------
let lastTick = 0;
let lastVideoTime = -1;
function tick(now) {
  if (!running) return;
  requestAnimationFrame(tick);
  if (now - lastTick < 50 || video.readyState < 2 || video.currentTime === lastVideoTime) return;
  lastTick = now;
  lastVideoTime = video.currentTime;

  let res;
  try { res = landmarker.detectForVideo(video, now); } catch (err) { console.error(err); return; }
  const cats = res.faceBlendshapes && res.faceBlendshapes[0] && res.faceBlendshapes[0].categories;
  if (!cats) { onNoFace(now); return; }
  if (!weights) weights = cats.map((c) => weightFor(c.categoryName));
  const vec = cats.map((c) => c.score);
  lastFaceAt = now;
  setStatus('live', '얼굴 추적 중');

  if (collecting) {
    collecting.frames.push(vec);
    if (collecting.frames.length >= collecting.need) finishCollect();
  }

  const target = activeExpr();
  if (!target || target.vec.length !== vec.length) { smooth = null; render(null); return; }
  const raw = similarity(vec, target.vec, store.neutral && store.neutral.length === vec.length ? store.neutral : null);
  smooth = smooth == null ? raw : smooth + 0.4 * (raw - smooth);
  judge(now, smooth);
  sample(now, smooth);
  render(smooth);
}

function onNoFace(now) {
  if (now - lastFaceAt > 600) {
    setStatus('noface', '얼굴이 보이지 않습니다');
    smooth = null;
    if (episode) endEpisode(now);
    aboveSince = null;
    sample(now, null);
    render(null);
  }
}

// 기준을 hold초 넘기면 일치 시작, 기준보다 8%p 아래로 0.3초 내려가면 끝
function judge(now, s) {
  const thr = store.threshold;
  if (!episode) {
    if (s >= thr) {
      aboveSince = aboveSince ?? now;
      if (now - aboveSince >= store.hold * 1000) beginEpisode(now, s);
    } else {
      aboveSince = null;
    }
    return;
  }
  episode.peak = Math.max(episode.peak, s);
  if (s < thr - 0.08) {
    belowSince = belowSince ?? now;
    if (now - belowSince >= 300) endEpisode(belowSince);
  } else {
    belowSince = null;
  }
}

function beginEpisode(now, s) {
  episode = { start: aboveSince, peak: s, thumb: null };
  belowSince = null;
  mirror.dataset.hit = 'true';
  if (mode === 'observe') {
    if (session) episode.thumb = snapshot(120);
  } else {
    signal();
    if (mode === 'blind') { blind.hits++; renderBlind(); }
  }
  refreshFog();
}

function endEpisode(now) {
  const dur = (now - episode.start) / 1000;
  if (mode === 'blind') {
    blind.last = dur;
    blind.best = Math.max(blind.best || 0, dur);
    renderBlind();
  }
  if (session) session.episodes.push({ at: episode.start - session.start, dur, peak: episode.peak, thumb: episode.thumb });
  episode = null;
  aboveSince = null;
  belowSince = null;
  mirror.dataset.hit = 'false';
  refreshFog();
}

function signal() {
  if (store.vibrate) { try { navigator.vibrate?.([70, 50, 70]); } catch { /* 무시 */ } }
  if (!store.sound || !audioCtx) return;
  try {
    const t = audioCtx.currentTime;
    [[880, 0], [1320, 0.13]].forEach(([freq, at]) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, t + at);
      g.gain.exponentialRampToValueAtTime(0.25, t + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.3);
      o.connect(g).connect(audioCtx.destination);
      o.start(t + at);
      o.stop(t + at + 0.32);
    });
  } catch { /* 무시 */ }
}

// ---------- 등록 ----------
function snapshot(width) {
  const c = document.createElement('canvas');
  const vw = video.videoWidth || 640, vh = video.videoHeight || 480;
  const side = Math.min(vw, vh * 0.75);           // 3:4로 가운데를 잘라냄
  c.width = width;
  c.height = Math.round(width * 4 / 3);
  const g = c.getContext('2d');
  g.translate(width, 0);
  g.scale(-1, 1);
  g.drawImage(video, (vw - side) / 2, (vh - side * 4 / 3) / 2, side, side * 4 / 3, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.7);
}

function capture() {
  return new Promise((resolve, reject) => {
    const count = $('count');
    let n = 3;
    count.hidden = false;
    count.textContent = n;
    const timer = setInterval(() => {
      n--;
      if (n > 0) { count.textContent = n; return; }
      clearInterval(timer);
      count.textContent = '';
      collecting = { frames: [], need: 15, resolve, reject };
      collecting.timeout = setTimeout(() => {
        collecting = null;
        count.hidden = true;
        reject(new Error('noface'));
      }, 4000);
    }, 1000);
  });
}

function finishCollect() {
  const { frames, resolve, timeout } = collecting;
  clearTimeout(timeout);
  collecting = null;
  $('count').hidden = true;
  const vec = frames[0].map((_, i) => frames.reduce((s, f) => s + f[i], 0) / frames.length);
  resolve({ vec: vec.map((v) => Math.round(v * 1000) / 1000), thumb: snapshot(132) });
}

async function withCapture(fn) {
  $('neutralBtn').disabled = $('registerBtn').disabled = true;
  try {
    fn(await capture());
    save();
  } catch {
    setStatus('noface', '얼굴이 보이지 않아 저장하지 못했습니다. 다시 시도하세요.');
  }
  refreshUI();
}

$('neutralBtn').addEventListener('click', () => withCapture(({ vec }) => { store.neutral = vec; }));
$('registerBtn').addEventListener('click', () => withCapture(({ vec, thumb }) => {
  const name = $('nameInput').value.trim() || `표정 ${store.expressions.length + 1}`;
  const id = Date.now().toString(36);
  store.expressions.push({ id, name, vec, thumb });
  store.activeId = id;
  $('nameInput').value = '';
  smooth = null;
}));

// ---------- 관찰 ----------
function sample(now, s) {
  if (!session || now - lastSampleAt < 500) return;
  lastSampleAt = now;
  session.samples.push(s == null ? -1 : Math.round(s * 100) / 100);
}

$('observeBtn').addEventListener('click', () => {
  if (!session) {
    episode = null; aboveSince = null; belowSince = null; // 시작 전의 일치는 세지 않음
    session = { start: performance.now(), samples: [], episodes: [], threshold: store.threshold };
    $('report').hidden = true;
  } else {
    const now = performance.now();
    if (episode) endEpisode(now);
    session.end = now;
    renderReport(session);
    session = null;
  }
  refreshUI();
});
setInterval(() => {
  if (session) $('observeLive').textContent = `기록 중 · ${clock((performance.now() - session.start) / 1000)}`;
}, 1000);

$('dimBtn').addEventListener('click', () => { $('dim').hidden = false; });
$('dim').addEventListener('click', () => { $('dim').hidden = true; });

function clock(sec) {
  sec = Math.max(0, Math.round(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}:${String(s).padStart(2, '0')}`;
}
const secs = (v) => (v == null ? '–' : `${v.toFixed(1)}초`);

function renderReport(s) {
  $('report').hidden = false;
  $('observeLive').textContent = '';
  $('repTotal').textContent = clock((s.end - s.start) / 1000);
  $('repCount').textContent = `${s.episodes.length}번`;
  $('repIn').textContent = clock(s.episodes.reduce((a, e) => a + e.dur, 0));

  const shots = $('shots');
  shots.replaceChildren();
  s.episodes.filter((e) => e.thumb).slice(-24).forEach((e) => {
    const li = document.createElement('li');
    const img = document.createElement('img');
    img.src = e.thumb;
    img.alt = '표정이 나온 순간';
    const cap = document.createElement('span');
    cap.textContent = `${clock(e.at / 1000)} · ${Math.round(e.peak * 100)}%`;
    li.append(img, cap);
    shots.append(li);
  });
  drawChart(s);
}

function drawChart(s) {
  const c = $('chart');
  const g = c.getContext('2d');
  const css = getComputedStyle(document.documentElement);
  const ink = css.getPropertyValue('--ink').trim();
  const muted = css.getPropertyValue('--muted').trim();
  const sig = css.getPropertyValue('--signal').trim();
  const W = c.width, H = c.height, padL = 52, padR = 10, padT = 14, padB = 30;
  const x = (i) => padL + (i / Math.max(1, s.samples.length - 1)) * (W - padL - padR);
  const y = (v) => padT + (1 - v) * (H - padT - padB);
  g.clearRect(0, 0, W, H);
  g.font = '18px sans-serif';
  g.fillStyle = muted;
  g.textBaseline = 'middle';
  [0, 0.5, 1].forEach((v) => {
    g.fillText(`${v * 100}%`, 2, y(v));
    g.strokeStyle = muted; g.globalAlpha = 0.2; g.lineWidth = 1;
    g.beginPath(); g.moveTo(padL, y(v)); g.lineTo(W - padR, y(v)); g.stroke();
    g.globalAlpha = 1;
  });
  g.textBaseline = 'alphabetic';
  g.fillText('시작', padL, H - 8);
  const endLabel = clock((s.end - s.start) / 1000);
  g.fillText(endLabel, W - padR - g.measureText(endLabel).width, H - 8);

  // 기준선
  g.setLineDash([5, 4]); g.strokeStyle = sig; g.lineWidth = 1.5;
  g.beginPath(); g.moveTo(padL, y(s.threshold)); g.lineTo(W - padR, y(s.threshold)); g.stroke();
  g.setLineDash([]);

  // 일치도 선 (얼굴이 없던 구간은 끊음)
  g.strokeStyle = ink; g.lineWidth = 1.5; g.lineJoin = 'round';
  g.beginPath();
  let pen = false;
  s.samples.forEach((v, i) => {
    if (v < 0) { pen = false; return; }
    if (pen) g.lineTo(x(i), y(v)); else g.moveTo(x(i), y(v));
    pen = true;
  });
  g.stroke();
}

// ---------- 화면 ----------
function render(s) {
  const showGauge = mode === 'mirror' || (mode === 'blind' && store.hint);
  const hit = !!episode && mode !== 'observe';
  const pct = hit ? 100 : (showGauge && s != null ? Math.round(s * 100) : 0);
  $('ringFill').style.strokeDasharray = `${pct} 100`;
  $('ringFill').dataset.empty = String(pct === 0);
  $('scoreNum').textContent = showGauge && s != null ? Math.round(s * 100) : '–';
}

function refreshFog() {
  const fogged = running && mode !== 'mirror';
  mirror.dataset.fog = String(fogged);
  if (mode === 'observe') mirror.dataset.hit = 'false';
  const target = activeExpr();
  let text = '';
  if (!target) text = '거울 탭에서 표정을 먼저 등록하세요';
  else if (mode === 'observe') text = session ? '기록 중' : '관찰 시작을 누르세요';
  else text = episode ? '지금 그 표정입니다' : `「${target.name}」 표정을 지어 보세요`;
  $('fogText').textContent = text;
}

function renderBlind() {
  $('blindHits').textContent = `${blind.hits}번`;
  $('blindLast').textContent = secs(blind.last);
  $('blindBest').textContent = secs(blind.best);
}

function renderFaces() {
  const list = $('faces');
  list.replaceChildren();
  $('facesEmpty').hidden = store.expressions.length > 0;
  store.expressions.forEach((e) => {
    const li = document.createElement('li');
    const on = e.id === store.activeId;
    li.dataset.active = String(on);
    const img = document.createElement('img');
    img.src = e.thumb; img.alt = '';
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = e.name;
    const acts = document.createElement('span');
    acts.className = 'acts';
    const pick = document.createElement('button');
    pick.type = 'button'; pick.className = 'btn small';
    pick.textContent = on ? '연습 중' : '이걸로 연습';
    pick.disabled = on;
    pick.addEventListener('click', () => { store.activeId = e.id; smooth = null; save(); refreshUI(); });
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'btn small';
    del.textContent = '삭제';
    del.addEventListener('click', () => {
      if (del.dataset.armed !== 'true') {       // 두 번 눌러야 지움
        del.dataset.armed = 'true';
        del.textContent = '한 번 더 누르면 삭제';
        setTimeout(() => { del.dataset.armed = 'false'; del.textContent = '삭제'; }, 3000);
        return;
      }
      store.expressions = store.expressions.filter((x) => x.id !== e.id);
      if (store.activeId === e.id) store.activeId = store.expressions[0] ? store.expressions[0].id : null;
      save(); refreshUI();
    });
    acts.append(pick, del);
    li.append(img, name, acts);
    list.append(li);
  });
}

function refreshUI() {
  const target = activeExpr();
  $('neutralBtn').disabled = $('registerBtn').disabled = !running || !!collecting;
  $('neutralPill').textContent = store.neutral ? '저장됨' : '없음';
  $('neutralPill').dataset.on = String(!!store.neutral);
  $('observeBtn').disabled = !running || !target;
  $('observeBtn').textContent = session ? '관찰 끝내고 결과 보기' : '관찰 시작';
  $('dimBtn').disabled = !session;
  $('targetLine').textContent = target ? `「${target.name}」 일치도` : '등록한 표정이 없습니다';
  $('thr').value = Math.round(store.threshold * 100);
  $('thrOut').textContent = `${Math.round(store.threshold * 100)}%`;
  $('hold').value = store.hold;
  $('holdOut').textContent = `${Number(store.hold).toFixed(1)}초`;
  $('soundToggle').checked = store.sound;
  $('vibeToggle').checked = store.vibrate;
  $('hintToggle').checked = store.hint;
  renderFaces();
  renderBlind();
  refreshFog();
  if (!running) render(null);
}

function setMode(next) {
  if (session && next !== 'observe') return; // 관찰 중에는 탭을 바꾸지 않음
  mode = next;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.mode === mode)));
  ['mirror', 'blind', 'observe'].forEach((m) => { $(`panel-${m}`).hidden = m !== mode; });
  if (episode) { episode = null; aboveSince = null; belowSince = null; }
  mirror.dataset.hit = 'false';
  refreshUI();
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
$('startBtn').addEventListener('click', start);
$('thr').addEventListener('input', (e) => { store.threshold = Number(e.target.value) / 100; save(); refreshUI(); });
$('hold').addEventListener('input', (e) => { store.hold = Number(e.target.value); save(); refreshUI(); });
$('soundToggle').addEventListener('change', (e) => { store.sound = e.target.checked; save(); });
$('vibeToggle').addEventListener('change', (e) => { store.vibrate = e.target.checked; save(); });
$('hintToggle').addEventListener('change', (e) => { store.hint = e.target.checked; save(); });
$('blindReset').addEventListener('click', () => { blind.hits = 0; blind.last = blind.best = null; renderBlind(); });

refreshUI();
