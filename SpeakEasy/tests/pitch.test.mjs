import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { analyzePitch, comparePitch } from '../web/pitch.js';

// Entirely synthetic fixtures. The pitch function receives progress through a
// note, allowing continuous glides without introducing oscillator phase jumps.
const tau = 2 * Math.PI;
function sing(events, { rate = 16000, mixed = false, harmonics = [1,.4,.22,.16], vibrato = 0, noise = 0 } = {}) {
  let phase = 0, random = 1234, i = 0;
  const length = events.reduce((sum, [, s]) => sum + Math.round(s * rate), 0);
  const samples = new Float32Array(length);
  for (const [pitch, duration] of events) {
    const n = Math.round(duration * rate);
    for (let j = 0; j < n; j++, i++) {
      const t = i / rate;
      let x = 0;
      if (pitch) {
        const note = (typeof pitch === 'function' ? pitch(j / n) : pitch) + vibrato * Math.sin(tau * 5.5 * t);
        phase += tau * 440 * 2 ** ((note - 69) / 12) / rate;
        for (let k = 0; k < harmonics.length; k++) x += harmonics[k] * Math.sin((k + 1) * phase);
        x *= .34 * (1 + .12 * Math.sin(tau * 3 * t)) * Math.min(1, j / (.025 * rate), (n - j) / (.03 * rate));
      }
      if (mixed) x += .105 * Math.sin(tau * 120 * t) + .12 * Math.sin(tau * 180 * t) + .09 * Math.sin(tau * 454 * t);
      if (noise) x += noise * ((random = random * 16807 % 2147483647) / 2147483647 - .5);
      samples[i] = x;
    }
  }
  return samples;
}

const analyze = (events, options = {}) => analyzePitch(sing(events, options), options.rate || 16000, options);
const tune = [[0,.7],[60,.8],[62,.75],[64,.7],[0,.4],[65,.85],[69,.5],[67,.8],[72,.85],[0,.3]];
function close(actual, expected, tolerance) {
  assert.ok(Math.abs(actual - expected) <= tolerance, actual + ' should be near ' + expected);
}
function checkNotes(track, events, tolerance = .08, fraction = .9) {
  let start = 0;
  for (const [note, duration] of events) {
    const frames = track.midi.slice(Math.ceil((start + .09) / track.hop), Math.floor((start + duration - .09) / track.hop));
    const accurate = frames.filter(x => Math.abs(x - note) <= tolerance).length;
    assert.ok(accurate >= fraction * frames.length, 'wrong pitch or rest at ' + start + ' s, expected ' + note);
    start += duration;
  }
}

test('low to high singing notes, fractional tuning, sample rates and pauses', async () => {
  const notes = [[0,.5],[36,.55],[48.71,.55],[0,.45],[65.16,.45],[75.6,.55],[84,.55],[0,.4]];
  for (const rate of [8000, 16000, 22050, 24000, 44100, 48000]) {
    const track = await analyze(notes, { rate, harmonics: [1,.4,.15], noise: .006 });
    checkNotes(track, notes);
    assert.equal(track.hop, .03);
    assert.equal(track.midi.length, track.confidence.length);
    assert.ok(track.confidence.every((c, i) => track.midi[i] ? c >= .5 && c <= 1 : c === 0));
  }
});

test('dominant second partial and missing fundamental do not force octave jumps', async () => {
  const notes = [[45,.6],[54.2,.6],[57,.65],[65,.6]];
  for (const harmonics of [[.1,1], [.06,1,.1], [0,1,.4], [.28,1,.45,.58]]) {
    checkNotes(await analyze(notes, { harmonics }), notes);
  }
});

test('dominant lead over backing tones, ambiguous chord, noise and silent input', async () => {
  const events = [[0,.5],[57,.9],[60,1],[63,1],[64,1],[67,1],[69,.8],[70,.6],[72,.9],[0,.6]];
  checkNotes(await analyze(events, { mixed: true, vibrato: .4 }), events, .68, .78);
  for (const options of [{ mixed: true }, { noise: .35 }, {}]) {
    const track = await analyze([[0, 2]], options);
    assert.ok(track.midi.filter(Boolean).length < 3);
  }
});

test('offset vocal entrance and local changes of tempo align without grading vibrato', async () => {
  const reference = await analyze(tune);
  const changed = tune.map(([m, d], i) => [m, i ? d * (i % 2 ? .73 : 1.45) : 1.4]);
  const take = await analyze(changed, { vibrato: .55, noise: .02 });
  const result = await comparePitch(reference, take);
  assert.equal(result.octave, 0);
  assert.ok(result.stats.inTune > .98 && result.stats.coverage > .52);
  assert.ok(result.stats.medianAbsCents < 10);
  assert.deepEqual(result.issues, []);
  assert.ok(result.takeTimes.every((t, i, arr) => t >= 0 && t <= take.duration && (!i || t >= arr[i - 1])));
  assert.ok(result.cents.every((c, i) => result.confidence[i] ? Number.isFinite(c) : Number.isNaN(c)));
  close(result.takeTimes[Math.round(.72 / result.hop)], 1.4, .25);
});

test('sustained sharp and flat notes produce signed cents and two separate timeline intervals', async () => {
  const ref = await analyze(tune);
  const errors = tune.map(([m, d], i) => [m + (i === 2 ? .72 : i === 7 ? -.85 : 0), d]);
  const take = await analyze(errors, { vibrato: .25, noise: .02 });
  const { issues, stats } = await comparePitch(ref, take);
  assert.equal(issues.length, 2);
  assert.deepEqual(issues.map(i => i.direction), ['high', 'low']);
  close(issues[0].cents, 72, 6);
  close(issues[1].cents, -85, 6);
  close(issues[0].start, 1.5, .2);
  close(issues[1].start, 4.7, .2);
  for (const issue of issues) {
    assert.ok(issue.confidence > .65 && issue.end - issue.start > .32);
    close(issue.start, issue.takeStart, .1);
    close(issue.end, issue.takeEnd, .1);
  }
  assert.ok(stats.inTune > .5 && stats.inTune < .85);
});

test('glides, single short excursions and strong vibrato do not become sustained mistakes', async () => {
  const ref = await analyze([[60, 1.3]]);
  for (const span of [2, 3, 4, 6]) {
    const take = await analyze([[p => 60 + (p - .5) * span, 1.3]]);
    assert.deepEqual((await comparePitch(ref, take)).issues, []);
  }
  const excursion = await analyze([[60,.6],[61.2,.11],[60,.59]]);
  assert.deepEqual((await comparePitch(ref, excursion)).issues, []);
  const vibrato = await analyze([[60,1.3]], { vibrato:.69 });
  const result = await comparePitch(ref, vibrato);
  assert.deepEqual(result.issues, []);
  assert.ok(result.stats.inTune > .95 && result.stats.coverage > .75);
});

test('automatic and strict octave modes, deliberate semitone transposition and local retake', async () => {
  const ref = await analyze(tune);
  const up = await analyze(tune.map(([m, d]) => [m && m + 14, d]));
  const auto = await comparePitch(ref, up, { transpose: 2 });
  assert.equal(auto.octave, 1);
  assert.equal(auto.stats.inTune, 1);
  const strict = await comparePitch(ref, up, { transpose: 2, octave: 'strict' });
  assert.equal(strict.octave, 0);
  close(strict.stats.biasCents, 1200, 1);
  const single = await analyze([[0,.4],[48.2,.95],[0,.3]]);
  const local = await comparePitch(ref, single, { start: 1.5, end: 2.25, transpose: -1, octave: -1 });
  assert.equal(local.issues.length, 1);
  close(local.issues[0].cents, -80, 2);
  assert.ok(local.issues[0].start >= 1.5 && local.issues[0].end <= 2.25);
  close(local.issues[0].takeStart, .4, .25);
  assert.ok(local.reference.every((x, i) => !local.confidence[i] || Math.abs(x - 49) < .5));
  assert.ok(local.times.every(t => t >= 1.5 && t < 2.25));
});

test('a longer upper note cannot flip octave detection; timing correction cannot hide a pitch shift', async () => {
  const reference = await analyze([[60,1.2],[72,1]]);
  const take = await analyze([[60,.8],[72,1.2]]);
  const changed = await comparePitch(reference, take);
  assert.equal(changed.octave, 0);
  assert.equal(changed.stats.inTune, 1);
  const scale = [60,61,62,63,64,65];
  const low = await analyze(scale.map(n => [n, .65]));
  const high = await analyze(scale.map(n => [n + 1, .65]));
  const shifted = await comparePitch(low, high);
  close(shifted.stats.biasCents, 100, 2);
  assert.equal(shifted.stats.inTune, 0);
});

test('missing, low-confidence and grossly mismatched takes do not fabricate statistics', async () => {
  const reference = await analyze(tune);
  for (const take of [await analyze([]), await analyze([[0, 5]]), await analyze([[60,.5]]),
      { ...reference, confidence: new Float32Array(reference.midi.length).fill(.1) }]) {
    const result = await comparePitch(reference, take);
    assert.equal(result.stats.coverage, 0);
    assert.equal(result.stats.inTune, null);
    assert.equal(result.stats.biasCents, null);
    assert.equal(result.stats.medianAbsCents, null);
    assert.deepEqual(result.issues, []);
  }
});

test('an omitted note remains a gap, including at phrase boundaries', async () => {
  const reference = await analyze(tune);
  for (const missing of [1, 5, 8]) {
    const take = await analyze(tune.map(([m,d],i) => [i === missing ? 0 : m,d]), { vibrato: .25 });
    const result = await comparePitch(reference, take);
    assert.deepEqual(result.issues, []);
    assert.ok(result.stats.inTune > .98 && result.stats.coverage > .5);
  }
});

test('whole-song hierarchical alignment works over many phrases at changing rates', async () => {
  const notes = [57,60,64,67,62,0,65,70,67,0,65,60,64,57,0];
  const events = Array.from({ length: 90 }, (_, i) => [notes[i % notes.length], .6 + (i % 4) * .04]);
  const take = events.map(([m,d], i) => [m, d * (.85 + .2 * Math.sin(i * .12))]);
  const result = await comparePitch(await analyze(events, { mixed: true, vibrato: .3 }),
    await analyze(take, { vibrato: .45, noise: .02 }));
  assert.ok(result.stats.inTune > .95 && result.stats.coverage > .5);
  assert.deepEqual(result.issues, []);
});

test('module worker round trip, progress, cancellation and source ownership', async () => {
  // Adapt only the message API. This loads the real worker module in a separate
  // JS isolate without browser permissions, files, network or a microphone.
  globalThis.document = {};
  globalThis.Worker = class {
    constructor(url) {
      const source = [
        "import { parentPort } from 'node:worker_threads';",
        'globalThis.self = { postMessage: (m,t) => parentPort.postMessage(m,t) };',
        'await import(' + JSON.stringify(url.href) + ');',
        "parentPort.on('message', data => self.onmessage({data}));"
      ].join('\n');
      this.worker = new NodeWorker(new URL('data:text/javascript,' + encodeURIComponent(source)));
      this.worker.on('message', data => this.onmessage?.({ data }));
      this.worker.on('error', err => this.onerror?.(err));
    }
    postMessage(data) { this.worker.postMessage(data); }
    terminate() { this.worker.terminate(); }
  };
  try {
    const progress = [];
    const samples = sing(tune);
    const ref = await analyzePitch(samples, 16000, { onProgress: p => progress.push(p) });
    assert.ok(samples.byteLength > 0);
    assert.equal(progress[0], 0);
    assert.equal(progress.at(-1), 1);
    assert.ok(progress.length > 3 && progress.every((p,i) => i === 0 || p >= progress[i - 1]));
    const result = await comparePitch(ref, ref);
    assert.equal(result.stats.inTune, 1);
    assert.ok(ref.midi.length > 0 && result.sung.length === ref.midi.length);
    const controller = new AbortController();
    await assert.rejects(analyzePitch(samples, 16000, {
      signal: controller.signal, onProgress: p => { if (p > 0) controller.abort(); }
    }), { name: 'AbortError' });
    await assert.rejects(comparePitch(ref, ref, { signal: controller.signal }), { name: 'AbortError' });
  } finally {
    delete globalThis.Worker;
    delete globalThis.document;
  }
});
