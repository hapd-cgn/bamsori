import { SENS, BUCKET, summarize } from './detector.js';
import { Recorder, wav } from './recorder.js';
import * as cloud from './sync.js';
import { parseHealth, matchNights, STAGE_LABEL, dailyMetrics, nightDay, mergeDay } from './health.js';
import { todayKey, evaluate, tips, LEVEL } from './condition.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const FACTORS = [
  ['cpap', '양압기 사용'], ['alcohol', '음주'], ['lateMeal', '늦은 식사'], ['tired', '많이 피곤함'],
  ['nasal', '코막힘·감기'], ['meds', '수면제·감기약'], ['side', '옆으로 누워 잠'], ['exercise', '운동함'], ['caffeine', '오후 카페인'], ['nap', '낮잠'],
];
const MOODS = ['매우 나쁨', '나쁨', '보통', '좋음', '매우 좋음'];
const COLORS = { 1: '#8f9bff', 2: '#ffb35c', 3: '#ff5a5f' };
const scoreColor = s => (s < 10 ? COLORS[1] : s < 40 ? COLORS[2] : COLORS[3]);

/* ---------- 저장소 ---------- */
const db = (() => {
  let p;
  const open = () => (p ??= new Promise((res, rej) => {
    const r = indexedDB.open('bamsori', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('nights', { keyPath: 'id' });
      d.createObjectStore('clips', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const run = async (store, mode, fn) => {
    const d = await open();
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode);
      const q = fn(t.objectStore(store));
      t.oncomplete = () => res(q?.result);
      t.onerror = () => rej(t.error);
    });
  };
  return {
    get: (s, k) => run(s, 'readonly', o => o.get(k)),
    all: s => run(s, 'readonly', o => o.getAll()),
    put: (s, v) => run(s, 'readwrite', o => o.put(v)),
    del: (s, k) => run(s, 'readwrite', o => o.delete(k)),
  };
})();

const ls = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

const visible = async () => (await db.all('nights')).filter(n => !n.deleted && !n.recording).sort((a, b) => b.startedAt - a.startedAt);

/* ---------- 공통 ---------- */
function toast(msg) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.hidden = true), 2600);
}
const pad = n => String(n).padStart(2, '0');
const hm = d => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dayLabel = ms => {
  const d = new Date(ms);
  return `${d.getMonth() + 1}월 ${d.getDate()}일 (${'일월화수목금토'[d.getDay()]})`;
};
const dur = sec => {
  const h = Math.floor(sec / 3600), m = Math.round((sec % 3600) / 60);
  return h ? `${h}시간 ${m}분` : `${m}분`;
};
const download = (name, data, type) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
};

async function touch(n) {
  n.updatedAt = Date.now();
  await db.put('nights', n);
  scheduleSync();
}

/* ---------- 화면 이동 ---------- */
const VIEWS = ['record', 'night', 'history', 'trends', 'setup'];
async function route() {
  const h = location.hash.slice(1) || 'record';
  const v = h.startsWith('night-') ? 'night' : VIEWS.includes(h) ? h : 'record';
  for (const x of VIEWS) $('v-' + x).hidden = x !== v;
  document.querySelectorAll('.tabs a').forEach(a => {
    const on = a.dataset.v === v || (v === 'night' && a.dataset.v === 'history');
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
  if (v === 'night') await renderNight(h.slice(6));
  if (v === 'history') await renderList();
  if (v === 'trends') await renderTrends();
  window.scrollTo(0, 0);
}
addEventListener('hashchange', route);

/* ---------- 녹음 화면 ---------- */
let picked = ls.get('factors', {});
function renderPick() {
  $('factorPick').innerHTML = FACTORS.map(([k, l]) =>
    `<button type="button" class="chip${k === 'cpap' ? ' cpap' : ''}" data-k="${k}" aria-pressed="${!!picked[k]}">${l}</button>`).join('');
}
$('factorPick').addEventListener('click', e => {
  const b = e.target.closest('.chip'); if (!b) return;
  picked[b.dataset.k] = !picked[b.dataset.k];
  ls.set('factors', picked);
  b.setAttribute('aria-pressed', !!picked[b.dataset.k]);
});
$('delay').value = String(ls.get('delay', 1200));
$('delay').addEventListener('change', () => ls.set('delay', +$('delay').value));

// 마이크 확인
$('micTest').addEventListener('click', async () => {
  const m = $('testMeter');
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const ctx = new AudioContext();
    const an = ctx.createAnalyser(); an.fftSize = 2048;
    ctx.createMediaStreamSource(st).connect(an);
    const buf = new Float32Array(an.fftSize);
    m.hidden = false;
    const end = Date.now() + 10000;
    const tick = () => {
      an.getFloatTimeDomainData(buf);
      let s = 0; for (const v of buf) s += v * v;
      const db = 10 * Math.log10(s / buf.length + 1e-12);
      m.querySelector('i').style.width = Math.max(0, Math.min(100, (db + 75) / 65 * 100)) + '%';
      m.querySelector('span').textContent = '소리를 내 보세요 · ' + Math.ceil((end - Date.now()) / 1000) + '초';
      if (Date.now() < end) requestAnimationFrame(tick);
      else { st.getTracks().forEach(t => t.stop()); ctx.close(); m.hidden = true; toast('마이크가 잘 작동합니다'); }
    };
    tick();
  } catch (e) { showStartErr(e); }
});

function showStartErr(e) {
  const p = $('startErr');
  p.hidden = false;
  if (!window.isSecureContext) p.textContent = '마이크는 https 주소에서만 쓸 수 있습니다. 앱을 https로 열어 주세요.';
  else if (e?.name === 'NotAllowedError') p.textContent = '마이크 권한이 거부되었습니다. 브라우저 설정에서 이 사이트의 마이크를 허용해 주세요.';
  else p.textContent = '마이크를 시작하지 못했습니다: ' + (e?.message || e);
}

let rec = null, night = null, timer = null, lock = null, clipJobs = [];

async function getLock() {
  try {
    if ('wakeLock' in navigator) { lock = await navigator.wakeLock.request('screen'); $('lockNote').hidden = true; }
    else $('lockNote').hidden = false;
  } catch { $('lockNote').hidden = false; }
}
document.addEventListener('visibilitychange', () => { if (rec && document.visibilityState === 'visible') getLock(); });

async function startRec() {
  $('startErr').hidden = true;
  const sens = ls.get('sens', 'mid');
  const delaySec = +$('delay').value;
  const now = Date.now();
  night = {
    id: 'n' + now.toString(36), startedAt: now, endedAt: now, durSec: 0, delaySec, sens,
    factors: { ...picked }, clips: [], buckets: [], apneas: [], morning: null, note: '',
    recording: true, updatedAt: now,
  };
  clipJobs = [];
  rec = new Recorder({
    thr: SENS[sens], delaySec,
    onClip: (meta, blob) => {
      night.clips.push(meta);
      clipJobs.push(db.put('clips', { id: meta.id, night: night.id, blob }));
    },
  });
  try { await rec.start(); }
  catch (e) { rec = null; night = null; showStartErr(e); return; }
  await db.put('nights', night);
  ls.set('active', night.id);
  await getLock();
  $('idle').hidden = true; $('running').hidden = false;
  // 웹앱은 밝기·자동 잠금 설정을 바꿀 수 없어, 화면을 검게 덮고 꺼짐 방지를 요청한다
  $('dimMsg').textContent = lock ? '기록 중 · 화면을 누르면 돌아옵니다' : "기록 중 · 자동 잠금을 '안 함'으로 해 주세요 · 화면을 누르면 돌아옵니다";
  $('dimClock').textContent = hm(new Date());
  $('dim').hidden = false;
  let n = 0;
  timer = setInterval(() => {
    const d = rec.det;
    $('clock').textContent = hm(new Date());
    $('dimClock').textContent = hm(new Date());
    $('elapsed').textContent = '기록 중 · ' + dur(d.sec);
    $('liveBar').style.width = Math.max(0, Math.min(100, d.rel / 40 * 100)) + '%';
    $('liveSnore').textContent = d.snores;
    $('liveApnea').textContent = d.apneas.length;
    $('liveClips').textContent = night.clips.length;
    const left = night.delaySec - d.sec;
    $('delayNote').textContent = left > 0 ? `잠드는 시간을 고려해 ${Math.ceil(left / 60)}분 뒤부터 분석합니다` : '';
    if (++n % 120 === 0) saveProgress();
  }, 500);
}

function snapshot() {
  const d = rec.det;
  night.buckets = d.serialize();
  night.apneas = d.apneas.slice();
  night.durSec = Math.round(d.sec);
  night.endedAt = Date.now();
}
const saveProgress = () => { snapshot(); db.put('nights', night); };

async function stopRec() {
  if (!rec) return;
  clearInterval(timer);
  await rec.stop();
  snapshot();
  await Promise.allSettled(clipJobs);
  night.recording = false;
  night.updatedAt = Date.now();
  await db.put('nights', night);
  ls.set('active', null);
  try { await lock?.release(); } catch {}
  lock = null;
  const id = night.id;
  rec = null; night = null;
  $('running').hidden = true; $('idle').hidden = false; $('dim').hidden = true;
  scheduleSync(1000);
  location.hash = 'night-' + id;
}

$('startBtn').addEventListener('click', () => { keepData(); startRec(); });

// 길게 눌러 끝내기(잘못 눌러 끊기는 일을 막는다)
{
  const b = $('stopBtn'), bar = b.querySelector('i');
  let t0 = 0, raf = 0;
  const reset = () => { cancelAnimationFrame(raf); t0 = 0; bar.style.width = '0'; };
  const step = () => {
    const p = (performance.now() - t0) / 1500;
    bar.style.width = Math.min(100, p * 100) + '%';
    if (p >= 1) { reset(); stopRec(); } else raf = requestAnimationFrame(step);
  };
  b.addEventListener('pointerdown', e => { e.preventDefault(); t0 = performance.now(); raf = requestAnimationFrame(step); });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel']) b.addEventListener(ev, reset);
  b.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (!t0) { t0 = performance.now(); raf = requestAnimationFrame(step); } } });
  b.addEventListener('keyup', reset);
  b.addEventListener('contextmenu', e => e.preventDefault());
}

$('dimBtn').addEventListener('click', () => { $('dimClock').textContent = hm(new Date()); $('dim').hidden = false; });
$('dim').addEventListener('click', () => ($('dim').hidden = true));
addEventListener('beforeunload', e => { if (rec) { saveProgress(); e.preventDefault(); e.returnValue = ''; } });

// 지난번에 기록 도중 앱이 닫혔다면, 거기까지 저장된 내용으로 마무리한다
async function recoverActive() {
  const id = ls.get('active', null);
  if (!id) return;
  const n = await db.get('nights', id);
  ls.set('active', null);
  if (!n) return;
  n.recording = false;
  n.cut = true;
  n.updatedAt = Date.now();
  await db.put('nights', n);
}

/* ---------- 하룻밤 결과 ---------- */
// 녹음을 들을 때 소리를 키운다. 가장 큰 부분(튀는 소리 0.2%는 빼고)이 충분히 크게 들리도록 맞추고,
// 찢어지지 않게 부드럽게 누른다. 저장된 원본은 그대로 둔다.
async function louder(blob) {
  try {
    const buf = await blob.arrayBuffer();
    const v = new DataView(buf);
    if (v.getUint32(0, false) !== 0x52494646 || v.getUint16(34, true) !== 16) return blob;
    const rate = v.getUint32(24, true);
    const pcm = new Int16Array(buf, 44, (buf.byteLength - 44) >> 1);
    const hist = new Uint32Array(1024);
    for (let i = 0; i < pcm.length; i++) hist[Math.abs(pcm[i]) >> 5]++;
    let left = Math.ceil(pcm.length * 0.002), b = 1023;
    while (b > 0 && (left -= hist[b]) > 0) b--;
    const peak = Math.max((b + 1) * 32, 64);
    const gain = Math.min(0.9 * 32767 / peak, 40);
    if (gain <= 1.2) return blob;
    const out = new Int16Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) out[i] = Math.tanh(pcm[i] / 32767 * gain) * 32000;
    return wav(out, rate);
  } catch { return blob; }
}

let player = null, tlObs = null;

async function renderNight(id) {
  const box = $('v-night');
  const n = await db.get('nights', id);
  if (!n || n.deleted) { box.innerHTML = '<a class="back" href="#history">← 기록</a><p class="empty">기록을 찾을 수 없습니다.</p>'; return; }
  const s = summarize(n);
  const lost = (n.endedAt - n.startedAt) / 1000 > n.durSec * 1.1 + 120;
  const pq = s.snoreMin ? s.q / s.snoreMin * 100 : 0, pl = s.snoreMin ? s.l / s.snoreMin * 100 : 0, pe = s.snoreMin ? s.e / s.snoreMin * 100 : 0;
  const start = new Date(n.startedAt), end = new Date(n.endedAt);

  box.innerHTML = `
    <a class="back" href="#history">← 기록</a>
    <h2>${dayLabel(n.startedAt)}</h2>
    <p class="muted">${hm(start)} – ${hm(end)} · 분석 ${dur(Math.max(0, n.durSec - n.delaySec))}${n.factors?.cpap ? ' · <span class="badge">양압기 사용</span>' : ''}</p>
    ${lost || n.cut ? '<p class="warn">기록 중 화면이 꺼지거나 앱이 가려져 일부 시간이 빠졌을 수 있습니다.</p>' : ''}
    <div class="scorehead">
      <div class="ring" style="--c:${scoreColor(s.score)};--p:${Math.min(100, s.score)}"><div><b>${s.score}</b><span>코골이 점수</span></div></div>
      <div class="facts">
        <div><b>${Math.round(s.snoreMin)}분</b><span>코골이 시간 (${Math.round(s.pct)}%)</span></div>
        <div class="ap"><b>${s.ap}회</b><span>호흡 멈춤 의심</span></div>
        <div><b>${s.apH.toFixed(1)}회</b><span>시간당 멈춤 의심</span></div>
        <div><b>${s.apMax ? Math.round(s.apMax) + '초' : '–'}</b><span>가장 긴 멈춤 의심</span></div>
      </div>
    </div>
    <div class="split" aria-label="코골이 강도 비율">
      <i style="width:${pq}%;background:${COLORS[1]}"></i><i style="width:${pl}%;background:${COLORS[2]}"></i><i style="width:${pe}%;background:${COLORS[3]}"></i>
    </div>
    <div class="keys">
      <span style="--k:${COLORS[1]}">조용함 ${Math.round(s.q)}분</span>
      <span style="--k:${COLORS[2]}">큼 ${Math.round(s.l)}분</span>
      <span style="--k:${COLORS[3]}">매우 큼 ${Math.round(s.e)}분</span>
    </div>
    ${s.apH >= 5 ? '<p class="muted">시간당 5회 이상으로 추정되었습니다. 소리만으로 낸 추정치라 실제와 다를 수 있습니다. 이런 밤이 반복되면 담당 의사에게 이 기록을 보여 주고 상담해 보세요.</p>' : ''}

    <h3>밤 전체 소리</h3>
    <canvas id="tl" class="chart" role="img" aria-label="시간대별 소리 크기와 코골이, 호흡 멈춤 의심 위치"></canvas>
    <div class="keys"><span style="--k:#3a3f6b">기타 소리</span><span style="--k:${COLORS[1]}">조용한 코골이</span><span style="--k:${COLORS[2]}">큰 코골이</span><span style="--k:${COLORS[3]}">매우 큰 코골이</span><span style="--k:var(--apnea)">호흡 멈춤 의심</span></div>

    ${healthHtml(n)}
    ${dayHtml(n)}

    <h3>녹음 다시 듣기 <span class="muted">(${n.clips.length})</span></h3>
    ${n.clips.length ? `<ul class="clips">${n.clips.slice().sort((a, b) => a.t - b.t).map(c => `
      <li><span class="tag ${c.kind}">${c.kind === 'apnea' ? '멈춤 의심' : '코골이'}</span>
      <span>${hm(new Date(n.startedAt + c.t * 1000))} · ${Math.round(c.dur)}초${c.gap ? ` <span class="muted">(조용 ${Math.round(c.gap)}초)</span>` : ''}</span>
      <button type="button" data-clip="${esc(c.id)}">재생</button></li>`).join('')}</ul>`
      : '<p class="muted">저장된 녹음이 없습니다.</p>'}

    <h3>그날 밤 요인</h3>
    <div class="chips small" id="nf">${FACTORS.map(([k, l]) => `<button type="button" class="chip${k === 'cpap' ? ' cpap' : ''}" data-k="${k}" aria-pressed="${!!n.factors?.[k]}">${l}</button>`).join('')}</div>

    <h3>아침 컨디션</h3>
    <div class="rate" id="mood">${MOODS.map((m, i) => `<button type="button" data-v="${i + 1}" aria-pressed="${n.morning === i + 1}">${m}</button>`).join('')}</div>

    <h3>메모</h3>
    <textarea id="memo" rows="3" placeholder="예: 새벽에 두 번 깸, 입이 마름">${esc(n.note)}</textarea>

    <div class="row2"><button type="button" id="delNight" class="danger">이 기록 삭제</button></div>
  `;

  drawTimeline($('tl'), n);
  tlObs?.disconnect();
  const cv = $('tl');
  const hk = $('hk');
  if (hk) drawHealth(hk, n);
  tlObs = new ResizeObserver(() => { drawTimeline(cv, n); if (hk) drawHealth(hk, n); });
  tlObs.observe(cv);

  box.querySelector('.clips')?.addEventListener('click', async e => {
    const b = e.target.closest('[data-clip]'); if (!b) return;
    if (player && player.btn === b && !player.a.paused) { player.a.pause(); return; }
    if (player) { player.a.pause(); player.btn.textContent = '재생'; }
    try {
      const row = await db.get('clips', b.dataset.clip);
      let src;
      if (row?.blob) src = URL.createObjectURL(await louder(row.blob));
      else if (cloud.ready() && cloud.user()) src = await cloud.clipUrl(b.dataset.clip);
      else { toast('이 기기에 녹음 파일이 없습니다. 로그인하면 클라우드에서 들을 수 있습니다.'); return; }
      const a = new Audio(src);
      player = { a, btn: b };
      a.onplay = () => (b.textContent = '멈춤');
      a.onpause = a.onended = () => (b.textContent = '재생');
      await a.play();
    } catch (err) { toast('재생하지 못했습니다'); }
  });

  $('nf').addEventListener('click', async e => {
    const b = e.target.closest('.chip'); if (!b) return;
    n.factors = n.factors || {};
    n.factors[b.dataset.k] = !n.factors[b.dataset.k];
    b.setAttribute('aria-pressed', n.factors[b.dataset.k]);
    await touch(n);
  });
  $('mood').addEventListener('click', async e => {
    const b = e.target.closest('button'); if (!b) return;
    n.morning = n.morning === +b.dataset.v ? null : +b.dataset.v;
    $('mood').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', +x.dataset.v === n.morning));
    await touch(n);
  });
  let mt;
  $('memo').addEventListener('input', () => {
    clearTimeout(mt);
    mt = setTimeout(() => { n.note = $('memo').value; touch(n); }, 600);
  });
  $('delNight').addEventListener('click', async e => {
    const b = e.currentTarget;
    if (!b.dataset.sure) { b.dataset.sure = 1; b.textContent = '한 번 더 누르면 삭제됩니다'; return; }
    for (const c of n.clips) await db.del('clips', c.id);
    n.deleted = true;
    await touch(n);
    toast('삭제했습니다');
    location.hash = 'history';
  });
}

const STAGE_COLOR = { awake: '#f1f1fb', rem: '#5cd6c8', core: '#8f9bff', asleep: '#8f9bff', deep: '#5a4fd1' };
const STAGE_ROW = { awake: 0, rem: 1, core: 2, asleep: 2, deep: 3 };
const mm = m => (m >= 60 ? `${Math.floor(m / 60)}시간 ${m % 60}분` : `${m}분`);

const DAY_ITEMS = [
  ['steps', '걸음 수', v => v.toLocaleString('ko-KR') + '보'],
  ['exMin', '운동 시간', v => v + '분'],
  ['daylight', '일광 노출', v => v + '분'],
  ['rhr', '안정 시 심박수', v => v + '회/분'],
  ['hrv', '심박 변이(HRV)', v => v + 'ms'],
  ['weight', '체중', v => v + 'kg'],
];

function dayHtml(n) {
  const d = n.day;
  if (!d) return '';
  const items = DAY_ITEMS.filter(([k]) => d[k] != null).map(([k, l, f]) => `<div><b>${esc(f(d[k]))}</b><span>${l}</span></div>`).join('');
  const ecg = (d.ecg || []).map(([t, c]) => `<li>${hm(new Date(t))} · ${esc(c)}</li>`).join('');
  return `
    <h3>그날 낮</h3>
    ${items ? `<div class="facts">${items}</div>` : ''}
    ${ecg ? `<p class="muted" style="margin-top:12px">심전도 기록 (애플워치 판정 그대로)</p><ul class="ecg">${ecg}</ul>` : ''}`;
}

function healthHtml(n) {
  const h = n.health;
  if (!h) return '';
  const f = (label, val) => `<div><b>${val}</b><span>${label}</span></div>`;
  const items = [
    f('실제 수면', mm(h.asleep)),
    f('깨어 있던 시간', mm(h.awake)),
    h.deep || h.rem || h.core ? f('깊은 수면', mm(h.deep)) : '',
    h.deep || h.rem || h.core ? f('렘수면', mm(h.rem)) : '',
    h.spo2 ? f('혈중 산소 평균', h.spo2.avg + '%') : '',
    h.spo2 ? `<div class="${h.spo2.min < 90 ? 'ap' : ''}"><b>${h.spo2.min}%</b><span>혈중 산소 최저${h.spo2.low ? ` (90% 미만 ${h.spo2.low}회)` : ''}</span></div>` : '',
    h.resp !== null ? f('호흡수 (회/분)', h.resp) : '',
    h.hr ? f('수면 중 심박 평균', h.hr.avg) : '',
    h.bd !== null ? f('호흡 방해', h.bd) : '',
  ].join('');
  return `
    <h3>애플 건강 데이터</h3>
    <div class="facts">${items}</div>
    <canvas id="hk" class="chart hk" role="img" aria-label="수면 단계와 혈중 산소"></canvas>
    <div class="keys"><span style="--k:${STAGE_COLOR.awake}">깸</span><span style="--k:${STAGE_COLOR.rem}">렘</span><span style="--k:${STAGE_COLOR.core}">코어</span><span style="--k:${STAGE_COLOR.deep}">깊은 수면</span>${h.spo2 ? '<span style="--k:#cfd3ff">혈중 산소</span><span style="--k:#ff5a5f">90% 미만</span>' : ''}<span style="--k:var(--apnea)">호흡 멈춤 의심</span></div>
    <p class="muted">애플 건강의 측정값입니다. 위의 소리 그래프와 같은 시간축입니다.</p>`;
}

function drawHealth(cv, n) {
  const h = n.health, w = cv.clientWidth, H = cv.clientHeight;
  if (!w || !h) return;
  const dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = H * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, H);
  const total = Math.max(n.durSec, 60);
  const x = ms => Math.max(0, Math.min(w, ((ms - n.startedAt) / 1000 / total) * w));
  const sp = !!h.spo2;
  const rowH = 12, top = 4, sTop = top + 4 * rowH + 14, sBot = H - 6;
  // 호흡 멈춤 의심 위치
  g.fillStyle = '#e24bff33';
  for (const [s, gap] of n.apneas) g.fillRect(x(n.startedAt + s * 1000), 0, Math.max(2, x(n.startedAt + (s + gap) * 1000) - x(n.startedAt + s * 1000)), H);
  // 수면 단계
  for (const [s, e, st] of h.runs) {
    if (!(st in STAGE_ROW)) continue;
    const a = x(s), b = x(e);
    if (b <= a) continue;
    g.fillStyle = STAGE_COLOR[st];
    g.fillRect(a, top + STAGE_ROW[st] * rowH, Math.max(1, b - a), rowH - 2);
  }
  if (!sp) return;
  // 혈중 산소 85~100%
  const y = v => sBot - ((Math.max(85, Math.min(100, v)) - 85) / 15) * (sBot - sTop);
  g.fillStyle = '#2a2e52';
  g.fillRect(0, y(90), w, 1);
  g.fillStyle = '#a4a9cf'; g.font = '11px "Pretendard Variable", sans-serif';
  g.fillText('90%', 2, y(90) - 3);
  for (const [t, v] of h.spo2.pts) {
    if (t < n.startedAt || t > n.endedAt) continue;
    g.fillStyle = v < 90 ? '#ff5a5f' : '#cfd3ff';
    g.beginPath(); g.arc(x(t), y(v), 2.5, 0, 7); g.fill();
  }
}

function drawTimeline(cv, n) {
  const w = cv.clientWidth, h = cv.clientHeight;
  if (!w) return;
  const dpr = devicePixelRatio || 1;
  cv.width = w * dpr; cv.height = h * dpr;
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.clearRect(0, 0, w, h);
  const total = Math.max(n.durSec, 60);
  const top = 18, base = h - 22, H = base - top;
  const x = t => (t / total) * w;
  const bw = Math.max(1, (BUCKET / total) * w - (w > 400 ? 0.5 : 0));
  g.fillStyle = '#2a2e52'; g.fillRect(0, base, w, 1);
  if (n.delaySec) { g.fillStyle = '#ffffff08'; g.fillRect(0, top, x(n.delaySec), H); }
  for (const [i, , mx, k, wsum] of n.buckets) {
    const lv = k >= 2 ? Math.round(wsum / k) : 0;
    g.fillStyle = lv ? COLORS[Math.min(3, lv)] : '#3a3f6b';
    const bh = Math.max(1, Math.min(1, mx / 40) * H);
    g.fillRect(x(i * BUCKET), base - bh, bw, bh);
  }
  g.fillStyle = '#e24bff';
  for (const [s, gap] of n.apneas) {
    g.globalAlpha = 0.25; g.fillRect(x(s), top, Math.max(2, x(gap)), H); g.globalAlpha = 1;
    const cx = x(s);
    g.beginPath(); g.moveTo(cx - 5, 2); g.lineTo(cx + 5, 2); g.lineTo(cx, 12); g.fill();
  }
  // 정시 눈금
  g.fillStyle = '#a4a9cf'; g.font = '12px "Pretendard Variable", sans-serif'; g.textAlign = 'center';
  const st = new Date(n.startedAt);
  const first = new Date(st); first.setMinutes(0, 0, 0); first.setHours(first.getHours() + 1);
  const step = total > 6 * 3600 && w < 420 ? 2 : 1;
  for (let t = first.getTime(), j = 0; (t - n.startedAt) / 1000 < total; t += 3600e3, j++) {
    if (j % step) continue;
    const xx = x((t - n.startedAt) / 1000);
    if (xx < 14 || xx > w - 14) continue;
    g.fillRect(xx, base, 1, 4);
    g.fillText(String(new Date(t).getHours()) + '시', xx, h - 4);
  }
}

/* ---------- 기록 목록 ---------- */
async function renderList() {
  const ns = await visible();
  $('list').innerHTML = ns.length ? ns.map(n => {
    const s = summarize(n);
    return `<a class="night" href="#night-${esc(n.id)}">
      <span class="sc" style="background:${scoreColor(s.score)}">${s.score}</span>
      <span><b>${dayLabel(n.startedAt)}</b><small>코골이 ${Math.round(s.snoreMin)}분 · 분석 ${dur(Math.max(0, n.durSec - n.delaySec))}</small></span>
      <span>${n.factors?.cpap ? '<span class="badge">양압기</span> ' : ''}${s.ap ? `<span class="badge ap">멈춤 ${s.ap}</span>` : ''}</span>
    </a>`;
  }).join('') : '<p class="empty">아직 기록이 없습니다. 오늘 밤 녹음 탭에서 기록을 시작해 보세요.</p>';
}

/* ---------- 애플 건강 가져오기 ---------- */
async function importHealth(text, out = 'hkMsg') {
  const d = parseHealth(text);
  const lines = String(text || '').split(/\r?\n/).filter(l => l.trim());
  const sLine = lines.find(l => /^\s*S\s*\|/i.test(l));
  const counts = `읽은 줄: 수면 ${d.S.length}, 혈중 산소 ${d.O.length}, 호흡수 ${d.R.length}, 심박수 ${d.H.length}, 호흡 방해 ${d.B.length}, `
    + `걸음 ${d.W.length}, 운동 ${d.X.length}, 일광 ${d.L.length}, 체중 ${d.K.length}, 안정 시 심박 ${d.Z.length}, 심박 변이 ${d.V.length}, 심전도 ${d.E.length} (전체 ${lines.length}줄)`;
  const nights = await visible();
  const msg = [];
  const changed = new Set();

  // 수면 데이터: 시간이 겹치는 밤에 붙인다
  if (d.S.length) {
    const { done, missed } = matchNights(d, nights);
    for (const { night, health } of done) { night.health = health; changed.add(night); }
    msg.push(done.length
      ? `${done.map(x => dayLabel(x.night.startedAt)).join(', ')} 기록에 수면 데이터를 붙였습니다.` + (missed.length ? ` 녹음 기록이 없는 밤 ${missed.length}개는 건너뛰었습니다.` : '')
      : '수면 데이터와 시간이 겹치는 녹음 기록이 없습니다.');
  } else if (sLine) msg.push(`수면 줄은 있지만 읽지 못했습니다. 예: "${sLine.slice(0, 80)}"`);
  else msg.push('수면 데이터(S로 시작하는 줄)는 없습니다.');

  // 낮 데이터: 날마다 저장하고, 같은 날 밤 기록에도 붙인다
  const days = dailyMetrics(d);
  let dayHits = 0;
  if (Object.keys(days).length) {
    saveDays(days);
    msg.push(`낮 데이터 ${Object.keys(days).length}일 치를 저장했습니다.`);
    for (const n of nights) {
      const add = days[nightDay(n)];
      if (add) { n.day = mergeDay(n.day, add); dayHits++; changed.add(n); }
    }
    if (dayHits) msg.push(`밤 기록 ${dayHits}개에 그날 낮 데이터를 붙였습니다.`);
  }

  for (const n of changed) await touch(n);

  $(out).textContent = msg.join(' ') + ' ' + counts;
  if (out === 'hkMsg') $('hkPaste').hidden = changed.size > 0 || Object.keys(days).length > 0;
  renderList();
  renderToday();
}

/* ---------- 날마다의 낮 데이터와 '오늘 몸 상태' ---------- */
const loadDays = () => ls.get('days', {});
function saveDays(add) {
  const all = loadDays();
  for (const [k, v] of Object.entries(add)) all[k] = mergeDay(all[k], v);
  const cut = todayKey(Date.now() - 180 * 86400e3);
  for (const k of Object.keys(all)) if (k < cut) delete all[k];
  ls.set('days', all);
}

$('todayBtn').addEventListener('click', async () => {
  $('todayMsg').textContent = '';
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch {}
  if (!text) { $('todayMsg').textContent = '클립보드를 읽지 못했습니다. 단축어를 실행한 뒤 다시 누르거나, 기록 탭의 붙여 넣기 칸을 이용해 주세요.'; return; }
  importHealth(text, 'todayMsg');
});

async function renderToday() {
  autoFactors();
  const days = loadDays();
  const key = todayKey();
  const ev = evaluate(days, key);
  const box = $('todayBody');
  if (!ev) {
    box.innerHTML = `<h3>오늘 몸 상태</h3><p class="muted">오늘 낮 데이터가 아직 없습니다. 자기 전에 단축어 '밤소리 건강'을 실행하고 아래 버튼을 누르세요.</p>`;
    return;
  }
  const { t, b } = ev;
  const row = (label, now, base, fmt, better) => {
    if (now == null) return '';
    const d = base != null ? now - base : null;
    const cls = d == null || Math.abs(d) < 1e-9 ? '' : (better === 'low' ? d > 0 : d < 0) ? 'up' : 'down';
    return `<tr><td>${label}</td><td>${fmt(now)}</td><td class="muted">${base != null ? fmt(base) : '–'}</td><td class="${cls}">${d == null ? '' : (d > 0 ? '+' : '') + fmt(d)}</td></tr>`;
  };
  const n0 = v => Math.round(v).toLocaleString('ko-KR');
  const n1 = v => (Math.round(v * 10) / 10).toString();
  // 내 기록으로 본 지친 날과 아닌 날의 코골이 점수(양압기 안 쓴 밤)
  const nights = (await visible()).filter(n => !n.factors?.cpap && n.durSec - n.delaySec >= 1800);
  const tired = [], ok = [];
  for (const n of nights) {
    const e = evaluate(days, nightDay(n));
    if (e?.level == null) continue;
    (e.level >= 1 ? tired : ok).push(summarize(n).score);
  }
  const mine = tired.length >= 2 && ok.length >= 2
    ? `<p>내 기록: 지친 날 밤의 평균 코골이 점수 <b>${Math.round(avg(tired))}</b> (${tired.length}밤), 그렇지 않은 날 <b>${Math.round(avg(ok))}</b> (${ok.length}밤). 양압기를 쓰지 않은 밤 기준입니다.</p>`
    : '';
  const tp = tips(ev, true);
  box.innerHTML = `
    <h3>오늘 몸 상태 ${ev.level != null ? `<span class="lv lv${ev.level}">${LEVEL[ev.level]}</span>` : ''}</h3>
    ${ev.level == null ? `<p class="muted">평소값을 계산하려면 안정 시 심박수나 심박 변이가 5일 이상 쌓여야 합니다. (지금 ${Math.max(b.rhrN, b.hrvN)}일)</p>` : ''}
    ${ev.signs.length ? `<p>${ev.signs.map(esc).join(', ')}.</p>` : ''}
    <div class="scroll"><table class="ttable"><thead><tr><th>항목</th><th>오늘</th><th>평소</th><th>차이</th></tr></thead><tbody>
      ${row('안정 시 심박수', t.rhr, b.rhr, n0, 'low')}
      ${row('심박 변이(ms)', t.hrv, b.hrv, n1, 'high')}
      ${row('걸음 수', t.steps, b.steps, n0, '')}
      ${row('운동 시간(분)', t.exMin, b.exMin, n0, '')}
    </tbody></table></div>
    ${tp.length ? `<ul class="tips">${tp.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    ${mine}
    ${autoNote}
    <p class="muted">평소값은 최근 4주의 중간값입니다. 이 표시는 이 앱이 정한 기준에 따른 참고용이며 건강 상태를 진단하지 않습니다.</p>`;
}

// 하루 한 번, 건강 데이터로 '운동함'과 '많이 피곤함'을 미리 체크해 둔다(직접 바꿀 수 있다)
let autoNote = '';
function autoFactors() {
  const key = todayKey();
  const ev = evaluate(loadDays(), key);
  if (!ev || ls.get('autoDay', '') === key) return;
  if (ev.t.exMin != null) picked.exercise = ev.t.exMin >= 30;
  if (ev.level != null) picked.tired = ev.level >= 1;
  ls.set('factors', picked);
  ls.set('autoDay', key);
  renderPick();
  autoNote = '<p class="muted">아래 \'운동함\'과 \'많이 피곤함\'은 건강 데이터로 미리 체크해 두었습니다. 다르면 눌러서 바꾸세요.</p>';
}
$('hkBtn').addEventListener('click', async () => {
  $('hkMsg').textContent = '';
  let text = '';
  try { text = await navigator.clipboard.readText(); } catch {}
  if (!text) { $('hkPaste').hidden = false; $('hkMsg').textContent = '클립보드를 읽지 못했습니다. 아래 칸을 길게 눌러 붙여 넣어 주세요.'; return; }
  importHealth(text);
});
$('hkGo').addEventListener('click', () => importHealth($('hkText').value));

/* ---------- 추이 ---------- */
const avg = a => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : null);

// 낮 데이터 값이 그 사람의 중간값 이상인 밤과 미만인 밤의 코골이 점수를 비교한다
function dayCompare(rows) {
  const out = DAY_ITEMS.map(([k, l, f]) => {
    const has = rows.filter(r => r.n.day?.[k] != null);
    if (has.length < 4) return null;
    const vals = has.map(r => r.n.day[k]).sort((a, b) => a - b);
    const mid = vals[Math.floor(vals.length / 2)];
    const hi = has.filter(r => r.n.day[k] >= mid), lo = has.filter(r => r.n.day[k] < mid);
    if (!hi.length || !lo.length) return null;
    const a = avg(hi.map(r => r.s.score)), b = avg(lo.map(r => r.s.score));
    return { l, mid: f(Math.round(mid * 10) / 10), a, b, d: a - b, nh: hi.length, nl: lo.length };
  }).filter(Boolean);
  const body = out.length
    ? `<div class="scroll"><table class="ftable"><thead><tr><th>항목</th><th>기준</th><th>이상인 날</th><th>미만인 날</th><th>차이</th></tr></thead><tbody>
      ${out.map(f => `<tr${f.nh < 3 || f.nl < 3 ? ' class="muted"' : ''}><td>${f.l}</td><td>${esc(f.mid)}</td><td>${f.a.toFixed(0)} <small>(${f.nh})</small></td><td>${f.b.toFixed(0)} <small>(${f.nl})</small></td>
        <td class="${f.d > 0 ? 'up' : 'down'}">${f.d > 0 ? '+' : ''}${f.d.toFixed(0)}</td></tr>`).join('')}
      </tbody></table></div>`
    : '<p class="muted">낮 데이터가 붙은 밤이 4개 이상 모이면 여기에 비교가 나타납니다. 기록 탭에서 애플 건강 데이터를 가져오세요.</p>';
  return `<div class="card">
      <h3>낮 활동과 코골이 점수</h3>
      <p class="muted">양압기를 쓰지 않은 밤끼리, 각 항목이 내 중간값(기준) 이상이었던 날과 미만이었던 날을 비교했습니다. 함께 나타난 경향일 뿐 원인을 뜻하지는 않습니다.</p>
      ${body}
    </div>`;
}

async function renderTrends() {
  const box = $('v-trends');
  const ns = (await visible()).filter(n => n.durSec - n.delaySec >= 1800);
  if (!ns.length) { box.innerHTML = '<h2>추이</h2><p class="empty">30분 이상 기록한 밤이 생기면 여기에 추이가 나타납니다.</p>'; return; }
  const rows = ns.map(n => ({ n, s: summarize(n) }));
  const recent = rows.slice(0, 30).reverse();
  const mx = Math.max(60, ...recent.map(r => r.s.score));
  const cp = rows.filter(r => r.n.factors?.cpap), no = rows.filter(r => !r.n.factors?.cpap);
  const fmt = (v, d = 0) => (v === null ? '–' : v.toFixed(d));
  const side = (list, cls, title) => `<div class="${cls}"><small>${title} · ${list.length}밤</small>
    <b>${fmt(avg(list.map(r => r.s.score)))}</b><small>평균 코골이 점수</small>
    <p>시간당 멈춤 의심 <strong>${fmt(avg(list.map(r => r.s.apH)), 1)}회</strong><br>코골이 비율 <strong>${fmt(avg(list.map(r => r.s.pct)))}%</strong></p></div>`;

  // 요인 비교는 양압기 안 쓴 밤끼리만 한다(양압기 효과가 다른 요인을 가리지 않도록)
  const base = no;
  const ft = FACTORS.filter(([k]) => k !== 'cpap').map(([k, l]) => {
    const y = base.filter(r => r.n.factors?.[k]), n = base.filter(r => !r.n.factors?.[k]);
    if (!y.length || !n.length) return null;
    const a = avg(y.map(r => r.s.score)), b = avg(n.map(r => r.s.score)), d = a - b;
    return { l, a, b, d, ny: y.length, nn: n.length };
  }).filter(Boolean).sort((p, q) => Math.abs(q.d) - Math.abs(p.d));

  box.innerHTML = `
    <h2>추이</h2>
    <div class="card">
      <h3>양압기 쓴 밤과 안 쓴 밤</h3>
      <div class="vs">${side(cp, 'c', '양압기 사용')}${side(no, 'n', '사용 안 함')}</div>
    </div>
    <div class="card">
      <h3>최근 ${recent.length}밤 코골이 점수</h3>
      <div class="bars">${recent.map(r => `<a href="#night-${esc(r.n.id)}" class="${r.n.factors?.cpap ? 'cp' : 'no'}" style="height:${Math.max(1, r.s.score / mx * 100)}%" title="${dayLabel(r.n.startedAt)} · ${r.s.score}점" aria-label="${dayLabel(r.n.startedAt)} ${r.s.score}점"></a>`).join('')}</div>
      <div class="axis"><span>${dayLabel(recent[0].n.startedAt)}</span><span>${dayLabel(recent[recent.length - 1].n.startedAt)}</span></div>
      <div class="keys" style="margin-top:8px"><span style="--k:var(--cpap)">양압기 사용</span><span style="--k:var(--loud)">사용 안 함</span></div>
    </div>
    <div class="card">
      <h3>요인별 코골이 점수</h3>
      <p class="muted">양압기를 쓰지 않은 밤끼리 비교했습니다. 양쪽 모두 3밤 이상 모여야 믿을 만합니다.</p>
      ${ft.length ? `<div class="scroll"><table class="ftable"><thead><tr><th>요인</th><th>있던 밤</th><th>없던 밤</th><th>차이</th></tr></thead><tbody>
      ${ft.map(f => `<tr${f.ny < 3 || f.nn < 3 ? ' class="muted"' : ''}><td>${f.l}</td><td>${f.a.toFixed(0)} <small>(${f.ny})</small></td><td>${f.b.toFixed(0)} <small>(${f.nn})</small></td>
        <td class="${f.d > 0 ? 'up' : 'down'}">${f.d > 0 ? '+' : ''}${f.d.toFixed(0)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="muted">요인을 체크한 밤과 체크하지 않은 밤이 모두 있어야 비교할 수 있습니다.</p>'}
    </div>
    ${dayCompare(base)}
    <p class="muted">코골이 점수는 이 앱의 자체 지표입니다. 시간당 코골이 분을 강도(조용함 1, 큼 2, 매우 큼 3)로 곱해 더한 값이며, 휴대폰과 놓는 위치가 같아야 밤끼리 비교할 수 있습니다.</p>
  `;
}

/* ---------- 설정 ---------- */
function renderSens() {
  const v = ls.get('sens', 'mid');
  $('sens').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === v));
}
$('sens').addEventListener('click', e => {
  const b = e.target.closest('button'); if (!b) return;
  ls.set('sens', b.dataset.v); renderSens(); toast('다음 기록부터 적용됩니다');
});

$('fbCfg').value = ls.get('fbCfgText', '');
$('fbSave').addEventListener('click', async () => {
  try {
    const cfg = cloud.parseConfig($('fbCfg').value);
    ls.set('fbCfgText', $('fbCfg').value);
    ls.set('fbCfg', cfg);
    if (!cfg) { $('fbMsg').textContent = '설정을 지웠습니다. 새로고침하면 기기에만 저장합니다.'; return; }
    if (cloud.ready()) { $('fbMsg').textContent = '저장했습니다. 바뀐 설정은 새로고침 뒤 적용됩니다.'; return; }
    await startCloud(cfg);
    $('fbMsg').textContent = '연결했습니다. 구글로 로그인하세요.';
  } catch (e) { $('fbMsg').textContent = '설정값을 읽지 못했습니다: ' + e.message; }
});
$('fbLogin').addEventListener('click', async () => {
  try { await cloud.signIn(); } catch (e) { $('fbMsg').textContent = '로그인 실패: ' + (e.message || e.code); }
});
$('fbLogout').addEventListener('click', () => cloud.signOut());
$('syncBtn').addEventListener('click', () => doSync(true));

let syncing = false, syncT;
function scheduleSync(ms = 4000) {
  if (!cloud.ready() || !cloud.user()) return;
  clearTimeout(syncT);
  syncT = setTimeout(() => doSync(false), ms);
}
async function doSync(loud) {
  if (syncing || !cloud.user() || rec) return;
  syncing = true;
  $('syncState').textContent = '동기화 중…';
  try {
    const r = await cloud.syncAll(db, m => ($('syncState').textContent = m));
    $('syncState').textContent = '동기화 ' + hm(new Date());
    if (loud) toast(`올림 ${r.up} · 받음 ${r.down}`);
    if (r.down) route();
  } catch (e) {
    $('syncState').textContent = '동기화 실패';
    if (loud) $('fbMsg').textContent = '동기화 실패: ' + (e.message || e.code);
  }
  syncing = false;
}

async function startCloud(cfg) {
  await cloud.init(cfg, u => {
    $('fbLogin').disabled = !!u; $('fbLogin').hidden = !!u;
    $('fbLogout').hidden = !u; $('syncBtn').disabled = !u;
    $('fbMsg').textContent = u ? `${u.email || '구글 계정'}으로 로그인했습니다.` : '로그인하면 기록이 클라우드에 저장됩니다.';
    $('syncState').textContent = u ? '' : '기기에만 저장';
    if (u) doSync(false);
  });
  $('fbLogin').disabled = false;
}

// 백업 파일
// 녹음 없이: 기록만 담은 .json
// 녹음 포함: .bamsori = "BAMSORI1" + 머리글 길이(4바이트) + 머리글 JSON + 녹음 파일들을 이어 붙인 것
//   불러올 때 파일 전체를 메모리에 올리지 않고 녹음을 하나씩 잘라 읽는다.
const MAGIC = 'BAMSORI1';
const mb = n => (n < 1048576 ? Math.max(1, Math.round(n / 1024)) + 'KB' : (n / 1048576).toFixed(n < 10485760 ? 1 : 0) + 'MB');

async function makeBackup(withClips) {
  const nights = await visible();
  const day = new Date().toLocaleDateString('sv');
  if (!withClips) {
    const blob = new Blob([JSON.stringify({ app: 'bamsori', v: 1, nights, days: loadDays() })], { type: 'application/json' });
    return new File([blob], `bamsori-backup-${day}.json`, { type: 'application/json' });
  }
  const clips = [], parts = [];
  let off = 0;
  for (const n of nights) {
    for (const c of n.clips || []) {
      const row = await db.get('clips', c.id);
      if (!row?.blob) continue;
      clips.push({ id: c.id, night: n.id, off, size: row.blob.size });
      parts.push(row.blob);
      off += row.blob.size;
    }
  }
  const head = new TextEncoder().encode(JSON.stringify({ app: 'bamsori', v: 2, created: Date.now(), nights, clips, days: loadDays() }));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, head.length, true);
  return new File([MAGIC, len, head, ...parts], `bamsori-backup-${day}.bamsori`, { type: 'application/octet-stream' });
}

function backedUp(f) {
  ls.set('lastBackup', Date.now());
  showStorage();
  $('bkMsg').textContent = `백업 파일을 만들었습니다 (${mb(f.size)}).`;
}

$('expDown').addEventListener('click', async e => {
  const b = e.currentTarget;
  b.disabled = true; $('bkMsg').textContent = '백업 파일을 만드는 중…';
  try { const f = await makeBackup($('bkClips').checked); download(f.name, f); backedUp(f); }
  catch (err) { $('bkMsg').textContent = '백업하지 못했습니다: ' + err.message; }
  b.disabled = false;
});

// 휴대폰 공유 창으로 드라이브·iCloud·메일 등에 바로 보낸다
try {
  if (navigator.canShare?.({ files: [new File(['x'], 'a.json', { type: 'application/json' })] })) $('expShare').hidden = false;
} catch {}
$('expShare').addEventListener('click', async e => {
  const b = e.currentTarget;
  b.disabled = true; $('bkMsg').textContent = '백업 파일을 만드는 중…';
  try {
    let f = await makeBackup($('bkClips').checked);
    // 공유 창이 모르는 확장자를 거부하는 기기가 있어 그때는 일반 파일 형식으로 다시 시도한다
    if (!navigator.canShare({ files: [f] })) f = new File([f], f.name, { type: 'application/octet-stream' });
    await navigator.share({ files: [f], title: f.name });
    backedUp(f);
  } catch (err) {
    if (err.name !== 'AbortError') $('bkMsg').textContent = '보내지 못했습니다. 내려받기를 이용해 주세요. (' + err.message + ')';
    else $('bkMsg').textContent = '';
  }
  b.disabled = false;
});

async function restoreNights(nights) {
  let k = 0;
  for (const n of nights || []) {
    if (!n?.id || !Array.isArray(n.buckets)) continue;
    const cur = await db.get('nights', n.id);
    if (cur && (cur.updatedAt || 0) >= (n.updatedAt || 0)) continue;
    n.recording = false;
    await db.put('nights', n); k++;
  }
  return k;
}

$('impFile').addEventListener('change', async e => {
  const f = e.target.files[0]; if (!f) return;
  e.target.value = '';
  $('bkMsg').textContent = '불러오는 중…';
  try {
    const top = new Uint8Array(await f.slice(0, 12).arrayBuffer());
    const isPack = new TextDecoder().decode(top.slice(0, 8)) === MAGIC;
    let data, base = 0;
    if (isPack) {
      const len = new DataView(top.buffer).getUint32(8, true);
      data = JSON.parse(new TextDecoder().decode(await f.slice(12, 12 + len).arrayBuffer()));
      base = 12 + len;
    } else {
      data = JSON.parse(await f.text());
    }
    if (data?.app !== 'bamsori' || !Array.isArray(data.nights)) throw new Error('밤소리 백업 파일이 아닙니다');
    const k = await restoreNights(data.nights);
    if (data.days && typeof data.days === 'object') { saveDays(data.days); renderToday(); }
    let c = 0;
    const list = isPack ? data.clips || [] : [];
    for (const x of list) {
      if (await db.get('clips', x.id)) continue;
      const buf = await f.slice(base + x.off, base + x.off + x.size).arrayBuffer();
      await db.put('clips', { id: x.id, night: x.night, blob: new Blob([buf], { type: 'audio/wav' }) });
      if (++c % 10 === 0) $('bkMsg').textContent = `녹음 불러오는 중… ${c}/${list.length}`;
    }
    $('bkMsg').textContent = `기록 ${k}개${isPack ? `, 녹음 ${c}개` : ''}를 불러왔습니다.` + (k < data.nights.length ? ' 이미 있는 기록은 건너뛰었습니다.' : '');
    showStorage();
    scheduleSync();
  } catch (err) { $('bkMsg').textContent = '불러오지 못했습니다: ' + err.message; }
});

// 브라우저에 이 앱의 데이터를 지우지 말아 달라고 요청하고, 사용량을 보여 준다
async function keepData() {
  try { if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch {}
  showStorage();
}
async function showStorage() {
  const out = [];
  try {
    if (navigator.storage?.estimate) out.push(`이 기기 사용량 ${mb((await navigator.storage.estimate()).usage || 0)}`);
    if (navigator.storage?.persisted) out.push((await navigator.storage.persisted()) ? '데이터 보존 허용됨' : '데이터 보존 미허용(브라우저가 지울 수 있음)');
  } catch {}
  const lb = ls.get('lastBackup', null);
  out.push(lb ? `마지막 백업 ${new Date(lb).toLocaleDateString('ko-KR')}` : '아직 백업하지 않음');
  $('bkInfo').textContent = out.join(' · ');
}

$('expCsv').addEventListener('click', async () => {
  const ns = await visible();
  const head = ['날짜', '시작', '끝', '분석 시간(시간)', '코골이 점수', '코골이(분)', '코골이 비율(%)', '조용함(분)', '큼(분)', '매우 큼(분)', '호흡 멈춤 의심(회)', '시간당 멈춤 의심', '가장 긴 멈춤(초)', ...FACTORS.map(f => f[1]), '아침 컨디션', '메모', '실제 수면(분)', '깊은 수면(분)', '렘수면(분)', '혈중 산소 평균(%)', '혈중 산소 최저(%)', '호흡수', '수면 중 심박', '호흡 방해', '걸음 수', '운동(분)', '일광 노출(분)', '안정 시 심박', '심박 변이(ms)', '체중(kg)', '심전도'];
  const q = v => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const lines = ns.map(n => {
    const s = summarize(n), a = new Date(n.startedAt), b = new Date(n.endedAt);
    return [a.toLocaleDateString('sv'), hm(a), hm(b), s.hrs.toFixed(2), s.score, s.snoreMin, s.pct.toFixed(0), s.q, s.l, s.e, s.ap, s.apH.toFixed(1), Math.round(s.apMax),
      ...FACTORS.map(([k]) => (n.factors?.[k] ? 'O' : '')), n.morning ? MOODS[n.morning - 1] : '', n.note,
      ...(n.health ? [n.health.asleep, n.health.deep, n.health.rem, n.health.spo2?.avg, n.health.spo2?.min, n.health.resp, n.health.hr?.avg, n.health.bd] : ['', '', '', '', '', '', '', '']),
      n.day?.steps, n.day?.exMin, n.day?.daylight, n.day?.rhr, n.day?.hrv, n.day?.weight, (n.day?.ecg || []).map(x => x[1]).join(' / ')].map(q).join(',');
  });
  download(`bamsori-${new Date().toLocaleDateString('sv')}.csv`, '\ufeff' + [head.map(q).join(','), ...lines].join('\n'), 'text/csv');
});
/* ---------- 시작 ---------- */
(async () => {
  renderPick();
  renderSens();
  await recoverActive();
  const cfg = ls.get('fbCfg', null);
  $('syncState').textContent = cfg ? '' : '기기에만 저장';
  if (cfg) startCloud(cfg).catch(e => { $('syncState').textContent = '클라우드 연결 실패'; $('fbMsg').textContent = e.message; });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
  keepData();
  {
    const seed = {};
    for (const n of await visible()) if (n.day) seed[nightDay(n)] = n.day;
    const have = loadDays();
    if (Object.keys(seed).some(k => !have[k])) saveDays(seed);
  }
  renderToday();
  route();
})();
