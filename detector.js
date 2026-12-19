// 코골이·호흡 멈춤 의심 구간 감지기
// 8kHz 모노 신호를 100ms 프레임으로 나눠 소리 크기와 저주파 비율을 보고 판단한다.
// 의료기기가 아니며, 결과는 참고용 추정치다.

export const SR = 8000;          // 분석용 샘플레이트
const FR = 800;                  // 프레임 길이(100ms)
const FS = 0.1;                  // 프레임 간격(초)
export const BUCKET = 30;        // 그래프 한 칸(초)

// 감도: 주변 소음 기준선보다 몇 dB 커야 '소리'로 볼지
export const SENS = { low: 12, mid: 9, high: 6 };

// 코골이 강도: 기준선 대비 최고 크기
export const level = pk => (pk < 15 ? 1 : pk < 25 ? 2 : 3);

export class Detector {
  constructor({ thr = 9, delaySec = 0 } = {}) {
    this.thr = thr;
    this.delaySec = delaySec;
    this.n = 0; this.i = 0; this.sq = 0; this.lq = 0;
    this.hp = 0; this.xp = 0; this.lp = 0;
    this.floor = null; this.rel = 0;
    this.ev = null; this.gap = 0;
    this.last = null; this.lastCand = null;
    this.train = []; this.trainOn = false; this.trainPk = 0;
    this.buckets = new Map();
    this.apneas = [];
    this.snores = 0;
    this.onSnore = null; this.onApnea = null;
  }

  get sec() { return this.n * FS; }

  push(a) {
    for (let k = 0; k < a.length; k++) {
      const x = a[k];
      this.hp = x - this.xp + 0.97 * this.hp;  // 직류 성분 제거
      this.xp = x;
      const y = this.hp;
      this.lp += 0.325 * (y - this.lp);        // 약 500Hz 저역 통과
      this.sq += y * y;
      this.lq += this.lp * this.lp;
      if (++this.i === FR) { this.frame(); this.i = 0; this.sq = 0; this.lq = 0; }
    }
  }

  bucket(t) {
    const i = Math.floor(t / BUCKET);
    let b = this.buckets.get(i);
    if (!b) { b = { i, s: 0, c: 0, m: 0, k: 0, w: 0 }; this.buckets.set(i, b); }
    return b;
  }

  frame() {
    const db = 10 * Math.log10(this.sq / FR + 1e-12);
    const low = this.sq > 0 ? this.lq / this.sq : 0;
    const t = this.n * FS;
    this.n++;
    if (this.floor === null) this.floor = db;
    const rel = db - this.floor;
    this.rel = rel;
    const act = rel > this.thr;
    // 기준선: 조용해지면 빨리 내려가고, 커지면 천천히 따라 올라간다
    if (db < this.floor) this.floor += (db - this.floor) * 0.1;
    else this.floor += (db - this.floor) * (act ? 0.0005 : 0.003);

    if (t >= this.delaySec) {
      const b = this.bucket(t);
      b.s += Math.max(rel, 0); b.c++;
      if (rel > b.m) b.m = rel;
    }
    if (act) {
      if (!this.ev) this.ev = { s: t, e: t, f: 0, low: 0, pk: -99 };
      const v = this.ev;
      v.e = t; v.f++; v.low += low;
      if (rel > v.pk) v.pk = rel;
      this.gap = 0;
    } else if (this.ev && ++this.gap > 2) {
      this.end(this.ev);
      this.ev = null;
    }
  }

  end(v) {
    const dur = v.e - v.s + FS;
    const low = v.low / v.f;
    const start = v.s, endT = v.e + FS;
    if (start < this.delaySec) { this.last = { e: endT, snore: false }; return; }
    const ev = { s: start, d: dur, pk: v.pk };
    const cand = dur >= 0.3 && dur <= 3.5 && low >= 0.5;

    // 호흡 멈춤 의심: 코골이가 이어지다 10~90초 완전히 조용한 뒤 큰 소리로 다시 시작
    const L = this.last;
    if (L && L.snore) {
      const g = start - L.e;
      if (g >= 10 && g <= 90 && v.pk >= this.trainPk - 2 && low >= 0.4) {
        const a = [+L.e.toFixed(1), +g.toFixed(1)];
        this.apneas.push(a);
        this.onApnea?.(a);
      }
    }

    // 코골이: 비슷한 소리가 10초 안 간격으로 3번 이상 반복
    let snore = false;
    if (cand) {
      if (this.lastCand && start - this.lastCand.e <= 10) this.train.push(ev);
      else { this.train = [ev]; this.trainOn = false; }
      this.lastCand = { e: endT };
      if (this.train.length >= 3) {
        const add = this.trainOn ? [ev] : this.train;
        this.trainOn = true;
        for (const x of add) this.addSnore(x);
        const r = this.train.slice(-10);
        this.trainPk = r.reduce((s, x) => s + x.pk, 0) / r.length;
        snore = true;
        this.onSnore?.(ev, this.train.length);
      }
    }
    this.last = { e: endT, snore };
  }

  addSnore(x) {
    const b = this.bucket(x.s);
    b.k++; b.w += level(x.pk);
    this.snores++;
  }

  // 저장용: [칸 번호, 평균 크기, 최고 크기, 코골이 횟수, 강도 합]
  serialize() {
    return [...this.buckets.values()]
      .sort((a, b) => a.i - b.i)
      .map(b => [b.i, Math.round(b.c ? b.s / b.c : 0), Math.round(b.m), b.k, b.w]);
  }
}

// 하룻밤 요약 계산
export function summarize(n) {
  const sec = Math.max((n.durSec || 0) - (n.delaySec || 0), 1);
  const hrs = sec / 3600;
  let q = 0, l = 0, e = 0;
  for (const [, , , k, w] of n.buckets || []) {
    if (k < 2) continue;
    const lv = Math.round(w / k);
    if (lv <= 1) q += 0.5; else if (lv === 2) l += 0.5; else e += 0.5;
  }
  const snoreMin = q + l + e;
  const ap = (n.apneas || []).length;
  const durs = (n.apneas || []).map(a => a[1]);
  return {
    hrs,
    snoreMin,
    pct: Math.min(100, (snoreMin / (hrs * 60)) * 100),
    q, l, e,
    score: Math.round((q + 2 * l + 3 * e) / hrs),
    ap,
    apH: ap / hrs,
    apMax: durs.length ? Math.max(...durs) : 0,
  };
}
