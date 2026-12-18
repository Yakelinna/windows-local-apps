import assert from 'node:assert/strict';
import test from 'node:test';
import { SpeechCutter, waveHeader } from '../web/segments.js';
import { LongAudio } from '../web/long-audio.js';

const tau = 2 * Math.PI;
const syllables = t => (0.07 + 0.045 * Math.sin(tau * 4 * t)) *
  (Math.sin(tau * 190 * t) + 0.3 * Math.sin(tau * 760 * t));

function harness(rate) {
  const clips = [];
  const cutter = new SpeechCutter(rate, (wav, seconds) => {
    // As in AudioWorklet postMessage, relinquish ownership immediately.
    clips.push({ wav: structuredClone(wav, { transfer: [wav] }), seconds });
  });
  function feed(seconds, signal = () => 0) {
    const n = Math.round(rate * seconds);
    const block = new Float32Array(128);
    for (let i = 0; i < n; i += block.length) {
      const size = Math.min(block.length, n - i);
      for (let j = 0; j < size; j++) block[j] = signal((i + j) / rate);
      cutter.push(size === block.length ? block : block.subarray(0, size));
    }
  }
  return { cutter, clips, feed };
}

function unpack({ wav, seconds }, rate, max = 28) {
  assert.ok(wav instanceof ArrayBuffer);
  const b = Buffer.from(wav);
  assert.equal(b.toString('ascii', 0, 4), 'RIFF');
  assert.equal(b.readUInt32LE(4), b.length - 8);
  assert.equal(b.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(b.readUInt32LE(16), 16);
  assert.equal(b.readUInt16LE(20), 1);
  assert.equal(b.readUInt16LE(22), 1);
  assert.equal(b.readUInt32LE(24), rate);
  assert.equal(b.readUInt32LE(28), rate * 2);
  assert.equal(b.readUInt16LE(32), 2);
  assert.equal(b.readUInt16LE(34), 16);
  assert.equal(b.toString('ascii', 36, 40), 'data');
  assert.equal(b.readUInt32LE(40), b.length - 44);
  assert.equal(seconds, (b.length - 44) / (2 * rate));
  assert.ok(seconds <= max);
  return new Int16Array(wav, 44);
}

for (const rate of [16000, 22050, 24000, 44100, 48000, 96000]) {
  test(`WAV timing, onset, tail and mid-sentence pause at ${rate} Hz`, () => {
    const { feed, clips } = harness(rate);
    const output = Math.min(24000, rate);
    feed(0.8);
    feed(0.8, syllables);
    feed(1);
    feed(1, syllables);
    feed(1.1);
    assert.equal(clips.length, 0);
    feed(0.2);
    assert.equal(clips.length, 1);
    const pcm = unpack(clips[0], output);
    assert.ok(Math.abs(clips[0].seconds - (0.4 + 2.8 + 0.32)) < 0.045);
    const begins = pcm.findIndex(x => Math.abs(x) > 100) / output;
    const ends = pcm.findLastIndex(x => Math.abs(x) > 100) / output;
    assert.ok(Math.abs(begins - 0.4) < 0.025);
    assert.ok(Math.abs(ends - begins - 2.8) < 0.005);
    assert.ok(Math.abs(clips[0].seconds - ends - 0.32) < 0.045);
    feed(0.35, syllables);
    feed(1.4);
    assert.equal(clips.length, 2);
    assert.ok(unpack(clips[1], output).length < 1.2 * output);
  });
}

test('silent room, jolts, clicks, steady fan and broadband noise', () => {
  const { feed, clips } = harness(48000);
  let seed = 14;
  feed(1);
  feed(0.1, syllables);
  feed(1.8);
  feed(0.3, t => t === 0 ? 1 : 0);
  feed(1.8);
  feed(4, t => 0.02 * Math.sin(tau * 120 * t));
  feed(1.8);
  feed(3, () => 0.04 * ((seed = seed * 16807 % 2147483647) / 2147483647 - 0.5));
  feed(2);
  assert.equal(clips.length, 0);
});

test('real onset over a steady background still produces a clip', () => {
  const { feed, clips } = harness(44100);
  const hum = t => 0.008 * Math.sin(tau * 150 * t);
  feed(2.2, hum);
  feed(0.75, t => hum(t) + syllables(t));
  feed(2.2, hum);
  assert.equal(clips.length, 1);
  assert.ok(clips[0].seconds > 1.4 && clips[0].seconds < 1.6);
});

test('reset discards pre-roll, active segment, and filter history', () => {
  const { cutter, feed, clips } = harness(96000);
  feed(0.613, t => 2 * syllables(t));
  cutter.reset();
  feed(0.3, syllables);
  feed(1.5);
  assert.equal(clips.length, 1);
  assert.ok(clips[0].seconds < 0.68);
  const pcm = unpack(clips[0], 24000);
  assert.ok(pcm.every(v => Math.abs(v) < 5000));
});

test('long speech splits on a short breath, or at 28 s with overlap', () => {
  const { feed, clips } = harness(48000);
  feed(24.2, syllables);
  feed(0.4);
  assert.equal(clips.length, 1);
  assert.ok(clips[0].seconds > 24.4 && clips[0].seconds <= 24.6);
  feed(32, syllables);
  feed(1.5);
  assert.equal(clips.length, 3);
  assert.equal(clips[1].seconds, 28);
  assert.ok(clips[2].seconds > 5 && clips[2].seconds < 5.3);
  for (const clip of clips) unpack(clip, 24000);
});

test('resampling preserves 7 kHz while suppressing aliased 16 kHz', () => {
  for (const rate of [44100, 48000, 96000]) {
    const { feed, clips } = harness(rate);
    feed(1, t => syllables(t) + 0.018 * (Math.sin(tau * 7000 * t) + Math.sin(tau * 16000 * t)));
    feed(1.5);
    const pcm = unpack(clips[0], 24000);
    function amplitude(hz) {
      let a = 0, b = 0;
      for (let i = 2400; i < 21600; i++) {
        const phase = tau * i * hz / 24000;
        a += pcm[i] * Math.sin(phase);
        b += pcm[i] * Math.cos(phase);
      }
      return 2 * Math.hypot(a, b) / (19200 * 32767);
    }
    assert.ok(amplitude(7000) > 0.0175);
    assert.ok(amplitude(8000) < 0.0001);
  }
});

test('flush keeps the final partial frame, never repeats a submitted clip or emits a click', () => {
  for (const rate of [8000, 22050, 24000, 44100, 48000, 96000]) {
    const { cutter, feed, clips } = harness(rate);
    feed(1);
    cutter.flush();
    feed(0.08, syllables);
    cutter.flush();
    assert.equal(clips.length, 0);
    feed(0.417, syllables);
    cutter.flush();
    cutter.flush();
    assert.equal(clips.length, 1);
    const out = Math.min(rate, 24000);
    const pcm = unpack(clips[0], out);
    assert.ok(Math.abs(pcm.length - 0.417 * out) < 0.001 * out);
    assert.ok(pcm.subarray(-Math.round(0.005 * out)).some(x => Math.abs(x) > 100));
    feed(0.9, syllables);
    feed(1.4);
    cutter.flush();
    assert.equal(clips.length, 2);
    feed(0.5, syllables);
    cutter.reset();
    cutter.flush();
    assert.equal(clips.length, 2);
  }
});

test('filter drain across the hard boundary does not duplicate the last segment', () => {
  const { cutter, feed, clips } = harness(48000);
  feed(27.99975, syllables);
  assert.equal(clips.length, 0);
  cutter.flush();
  assert.equal(clips.length, 1);
  assert.equal(clips[0].seconds, 28);
});

test('worklet posts last WAV before acknowledgement, then ignores later input', async () => {
  let Mic;
  const events = [];
  globalThis.sampleRate = 24000;
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.port = { postMessage(data, transfer) { events.push(structuredClone(data, { transfer })); } };
    }
  };
  globalThis.registerProcessor = (name, ctor) => {
    assert.equal(name, 'mic-cutter');
    Mic = ctor;
  };
  try {
    await import('../web/cutter.js');
    const mic = new Mic();
    const send = data => mic.port.onmessage({ data });
    const input = [[Float32Array.from({ length: 12000 }, (_, i) => syllables(i / 24000))]];
    send(5);
    assert.equal(mic.process(input), true);
    send('flush');
    assert.equal(events[0].generation, 5);
    unpack(events[0], 24000);
    assert.deepEqual(events[1], { flushed: true });
    send(6);
    assert.equal(mic.process(input), false);
    send('flush');
    assert.equal(events.length, 2);
    const silent = new Mic();
    silent.port.onmessage({ data: 'flush' });
    assert.deepEqual(events.slice(2), [{ flushed: true }]);
  } finally {
    delete globalThis.sampleRate;
    delete globalThis.AudioWorkletProcessor;
    delete globalThis.registerProcessor;
  }
});

function marker(rate, seconds, value) {
  const length = Math.round(seconds * rate);
  const wav = new ArrayBuffer(44 + length * 2);
  waveHeader(wav, rate, length);
  new Int16Array(wav, 44).fill(value);
  return wav;
}

function combined(result, rate) {
  return unpack({ ...result, seconds: (result.wav.byteLength - 44) / rate / 2 }, rate, 360);
}

test('whole-call input is validated, isolated by rate, and discarded on clear', () => {
  const audio = new LongAudio();
  assert.equal(audio.finish(), null);
  audio.add(marker(8000, 1, 0));
  assert.equal(audio.finish(), null);
  assert.throws(() => audio.add(new ArrayBuffer(32)));
  assert.throws(() => audio.add(marker(48000, 1, 1)));
  const stereo = marker(24000, 1, 20);
  new DataView(stereo).setUint16(22, 2, true);
  assert.throws(() => audio.add(stereo));
  audio.add(marker(16000, 1, 100));
  assert.throws(() => audio.add(marker(24000, 1, 200)));
  audio.clear();
  assert.equal(audio.finish(), null);
  audio.add(marker(24000, 1, 50));
  assert.ok(combined(audio.finish(), 24000).every(x => x === 50));
  assert.equal(audio.finish(), null);
});

test('separate utterances preserve every PCM sample and their natural rate', () => {
  for (const rate of [8000, 16000, 22050, 24000]) {
    const audio = new LongAudio();
    const { cutter, feed, clips } = harness(rate);
    feed(1, syllables);
    feed(1.4);
    feed(0.8, syllables);
    cutter.flush();
    assert.equal(clips.length, 2);
    for (const clip of clips) audio.add(clip.wav);
    const result = audio.finish();
    assert.equal(result.sampled, false);
    const pcm = combined(result, rate);
    const first = unpack(clips[0], rate), last = unpack(clips[1], rate);
    assert.deepEqual(pcm.subarray(0, first.length), first);
    assert.deepEqual(pcm.subarray(-last.length), last);
    const gap = pcm.subarray(first.length, -last.length);
    assert.ok(gap.length > 0 && gap.length <= 0.25 * rate && gap.every(x => x === 0));
  }
});

test('exactly six minutes keep all utterances within the single upload budget', () => {
  const audio = new LongAudio();
  for (let i = 1; i <= 18; i++) audio.add(marker(24000, 20, i));
  const result = audio.finish();
  assert.equal(result.sampled, false);
  const pcm = combined(result, 24000);
  assert.equal(result.wav.byteLength, 17280044);
  for (let i = 0; i < 18; i++) {
    assert.ok(pcm.subarray(i * 480000, (i + 1) * 480000).every(x => x === i + 1));
  }
});

test('long calls retain chronological multi-second excerpts spanning the entire call', () => {
  const audio = new LongAudio();
  const rate = 8000;
  for (let i = 1; i <= 240; i++) {
    audio.add(marker(rate, 12, i));
    assert.ok(audio.kept <= 360 * rate);
  }
  const result = audio.finish();
  assert.equal(result.sampled, true);
  const pcm = combined(result, rate);
  const tags = [];
  for (let i = 0; i < pcm.length;) {
    if (!pcm[i]) { i++; continue; }
    if (i > 0) assert.equal(pcm[i - 1], 0);
    const tag = pcm[i];
    tags.push(tag);
    const excerpt = pcm.subarray(i, i + 12 * rate);
    assert.equal(excerpt.length, 12 * rate);
    assert.ok(excerpt.every(x => x === tag));
    i += excerpt.length;
  }
  assert.ok(tags.length >= 25);
  assert.equal(tags[0], 1);
  assert.equal(tags.at(-1), 240);
  assert.ok(tags.slice(1).every((v, i) => v > tags[i] && v - tags[i] < 25));
  assert.equal(audio.finish(), null);
  audio.add(marker(rate, 1, 1));
  assert.equal(audio.finish().sampled, false);
});
