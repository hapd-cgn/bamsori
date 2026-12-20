// 낮 동안의 애플워치 데이터로 '오늘 몸 상태'를 내 평소값과 비교한다.
// 의학적 판정이 아니라 참고용이며, 기준은 이 앱이 정한 것이다.
import { dayKey } from './health.js';

const median = a => {
  const s = a.slice().sort((x, y) => x - y);
  return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : null;
};

// 자정이 지나도 새벽 4시까지는 전날로 본다
export const todayKey = (now = Date.now()) => dayKey(now - 4 * 3600e3);

// 기준일 이전 28일의 값으로 평소값을 낸다(기준일 자신은 뺀다)
export function baseline(days, key) {
  const end = new Date(key + 'T00:00:00').getTime();
  const from = end - 28 * 86400e3;
  const prev = Object.entries(days).filter(([k]) => { const t = new Date(k + 'T00:00:00').getTime(); return t >= from && t < end; }).map(([, v]) => v);
  const pick = f => prev.map(x => x[f]).filter(v => v != null);
  const out = {};
  for (const f of ['rhr', 'hrv', 'steps', 'exMin']) { const v = pick(f); out[f] = v.length >= 5 ? median(v) : null; out[f + 'N'] = v.length; }
  return out;
}

// 점수: 안정 시 심박이 평소보다 높을수록, 심박 변이가 평소보다 낮을수록, 활동량이 평소보다 아주 많을수록 올라간다
export function evaluate(days, key) {
  const t = days[key];
  if (!t) return null;
  const b = baseline(days, key);
  const signs = [];
  let pts = 0, usable = 0;
  if (t.rhr != null && b.rhr != null) {
    usable++;
    const d = t.rhr - b.rhr;
    if (d >= 7) { pts += 2; signs.push(`안정 시 심박수가 평소보다 ${Math.round(d)} 높음`); }
    else if (d >= 4) { pts += 1; signs.push(`안정 시 심박수가 평소보다 ${Math.round(d)} 높음`); }
  }
  if (t.hrv != null && b.hrv != null) {
    usable++;
    const r = t.hrv / b.hrv;
    if (r <= 0.75) { pts += 2; signs.push(`심박 변이가 평소의 ${Math.round(r * 100)}%`); }
    else if (r <= 0.88) { pts += 1; signs.push(`심박 변이가 평소의 ${Math.round(r * 100)}%`); }
  }
  const busy = (t.steps != null && b.steps != null && t.steps >= b.steps * 1.5) || (t.exMin != null && t.exMin >= 60);
  if (busy) { pts += 1; signs.push('활동량이 평소보다 많음'); }
  const lateEx = t.exEnd ? new Date(t.exEnd).getHours() >= 20 : false;
  const level = usable === 0 ? null : pts >= 4 ? 2 : pts >= 2 ? 1 : 0;
  return { t, b, level, signs, lateEx, busy };
}

export const LEVEL = ['평소와 비슷함', '조금 지친 날', '많이 지친 날'];

// 자기 전 도움말: 일반적인 코골이 관리 수칙 중 오늘 상태에 맞는 것
export function tips(ev, usesCpap) {
  const out = [];
  if (!ev) return out;
  if (ev.level >= 1) {
    if (usesCpap) out.push('피곤한 날일수록 양압기를 미리 준비해 두세요.');
    out.push('술은 코골이를 심하게 만들 수 있어 오늘은 피하는 것이 좋습니다.');
    out.push('옆으로 누워 자면 코골이가 줄어드는 경우가 많습니다.');
  }
  if (ev.level === 2) out.push('평소보다 조금 일찍 잠자리에 드는 것도 방법입니다.');
  if (ev.lateEx) out.push('저녁 늦게 운동했다면 몸이 식을 시간을 두고 잠자리에 드세요.');
  return out;
}
