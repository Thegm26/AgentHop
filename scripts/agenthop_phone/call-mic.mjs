class CallMic extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frame = new Int16Array(Math.round(sampleRate / 50));
    this.offset = 0;
    this.muted = false;
    this.generation = 0;
    this.port.onmessage = ({data: {muted, generation}}) => {
      this.muted = muted;
      this.generation = generation;
      this.offset = 0;
    };
  }

  process(inputs) {
    if (this.muted) return true;
    for (const sample of inputs[0]?.[0] ?? []) {
      this.frame[this.offset++] = Math.round(Math.max(-1, Math.min(1, sample)) * 32767);
      if (this.offset === this.frame.length) {
        this.port.postMessage({frame: this.frame, generation: this.generation}, [this.frame.buffer]);
        this.frame = new Int16Array(Math.round(sampleRate / 50));
        this.offset = 0;
      }
    }
    return true;
  }
}

registerProcessor('call-mic', CallMic);
