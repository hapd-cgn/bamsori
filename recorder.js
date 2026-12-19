// 밤새 마이크를 듣고 감지기에 넘기며, 코골이·호흡 멈춤 의심 구간을 짧은 녹음으로 남긴다
import { Detector, SR } from './detector.js';

const RING = SR * 120;          // 최근 2분을 보관
const MAX_SNORE_CLIPS = 40;
const MAX_APNEA_CLIPS = 30;

export function wav(int16, rate = SR) {
  const buf = new ArrayBuffer(44 + int16.length * 2);
  const v = new DataView(buf);
  const s = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  s(0, 'RIFF'); v.setUint32(4, 36 + int16.length * 2, true); s(8, 'WAVE');
  s(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  s(36, 'data'); v.setUint32(40, int16.length * 2, true);
  new Int16Array(buf, 44).set(int16);
  return new Blob([buf], { type: 'audio/wav' });
}

export class Recorder {
  constructor({ thr, delaySec, onClip }) {
    this.det = new Detector({ thr, delaySec });
    this.onClip = onClip;
    this.ring = new Int16Array(RING);
    this.total = 0;
    this.pending = [];
    this.nSnore = 0; this.nApnea = 0; this.lastSnoreClip = -1e9;
    this.acc = 0; this.cnt = 0; this.pos = 0;
    this.det.onSnore = (ev, n) => {
      const t = ev.s;
      if (n >= 5 && t - this.lastSnoreClip >= 600 && this.nSnore < MAX_SNORE_CLIPS) {
        this.lastSnoreClip = t; this.nSnore++;
        this.queue(t - 10, t + 5, 'snore');
      }
    };
    this.det.onApnea = ([s, g]) => {
      if (this.nApnea >= MAX_APNEA_CLIPS) return;
      this.nApnea++;
      const e = s + g;
      const from = e + 6 - (s - 6) > 50 ? e - 44 : s - 6;
      this.queue(from, e + 6, 'apnea', { gap: g });
    };
  }

  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
    });
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    await this.ctx.audioWorklet.addModule('worklet.js');
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'cap');
    const mute = this.ctx.createGain();
    mute.gain.value = 0;
    src.connect(this.node); this.node.connect(mute); mute.connect(this.ctx.destination);
    this.ratio = this.ctx.sampleRate / SR;
    this.node.port.onmessage = e => this.feed(e.data);
    if (this.ctx.state === 'suspended') await this.ctx.resume();
  }

  feed(x) {
    const o = new Float32Array(Math.ceil(x.length / this.ratio) + 1);
    let m = 0;
    for (let k = 0; k < x.length; k++) {
      this.acc += x[k]; this.cnt++;
      if (++this.pos >= this.ratio) {
        this.pos -= this.ratio;
        o[m++] = this.acc / this.cnt;
        this.acc = 0; this.cnt = 0;
      }
    }
    const f = o.subarray(0, m);
    for (let k = 0; k < m; k++) {
      const v = Math.tanh(f[k] * 4); // 들을 수 있게 키우되 찢어지지 않게 누른다
      this.ring[(this.total + k) % RING] = v * 32767;
    }
    this.total += m;
    this.det.push(f);
    this.flush(false);
  }

  queue(fromSec, toSec, kind, extra = {}) {
    const from = Math.max(0, Math.round(fromSec * SR));
    const to = Math.round(toSec * SR);
    this.pending.push({ from, to, kind, t: Math.max(0, fromSec), ...extra });
  }

  flush(all) {
    const keep = [];
    for (const p of this.pending) {
      if (p.to <= this.total || all) {
        const to = Math.min(p.to, this.total);
        const from = Math.max(p.from, this.total - RING);
        if (to - from < SR) continue;
        const pcm = new Int16Array(to - from);
        for (let k = 0; k < pcm.length; k++) pcm[k] = this.ring[(from + k) % RING];
        const meta = {
          id: 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
          t: +(from / SR).toFixed(1), dur: +(pcm.length / SR).toFixed(1), kind: p.kind,
        };
        if (p.gap) meta.gap = p.gap;
        this.onClip?.(meta, wav(pcm));
      } else keep.push(p);
    }
    this.pending = keep;
  }

  async stop() {
    this.flush(true);
    try { this.stream?.getTracks().forEach(t => t.stop()); } catch {}
    try { await this.ctx?.close(); } catch {}
  }
}
