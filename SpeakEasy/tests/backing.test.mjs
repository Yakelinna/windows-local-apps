import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { BackingProcessor, makeBacking } from '../web/backing.js';

const tau = Math.PI * 2;
const tone = (hz, t, phase = 0) => Math.sin(tau * hz * t + phase);
const rms = (x, ref) => {
  let energy = 0;
  for (let i = 0; i < x.length; i++) energy += (x[i] - (ref?.[i] ?? 0)) ** 2;
  return Math.sqrt(energy / x.length);
};

// All sounds are generated numerically. The isolated instrumental channels
// provide a known target instead of using a real recording or listening test.
function mixture(rate = 24000, seconds = 4, moving = false) {
  const n = Math.round(rate * seconds);
  const left = new Float32Array(n), right = left.slice(), a = left.slice(), b = left.slice();
  let phase = 0;
  for (let i = 0; i < n; i++) {
    const t = i / rate;
    phase += tau / rate * (moving ? 215 + 6 * tone(5.3, t) + 7 * tone(1.2, t) : 238);
    const voice = .27 * (Math.sin(phase) + .42 * Math.sin(2 * phase) + .175 * Math.sin(3 * phase))
      * (.8 + .2 * tone(3, t));
    const broad = .14 * tone(56, t) + .04 * tone(Math.min(9600, rate * .48), t);
    const guitar = .15 * tone(362, t), piano = .19 * tone(645, t);
    a[i] = broad + guitar + .22 * piano;
    b[i] = broad + piano + .14 * guitar;
    left[i] = a[i] + voice;
    right[i] = b[i] + (moving ? .95 : 1) * voice;
  }
  return { left, right, a, b };
}

function amplitude(samples, hz, rate = 24000) {
  let x = 0, y = 0;
  for (let i = 0; i < samples.length; i++) {
    const phase = tau * hz * i / rate;
    x += samples[i] * Math.cos(phase);
    y += samples[i] * Math.sin(phase);
  }
  return 2 * Math.hypot(x, y) / samples.length;
}

test('attenuates a centred harmonic lead while preserving panned instruments, bass and treble', async () => {
  const { left, right, a, b } = mixture();
  const out = await makeBacking(left, right, 24000);
  for (const [original, backing, target] of [[left, out.left, a], [right, out.right, b]]) {
    assert.equal(backing.length, original.length);
    assert.ok(rms(backing, target) < .055 * rms(original, target));
    for (const hz of [238, 476, 714])
      assert.ok(amplitude(backing, hz) < .05 * amplitude(original, hz));
    for (const hz of [56, 362, 645, 9600])
      assert.ok(Math.abs(amplitude(backing, hz) / amplitude(original, hz) - 1) < .01);
  }
  const difference = (l, r) => l.map((v, i) => v - r[i]);
  assert.ok(rms(difference(left, right), difference(out.left, out.right)) < 1e-7);
});

test('vibrato, different channel levels, arbitrary end sample, multiple rates', async () => {
  for (const rate of [16000, 22050, 24000, 44100, 48000]) {
    const { left, right, a, b } = mixture(rate, 2.71, true);
    const original = left.slice();
    const out = await makeBacking(left, right, rate);
    assert.deepEqual(left, original);
    assert.equal(out.left.length, left.length);
    assert.equal(out.right.length, right.length);
    assert.ok(rms(out.left, a) < .13 * rms(left, a));
    assert.ok(rms(out.right, b) < .13 * rms(right, b));
  }
});

test('equal-level stereo content with a phase difference remains stereo', async () => {
  const n = 24000 * 2;
  const left = Float32Array.from({ length: n }, (_, i) => .21 * tone(400, i / 24000));
  const right = Float32Array.from({ length: n }, (_, i) => .21 * tone(400, i / 24000, Math.PI / 2));
  const out = await makeBacking(left, right, 24000);
  assert.ok(rms(out.left, left) < .001 && rms(out.right, right) < .001);
});

test('preserves percussive attacks at the start, across transfer boundaries and at the very last sample', async () => {
  const n = 3 * 24000 + 23;
  const left = Float32Array.from({ length: n }, (_, i) => .05 * tone(331, i / 24000));
  const right = Float32Array.from({ length: n }, (_, i) => .05 * tone(565, i / 24000));
  const attacks = [0, 2387, 49152, n - 1];
  for (const i of attacks) { left[i] += .55; right[i] += .55; }
  const out = await makeBacking(left, right, 24000);
  for (const i of attacks) {
    assert.ok(out.left[i] > .38 && out.right[i] > .38);
    if (i > 0) assert.ok(Math.abs(out.left[i - 1]) < .15);
  }
  // Compare a single contiguous transform to the actual chunked pipeline.
  const removed = new BackingProcessor(24000).push(left, right, true);
  assert.equal(removed.length, n);
  assert.deepEqual(out.left, left.map((v, i) => v - removed[i]));
});

test('one global gain trims peaks without changing the stereo balance over time', async () => {
  const { left, right } = mixture();
  left[6000] = 1.6;
  const out = await makeBacking(left, right, 24000);
  let peak = 0;
  for (let i = 0; i < left.length; ++i) peak = Math.max(peak, Math.abs(out.left[i]), Math.abs(out.right[i]));
  assert.ok(peak <= .986 && peak >= .984);
  const gain = (out.left[6000] - out.right[6000]) / (left[6000] - right[6000]);
  for (let i = 0; i < left.length; i += 29)
    assert.ok(Math.abs((out.left[i] - out.right[i]) - gain * (left[i] - right[i])) < 1e-6);
});

test('mono, duplicate channels with gain changes, near mono and silence are explicitly declined', async () => {
  const { left } = mixture(24000, .4);
  for (const right of [null, left, left.slice(), left.map(x => .72 * x),
      left.map((x,i) => .83 * x + .002 * Math.sin(i)), new Float32Array(left.length)]) {
    await assert.rejects(makeBacking(left, right, 24000), { code: 'MONO', message: /独立伴奏.*关闭/ });
  }
  await assert.rejects(makeBacking(new Float32Array(2400), new Float32Array(2400), 24000), { code: 'MONO' });
  await assert.rejects(makeBacking(left, left.subarray(1), 24000), TypeError);
  await assert.rejects(makeBacking(left, left.slice(), 1000), RangeError);
  const bad = left.slice();
  bad[100] = NaN;
  await assert.rejects(makeBacking(left, bad, 24000), /无效样本/);
});

test('module worker, transferable copies, progress and cancellation', async () => {
  // Adapt only the Worker message API. The DSP and worker entry point run in a
  // separate JS isolate with the same transfer semantics as the browser.
  const { left, right } = mixture(24000, 4.5);
  const snapshot = left.slice(), snapshotR = right.slice();
  const expected = await makeBacking(left, right, 24000);
  let active = 0;
  globalThis.Worker = class {
    constructor(url) {
      const source = [
        "import { parentPort } from 'node:worker_threads';",
        'globalThis.self = { postMessage: (m, t) => parentPort.postMessage(m, t) };',
        'await import(' + JSON.stringify(url.href) + ');',
        "parentPort.on('message', data => self.onmessage({data}));"
      ].join('\n');
      this.worker = new NodeWorker(new URL('data:text/javascript,' + encodeURIComponent(source)));
      this.worker.on('message', data => this.onmessage?.({ data }));
      this.worker.on('error', err => this.onerror?.(err));
      active++;
    }
    postMessage(data, transfer) { this.worker.postMessage(data, transfer); }
    terminate() { active--; this.worker.terminate(); }
  };
  try {
    const progress = [];
    const out = await makeBacking(left, right, 24000, { onProgress: p => progress.push(p) });
    assert.deepEqual(out, expected);
    assert.deepEqual(left, snapshot);
    assert.deepEqual(right, snapshotR);
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.length > 4 && progress.every((v,i) => !i || v >= progress[i - 1]));
    const controller = new AbortController();
    await assert.rejects(makeBacking(left, right, 24000, {
      signal: controller.signal, onProgress: p => { if (p > .03) controller.abort(); }
    }), { name: 'AbortError' });
    await assert.rejects(makeBacking(left, right, 24000, { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(active, 0);
    assert.deepEqual(left, snapshot);
    assert.deepEqual(right, snapshotR);
  } finally { delete globalThis.Worker; }
});
