/* global AudioWorkletProcessor, registerProcessor, sampleRate */

class RealtimeMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.chunk = new Int16Array(Math.round(sampleRate * 0.04));
    this.used = 0;
  }

  process([channels]) {
    const input = channels?.[0];
    if (!input) return true;
    for (const sample of input) {
      this.chunk[this.used++] = Math.max(-1, Math.min(1, sample)) * 32767;
      if (this.used === this.chunk.length) {
        this.port.postMessage(this.chunk.buffer, [this.chunk.buffer]);
        this.chunk = new Int16Array(Math.round(sampleRate * 0.04));
        this.used = 0;
      }
    }
    return true;
  }
}

registerProcessor("peyajflow-realtime-mic", RealtimeMic);
