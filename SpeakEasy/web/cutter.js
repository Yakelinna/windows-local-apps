import { SpeechCutter } from './segments.js';

class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.generation = 0;
    this.closed = false;
    this.cutter = new SpeechCutter(sampleRate, (wav, seconds) => {
      this.port.postMessage({ wav, seconds, generation: this.generation }, [wav]);
    });
    this.port.onmessage = ({ data }) => {
      if (this.closed) return;
      if (data === 'flush') {
        this.closed = true;
        this.cutter.flush();
        this.generation = 0;
        this.port.postMessage({ flushed: true });
        return;
      }
      this.generation = data;
      this.cutter.reset();
    };
  }
  process([input]) {
    if (this.closed) return false;
    if (this.generation && input?.[0]) this.cutter.push(input[0]);
    // The output remains silent. Do not loop local microphone sound to the speakers.
    return true;
  }
}
registerProcessor('mic-cutter', MicProcessor);
