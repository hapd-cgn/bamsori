// 마이크 입력을 일정 길이로 모아 메인 스레드로 보낸다
class Cap extends AudioWorkletProcessor {
  constructor() { super(); this.b = new Float32Array(4096); this.i = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let k = 0; k < ch.length; k++) {
        this.b[this.i++] = ch[k];
        if (this.i === this.b.length) { this.port.postMessage(this.b.slice(0)); this.i = 0; }
      }
    }
    return true;
  }
}
registerProcessor('cap', Cap);
