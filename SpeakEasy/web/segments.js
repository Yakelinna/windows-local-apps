// AudioWorklet-safe. Filtering for voice detection never changes the recorded signal.
// Low-pass before decimation, with a lookup table for non-integer ratios (e.g. 44.1 kHz).
function filterBank(sourceRate, rate, radius) {
  const cutoff = 0.416 * rate / sourceRate;
  return Array.from({ length: 65 }, (_, phase) => {
    const taps = new Float32Array(2 * radius + 1);
    let sum = 0;
    for (let i = 0; i < taps.length; i++) {
      const x = i - radius + phase / 64;
      const w = Math.PI * i / radius;
      const window = 0.42 - 0.5 * Math.cos(w) + 0.08 * Math.cos(2 * w);
      const sinc = x ? Math.sin(2 * Math.PI * cutoff * x) / (Math.PI * x) : 2 * cutoff;
      taps[i] = sinc * window;
      sum += taps[i];
    }
    for (let i = 0; i < taps.length; i++) taps[i] /= sum;
    return taps;
  });
}

export function waveHeader(buffer, rate, length) {
  const view = new DataView(buffer);
  view.setUint32(0, 0x52494646); // RIFF
  view.setUint32(4, 36 + 2 * length, true);
  view.setUint32(8, 0x57415645); // WAVE
  view.setUint32(12, 0x666d7420); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, 2 * rate, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x64617461); // data
  view.setUint32(40, 2 * length, true);
}

export class SpeechCutter {
  constructor(sampleRate, onClip) {
    this.sourceRate = sampleRate;
    this.rate = Math.min(24000, sampleRate);
    this.onClip = onClip;
    if (this.rate < sampleRate) {
      const radius = Math.ceil(12 * sampleRate / this.rate);
      this.filters = filterBank(sampleRate, this.rate, radius);
      // Mirroring the delay line keeps each FIR dot product contiguous.
      this.taps = 2 * radius + 1;
      this.delay = new Float32Array(2 * this.taps);
    }
    this.dcPole = Math.exp(-2 * Math.PI * 90 / this.rate);
    this.frame = new Int16Array(Math.round(this.rate / 50)); // 20 ms
    this.pre = new Int16Array(this.frame.length * 23); // 400 ms + 60 ms trigger
    this.limit = Math.floor(28 * this.rate / this.frame.length) * this.frame.length;
    this.buffer = new ArrayBuffer(44 + 2 * this.limit);
    this.pcm = new Int16Array(this.buffer, 44); // Windows is little-endian.
    this.reset();
  }

  // Drop all unsubmitted sound on mute, cancellation, or a change of mode.
  reset() {
    this.delay?.fill(0);
    this.frame.fill(0);
    this.pre.fill(0);
    this.pcm.fill(0);
    this.phase = this.cursor = this.index = 0;
    this.level = this.prev = this.hp = this.crossings = 0;
    this.preEnd = this.preLength = this.length = this.hits = 0;
    this.floor = 0.001;
    this.steady = this.baseline = 0;
  }

  // Stop without waiting for the normal end-of-speech pause. Drain the FIR's
  // group delay, then keep even the last unfinished 20 ms frame of speech.
  flush() {
    if (this.length && this.filters) this.push(new Float32Array((this.taps - 1) / 2));
    if (this.length) this.emit(this.index);
    this.reset();
  }

  push(samples) {
    if (!this.filters) {
      for (let i = 0; i < samples.length; i++) this.add(samples[i]);
      return;
    }
    const { delay, taps, filters, rate, sourceRate } = this;
    let { phase, cursor } = this;
    for (let i = 0; i < samples.length; i++) {
      delay[cursor] = delay[cursor + taps] = samples[i];
      if (++cursor === taps) cursor = 0;
      phase += rate;
      if (phase < sourceRate) continue;
      phase -= sourceRate;
      const coefficients = filters[Math.round(64 * phase / rate)];
      let sample = 0;
      for (let j = 0; j < taps; j++) sample += delay[cursor + j] * coefficients[j];
      this.add(sample);
    }
    this.phase = phase;
    this.cursor = cursor;
  }

  add(x) {
    const hp = x - this.prev + this.dcPole * this.hp;
    if (hp * this.hp < 0) this.crossings++;
    this.hp = hp;
    this.prev = x;
    this.level += hp * hp;
    this.frame[this.index++] = Math.round(Math.max(-1, Math.min(1, x)) * 32767);
    if (this.index === this.frame.length) {
      this.detect(Math.sqrt(this.level / this.index), this.crossings / this.index);
      this.index = this.level = this.crossings = 0;
    }
  }

  detect(rms, zcr) {
    const { frame, pre } = this;
    pre.set(frame, this.preEnd);
    this.preEnd = (this.preEnd + frame.length) % pre.length;
    this.preLength = Math.min(pre.length, this.preLength + frame.length);

    // Estimate ambient energy only when quiet, noisy, or nearly stationary.
    // A lower release threshold preserves soft syllables after a clear onset.
    const noisy = zcr > Math.min(0.46, 8000 / this.rate);
    const threshold = Math.max(0.005, this.floor * 3);
    if (Math.abs(rms - this.baseline) > 0.22 * this.baseline) {
      this.baseline = rms;
      this.steady = 0;
    } else {
      this.baseline += 0.05 * (rms - this.baseline);
      this.steady++;
    }
    if (this.steady >= 25) {
      this.floor = this.baseline;
    } else if (rms < (this.length ? threshold * 0.6 : threshold) || noisy) {
      this.floor += (rms - this.floor) * (rms < this.floor ? 0.15 : 0.025);
    }
    if (!this.length) {
      this.hits = rms >= threshold && !noisy ? this.hits + 1 : 0;
      if (this.hits < 3) return;
      // Copy the pre-roll once in chronological order, including the trigger.
      if (this.preLength === pre.length) {
        this.pcm.set(pre.subarray(this.preEnd));
        this.pcm.set(pre.subarray(0, this.preEnd), pre.length - this.preEnd);
      } else {
        this.pcm.set(pre.subarray(0, this.preLength));
      }
      this.length = this.preLength;
      this.hits = this.quiet = 0;
      this.voiced = 3;
      this.sum = 3 * rms;
      this.squares = 3 * rms * rms;
      return;
    }

    this.pcm.set(frame, this.length);
    this.length += frame.length;
    if (!noisy && rms >= Math.max(0.003, this.floor * 1.8)) {
      this.quiet = 0;
      this.voiced++;
      this.sum += rms;
      this.squares += rms * rms;
    } else {
      this.quiet++;
    }
    // Allow a 1.2 s thinking pause. After 24 s prefer a short breath to a hard
    // cut at 28 s. The ring provides overlap if the user speaks through a cut.
    if (this.quiet < 60 && this.length < this.limit &&
        (this.length < 24 * this.rate || this.quiet < 14)) return;
    this.emit();
  }

  emit(partial = 0) {
    let count = this.length - Math.max(0, this.quiet - 16) * this.frame.length;
    this.length = 0;
    // Ignore clicks and sustained constant-level hum (low relative RMS variation).
    if (this.voiced < 8 || (this.voiced >= 24 &&
        this.squares * this.voiced < 1.015 * this.sum * this.sum)) return;
    if (partial && this.quiet < 16) {
      this.pcm.set(this.frame.subarray(0, partial), count);
      count += partial;
    }
    waveHeader(this.buffer, this.rate, count);
    this.onClip(this.buffer.slice(0, 44 + 2 * count), count / this.rate);
  }
}
