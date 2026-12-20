// 아이폰 단축어가 클립보드로 넘긴 건강 데이터를 읽어 녹음 기록에 붙인다.
// 한 줄 형식: 종류|값|시작|끝
//   종류: S 수면 분석, O 혈중 산소, R 호흡수, H 심박수, B 호흡 방해
// 단축어의 표기(한국어·영어, 날짜 형식)가 조금 달라도 읽히도록 느슨하게 해석한다.

const STAGES = ['deep', 'rem', 'core', 'awake', 'asleep', 'inbed']; // 앞쪽이 우선
export const STAGE_LABEL = { deep: '깊은 수면', rem: '렘수면', core: '코어 수면', awake: '깸', asleep: '수면', inbed: '침대에 있음' };

// 단축어가 단계를 숫자로 줄 때(애플 건강 내부 값)
const STAGE_NUM = { 0: 'inbed', 1: 'asleep', 2: 'awake', 3: 'core', 4: 'deep', 5: 'rem' };

function stageOf(v) {
  const s = String(v).trim().toLowerCase();
  if (/^\d$/.test(s)) return STAGE_NUM[s] || null;
  if (/깸|깨어|awake/.test(s)) return 'awake';
  if (/rem|렘/.test(s)) return 'rem';
  if (/깊은|deep/.test(s)) return 'deep';
  if (/코어|core|얕은|light/.test(s)) return 'core';
  if (/침대|in ?bed/.test(s)) return 'inbed';
  if (/수면|asleep|잠/.test(s)) return 'asleep';
  return null;
}

function num(v) {
  const m = String(v).replace(',', '.').match(/-?\d+(\.\d+)?/);
  return m ? parseFloat(m[0]) : null;
}

function parseDate(v) {
  if (!v) return null;
  const t = Date.parse(v);
  if (!isNaN(t)) return t;
  // 예: 2026. 12. 19. 오후 11:10, 2026년 12월 19일 23:10:05
  const m = String(v).match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})\D+?(오전|오후|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i);
  if (!m) return null;
  let h = +m[5];
  const ap = (m[4] || m[8] || '').toUpperCase();
  if ((ap === '오후' || ap === 'PM') && h < 12) h += 12;
  if ((ap === '오전' || ap === 'AM') && h === 12) h = 0;
  return new Date(+m[1], +m[2] - 1, +m[3], h, +m[6], +(m[7] || 0)).getTime();
}

export function parseHealth(text) {
  const d = { S: [], O: [], R: [], H: [], B: [] };
  for (const line of String(text || '').split(/\r?\n/)) {
    const p = line.split('|').map(x => x.trim());
    if (p.length < 3) continue;
    const k = p[0].toUpperCase().charAt(0);
    if (!d[k]) continue;
    const s = parseDate(p[2]);
    const e = parseDate(p[3]) ?? s;
    if (!s) continue;
    if (k === 'S') {
      const st = stageOf(p[1]);
      if (st && e > s) d.S.push([s, e, st]);
    } else {
      let v = num(p[1]);
      if (v === null) continue;
      if (k === 'O' && v <= 1.5) v *= 100; // 0.95 → 95%
      d[k].push([s, e, v]);
    }
  }
  return d;
}

// 수면 분석 조각들을 3시간 넘게 끊기지 않은 덩어리(하룻밤)로 묶는다
function sessions(S) {
  const a = S.slice().sort((x, y) => x[0] - y[0]);
  const out = [];
  for (const x of a) {
    const c = out[out.length - 1];
    if (c && x[0] - c.to <= 3 * 3600e3) { c.items.push(x); c.to = Math.max(c.to, x[1]); }
    else out.push({ from: x[0], to: x[1], items: [x] });
  }
  return out;
}

const avg = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const r1 = v => (v === null ? null : Math.round(v * 10) / 10);

function summarizeSession(c, d) {
  // 여러 기기가 겹쳐 기록해도 두 번 세지 않도록 1분 단위로 가장 구체적인 단계 하나만 고른다
  const mins = Math.ceil((c.to - c.from) / 60e3);
  const grid = new Array(mins).fill(null);
  for (const [s, e, st] of c.items) {
    const a = Math.max(0, Math.floor((s - c.from) / 60e3)), b = Math.min(mins, Math.ceil((e - c.from) / 60e3));
    for (let i = a; i < b; i++) {
      if (!grid[i] || STAGES.indexOf(st) < STAGES.indexOf(grid[i])) grid[i] = st;
    }
  }
  const cnt = {};
  for (const g of grid) if (g) cnt[g] = (cnt[g] || 0) + 1;
  const runs = [];
  for (let i = 0; i < mins; i++) {
    const g = grid[i];
    if (!g) continue;
    const r = runs[runs.length - 1];
    const t = c.from + i * 60e3;
    if (r && r[2] === g && r[1] === t) r[1] = t + 60e3; else runs.push([t, t + 60e3, g]);
  }
  const lo = c.from - 30 * 60e3, hi = c.to + 30 * 60e3;
  const pick = k => d[k].filter(x => x[0] >= lo && x[0] <= hi);
  const O = pick('O'), R = pick('R'), H = pick('H'), B = pick('B');
  const ov = O.map(x => x[2]);
  return {
    from: c.from, to: c.to,
    asleep: (cnt.deep || 0) + (cnt.rem || 0) + (cnt.core || 0) + (cnt.asleep || 0),
    awake: cnt.awake || 0, deep: cnt.deep || 0, rem: cnt.rem || 0, core: cnt.core || 0,
    inBed: grid.filter(Boolean).length,
    runs,
    spo2: O.length ? { avg: r1(avg(ov)), min: Math.min(...ov), low: ov.filter(v => v < 90).length, n: ov.length, pts: O.map(x => [x[0], x[2]]) } : null,
    resp: R.length ? r1(avg(R.map(x => x[2]))) : null,
    hr: H.length ? { avg: Math.round(avg(H.map(x => x[2]))), min: Math.min(...H.map(x => x[2])) } : null,
    bd: B.length ? r1(avg(B.map(x => x[2]))) : null,
    importedAt: Date.now(),
  };
}

// 녹음 기록과 시간이 가장 많이 겹치는 밤에 붙인다
export function matchNights(d, nights) {
  const done = [], missed = [];
  for (const c of sessions(d.S)) {
    let best = null, bo = 0;
    for (const n of nights) {
      const o = Math.min(c.to, n.endedAt) - Math.max(c.from, n.startedAt);
      if (o > bo) { bo = o; best = n; }
    }
    if (best && bo >= 30 * 60e3) done.push({ night: best, health: summarizeSession(c, d) });
    else missed.push(c);
  }
  return { done, missed };
}
