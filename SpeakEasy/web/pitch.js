// Monophonic singing estimates. Zero means no reliable pitch, not a held note.
// Worker messages contain only local samples/contours. No audio leaves the app.
const HOP = 0.03, LOW = 62, HIGH = 1325;
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const midi = hz => 69 + 12 * Math.log2(hz / 440);
const unit = x => clamp(x, 0, 1);
const percentile = (sorted, p) => sorted[Math.floor((sorted.length - 1) * p)] || 0;
function median(values) {
  if (!values.length) return 0;
  values.sort((a, b) => a - b);
  const i = values.length >> 1;
  return values.length % 2 ? values[i] : (values[i - 1] + values[i]) / 2;
}

// Integer decimation keeps the original time axis. Low-pass before dropping
// samples; a gentle high-pass removes DC, rumble and some backing-track bass.
function prepare(input, rate, mixed) {
  const stride = Math.max(1, Math.floor(rate / 8000)), fs = rate / stride;
  const radius = stride > 1 ? stride * 8 : 0;
  const filter = new Float64Array(radius * 2 + 1);
  let sum = 0;
  for (let i = -radius; i <= radius; ++i) {
    const t = Math.PI * i;
    filter[i + radius] = i ? Math.sin(0.88 * t / stride) / t * (0.5 + 0.5 * Math.cos(t / radius))
      : 0.88 / stride;
    sum += filter[i + radius];
  }
  const x = new Float32Array(Math.ceil(input.length / stride));
  const pole = Math.exp(-2 * Math.PI * (mixed ? 110 : 45) / fs);
  let previous = 0, hp = 0;
  for (let i = 0; i < x.length; ++i) {
    const offset = i * stride - radius;
    let sample = 0;
    for (let j = Math.max(0, -offset), end = Math.min(filter.length, input.length - offset); j < end; ++j)
      sample += filter[j] * input[offset + j];
    sample = sample / sum || 0;
    hp = sample - previous + pole * hp;
    previous = sample;
    x[i] = hp;
  }
  return { x, fs };
}

// Reuse FFT tables and scratch space across the song. The 80 ms Hann window
// captures five periods even for a low C. Zero padding improves peak positions.
class Spectrum {
  constructor(fs) {
    this.fs = fs;
    const width = Math.round(fs * 0.04) * 2;
    const n = this.n = 2 ** Math.ceil(Math.log2(2 * width));
    this.window = Float64Array.from({ length: width }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * i / width));
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.power = new Float64Array(n / 2);
    this.cos = Float64Array.from(this.power, (_, i) => Math.cos(-2 * Math.PI * i / n));
    this.sin = Float64Array.from(this.power, (_, i) => Math.sin(-2 * Math.PI * i / n));
    this.reverse = new Uint16Array(n);
    for (let i = 1; i < n; i++)
      this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * n / 2);
  }

  peaks(x, center) {
    const { fs, n, window, reverse, re, im, power, cos, sin } = this;
    const width = window.length, start = center - width / 2;
    re.fill(0);
    im.fill(0);
    let energy = 0, core = 0;
    for (let i = 0; i < width; ++i) {
      const raw = x[start + i] || 0;
      const y = raw * window[i];
      energy += y * y;
      if (i >= width * .35 && i < width * .65) core += raw * raw;
      re[reverse[i]] = y;
    }
    this.level = Math.sqrt(core / (width * .3));
    if (this.level < 0.00012 || !energy) return [];
    for (let half = 1; half < n; half *= 2) {
      const step = n / (2 * half);
      for (let base = 0; base < n; base += half * 2) {
        for (let i = base, t = 0; i < base + half; ++i, t += step) {
          const j = i + half;
          const a = re[j] * cos[t] - im[j] * sin[t];
          const b = re[j] * sin[t] + im[j] * cos[t];
          re[j] = re[i] - a;
          im[j] = im[i] - b;
          re[i] += a;
          im[i] += b;
        }
      }
    }
    // For a single steady sinusoid under a Hann window, peak^2 / energy
    // approaches width/3. This normalizes the acoustic evidence across levels.
    const top = Math.min(n / 2 - 2, Math.floor(3900 * n / fs));
    const norm = 3 / (width * energy);
    for (let i = 0; i <= top + 1; ++i) power[i] = (re[i] ** 2 + im[i] ** 2) * norm;
    const peaks = [];
    for (let i = Math.max(1, Math.floor(LOW * n / fs)); i <= top; ++i) {
      if (power[i] < .002 || power[i - 1] >= power[i] || power[i] < power[i + 1]) continue;
      const a = Math.log(power[i - 1] + 1e-14), b = Math.log(power[i]), c = Math.log(power[i + 1] + 1e-14);
      const d = .5 * (a - c) / (a - 2 * b + c);
      peaks.push({ hz: (i + d) * fs / n, power: Math.exp(b - .25 * d * (a - c)) });
    }
    peaks.sort((a, b) => b.power - a.power);
    return peaks.slice(0, 18);
  }
}

// Evaluate the fractional period directly, independently of the spectral fit.
function periodicity(x, center, fs, hz) {
  const period = fs / hz, lag = Math.floor(period), fraction = period - lag;
  const half = Math.round(.028 * fs);
  let dot = 0, energy = 0;
  const last = Math.min(x.length - lag - 1, center + half - (lag >> 1));
  for (let i = Math.max(0, center - half - (lag >> 1)); i < last; ++i) {
    const a = x[i], b = x[i + lag] * (1 - fraction) + x[i + lag + 1] * fraction;
    dot += a * b;
    energy += a * a + b * b;
  }
  return energy ? unit(2 * dot / energy) : 0;
}

function candidates(peaks, x, center, fs, mixed) {
  if (!peaks.length) return [];
  const hypotheses = [], seen = [];
  // Test subharmonics of strong partials. A single peak at 2f is never
  // evidence of f unless the other partials also support that fundamental.
  for (let k = 0; k < Math.min(8, peaks.length); ++k) {
    for (let h = 1; h <= 8; ++h) {
      const f = peaks[k].hz / h;
      if (f < LOW) break;
      if (f > HIGH || seen.some(v => Math.abs(v - f) < .006 * f)) continue;
      seen.push(f);
      let total = 0, salience = 0, fundamental = 0, second = 0, third = 0;
      let count = 0, adjacent = false, mask = 0;
      let frequency = 0, weights = 0;
      for (const p of peaks) {
        const harmonic = Math.round(p.hz / f);
        if (!harmonic || harmonic > 14 || (mask & (1 << harmonic))) continue;
        const distance = Math.abs(p.hz - harmonic * f) / Math.max(5, p.hz * .014);
        if (distance >= 1) continue;
        const weight = p.power * (1 - distance * distance);
        if (weight < .002) continue;
        total += weight;
        salience += Math.sqrt(weight) / Math.sqrt(harmonic);
        if (harmonic === 1) fundamental = weight;
        if (harmonic === 2) second = weight;
        if (harmonic === 3) third = weight;
        if (mask & (5 << (harmonic - 1))) adjacent = true;
        mask |= 1 << harmonic;
        count++;
        const precision = weight * Math.min(4, harmonic);
        frequency += precision * p.hz / harmonic;
        weights += precision;
      }
      if (total < .29 || (fundamental < .006 && !adjacent)) continue;
      if (mixed && fundamental < .006 && count < 3 && !(second > .55 && third > .025)) continue;
      const hz = frequency / weights;
      // In a mix, unrelated chord tones can line up with high multiples of a
      // spurious bass note. Prefer support from the first two partials.
      const score = .82 * unit(total) + .10 * Math.min(1.6, salience) + (count > 1 ? .08 : 0)
        + (mixed ? .18 * unit((fundamental + second) / .55) : 0);
      hypotheses.push({ hz, score, total: unit(total) });
    }
  }
  hypotheses.sort((a, b) => b.score - a.score);
  const choices = [];
  for (const c of hypotheses) {
    const note = midi(c.hz);
    if (choices.some(other => Math.abs(other.note - note) < .32)) continue;
    const similarity = periodicity(x, center, fs, c.hz);
    const confidence = mixed ? .82 * c.total + .18 * similarity : .55 * c.total + .45 * similarity;
    if (confidence < .40) continue;
    choices.push({ note, score: c.score + (mixed ? .08 : .23) * similarity, confidence });
    if (choices.length === 4) break;
  }
  choices.sort((a, b) => b.score - a.score);
  for (let k = 0; k < choices.length; ++k) {
    const c = choices[k], rival = choices[k ? 0 : 1];
    if (rival) {
      const gap = c.score - rival.score;
      const octave = Math.abs(Math.abs(c.note - rival.note) - 12) < .4;
      c.confidence *= 1 - (octave ? .17 : .42) * unit(1 - gap / .13);
    }
  }
  return choices;
}

// Viterbi over competing fundamentals. A short, isolated jump by an octave
// needs stronger evidence than continuing an existing contour.
function follow(frames, levels, mixed) {
  const notes = new Float32Array(frames.length), confidence = new Float32Array(frames.length);
  const floor = Math.max(.00012, percentile(levels.slice().sort(), .93) * .028);
  let previous = [];
  function commit(index) {
    if (!previous.length) return;
    let best = previous.reduce((a, b) => a.path > b.path ? a : b);
    while (best) {
      if (best.confidence >= (mixed ? .52 : .50)) {
        notes[index] = best.note;
        confidence[index] = best.confidence;
      }
      best = best.from;
      index--;
    }
  }
  for (let i = 0; i < frames.length; ++i) {
    const next = levels[i] < floor ? [] : frames[i];
    if (!next.length) commit(i - 1);
    for (const candidate of next) {
      candidate.path = previous.length ? -Infinity : candidate.score;
      for (const prior of previous) {
        const delta = Math.abs(prior.note - candidate.note);
        const cost = Math.min(.22, .04 * delta) + (Math.abs(delta - 12) < .7 ? .22 : 0);
        const path = prior.path + candidate.score - cost;
        if (path > candidate.path) { candidate.path = path; candidate.from = prior; }
      }
    }
    previous = next;
  }
  commit(frames.length - 1);
  for (let i = 1; i < notes.length - 1; ++i) {
    if (!notes[i]) continue;
    const a = notes[i - 1], b = notes[i + 1];
    if ((!a && !b) || (a && b && Math.abs(a - b) < .6 && Math.abs(a - notes[i]) > 2)) {
      notes[i] = confidence[i] = 0;
    }
  }
  return { midi: notes, confidence };
}

function estimate(input, sampleRate, mixed, progress) {
  if (!(input instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000)
    throw new Error('请提供有效的单声道音频。');
  const { x, fs } = prepare(input, sampleRate, mixed);
  const duration = input.length / sampleRate, length = Math.ceil(duration / HOP);
  const spectrum = new Spectrum(fs), frames = new Array(length), levels = new Float32Array(length);
  const interval = Math.max(32, Math.ceil(length / 100));
  progress(.04);
  for (let i = 0; i < length; ++i) {
    const center = Math.round(i * HOP * fs);
    frames[i] = candidates(spectrum.peaks(x, center), x, center, fs, mixed);
    levels[i] = spectrum.level;
    if (!(i % interval)) progress(.04 + .92 * i / length);
  }
  return { duration, hop: HOP, ...follow(frames, levels, mixed) };
}

// A slow, steady glide may stay near one pitch within an individual frame.
// Reject a strong local linear trend, not an oscillating vibrato of equal size.
function sliding(raw, index, hop) {
  const radius = Math.max(3, Math.round(.15 / hop));
  let n = 0, sx = 0, sy = 0, xx = 0, yy = 0, xy = 0;
  for (let x = -radius; x <= radius; x++) {
    const value = raw[index + x];
    if (!value || Math.abs(value - raw[index]) > 1.4) continue;
    const y = value - raw[index];
    n++;
    sx += x;
    sy += y;
    xx += x * x;
    yy += y * y;
    xy += x * y;
  }
  const slope = n * xy - sx * sy, variance = n * xx - sx * sx;
  return n >= radius + 1 && Math.abs(slope) > 1.2 * hop * variance &&
    slope * slope > .72 * variance * (n * yy - sy * sy);
}

// Use an approximately 210 ms centre for the comparison, leaving the original
// trajectory for display. Don't grade attacks, releases, slides or note changes.
function contour(track, start = 0, end = track.midi.length) {
  const n = end - start;
  const raw = new Float32Array(n), confidence = new Float32Array(n);
  const pitch = new Float32Array(n), stable = new Uint8Array(n);
  let first = n, last = -1;
  const voiced = [];
  for (let i = 0; i < n; ++i) {
    const note = track.midi[start + i], c = track.confidence?.[start + i] ?? 1;
    if (!(note > 0 && note < 128 && c >= .45)) continue;
    raw[i] = note;
    confidence[i] = unit(c);
    first = Math.min(first, i);
    last = i;
    voiced.push(note);
  }
  const radius = Math.max(2, Math.round(.09 / track.hop));
  for (let i = first; i <= last; ++i) {
    if (!raw[i]) continue;
    let sum = 0, weight = 0, lo = raw[i], hi = raw[i];
    for (let j = Math.max(0, i - radius); j <= Math.min(n - 1, i + radius); ++j) {
      if (!raw[j]) continue;
      lo = Math.min(lo, raw[j]);
      hi = Math.max(hi, raw[j]);
      if (Math.abs(raw[j] - raw[i]) <= 1.6) {
        sum += raw[j] * confidence[j];
        weight += confidence[j];
      }
    }
    pitch[i] = sum / weight;
    if (raw[i - 1] && raw[i + 1] && hi - lo < 1.85) stable[i] = 1;
  }
  const d = Math.max(1, radius - 1);
  for (let i = first; i <= last; ++i) {
    if (!pitch[i - d] || !pitch[i + d] || Math.abs(pitch[i - d] - pitch[i + d]) > .46 ||
        sliding(raw, i, track.hop)) stable[i] = 0;
  }
  return { raw, confidence, pitch, stable, first, last, voiced };
}

function halve(a) {
  const b = new Float32Array(Math.ceil(a.length / 2));
  for (let i = 0; i < b.length; ++i) {
    const l = a[2 * i], r = a[2 * i + 1];
    b[i] = l && r && Math.abs(l - r) <= 1.5 ? .5 * (l + r) : l || r || 0;
  }
  return b;
}

// A full-song quadratic DTW matrix is impractical. Align a coarse contour
// first, then search a narrow, connected band around its path at each level.
// The cost saturates on mistakes instead of moving them to a different verse.
function warp(a, b, offset, previous) {
  const n = a.length, m = b.length;
  const starts = new Int32Array(n), back = new Array(n);
  let prior = new Float64Array(m), row = new Float64Array(m);
  let prevLeft = 0, prevRight = 0;
  for (let i = 0; i < n; ++i) {
    const linear = i * (m - 1) / Math.max(1, n - 1);
    const guess = previous ? Math.round(previous[i >> 1] * 2) : 0;
    const left = starts[i] = previous ? Math.max(0, Math.min(prevRight, guess - 22)) : 0;
    const right = previous && i !== n - 1 ? Math.min(m - 1, guess + 22) : m - 1;
    const trace = back[i] = new Uint8Array(right + 1 - left);
    for (let j = left; j <= right; ++j) {
      let cost;
      if (!a[i] || !b[j]) cost = a[i] === b[j] ? 0 : 1.7;
      else {
        const distance = Math.abs(a[i] + offset - b[j]);
        cost = Math.min(1.85, Math.max(0, distance - .16) * .72);
      }
      cost += .2 * Math.abs(j - linear) / m;
      let best = i && j > prevLeft && j - 1 <= prevRight ? prior[j - 1] : Infinity;
      let direction = 0;
      if (i && j >= prevLeft && j <= prevRight && prior[j] + .34 < best) {
        best = prior[j] + .34;
        direction = 1;
      }
      if (j > left && row[j - 1] + .34 < best) {
        best = row[j - 1] + .34;
        direction = 2;
      }
      row[j] = cost + (i || j ? best : 0);
      trace[j - left] = direction;
    }
    [prior, row] = [row, prior];
    prevLeft = left;
    prevRight = right;
  }
  const map = new Float32Array(n);
  let j = m - 1;
  for (let i = n - 1; i >= 0; --i) {
    const last = j;
    while (back[i][j - starts[i]] === 2) --j;
    map[i] = .5 * (j + last);
    if (back[i][j - starts[i]] === 0) --j;
  }
  return map;
}

function align(ref, take, offset, progress) {
  // Retain a little silence as an alignment anchor. If the last note was
  // skipped, don't force the preceding sung note to fill that empty space.
  for (const contour of [ref, take]) {
    contour.first = Math.max(0, contour.first - 35);
    contour.last = Math.min(contour.pitch.length - 1, contour.last + 35);
  }
  let a = ref.pitch.subarray(ref.first, ref.last + 1), b = take.pitch.subarray(take.first, take.last + 1);
  if (!a.length || !b.length) return null;
  const levels = [[a, b]];
  while (Math.max(a.length, b.length) > 300) {
    a = halve(a);
    b = halve(b);
    levels.push([a, b]);
  }
  let map;
  for (let i = levels.length - 1; i >= 0; --i) {
    map = warp(levels[i][0], levels[i][1], offset, map);
    progress(.1 + .72 * (1 - i / levels.length));
  }
  return map;
}

// A median pitch alone can jump a full octave if the singer holds the higher
// of two notes slightly longer. Compare the distributions at multiple ranks.
function register(reference, take, transpose) {
  if (!reference.length || !take.length) return { octave: 0, bias: 0 };
  reference.sort((a, b) => a - b);
  take.sort((a, b) => a - b);
  const differences = [];
  for (let k = 1; k < 20; ++k)
    differences.push(percentile(take, k / 20) - percentile(reference, k / 20) - transpose);
  const bias = median(differences);
  const consistent = differences.filter(x => Math.abs(x - bias) < .55).length >= 11;
  return { octave: Math.round(bias / 12) || 0, bias: consistent ? bias : null };
}

function deviations(result, takeDuration) {
  const { cents, times, takeTimes, hop, end, confidence } = result;
  const issues = [];
  const minFrames = Math.ceil(.24 / hop);
  for (let i = 0; i < cents.length;) {
    if (!(Math.abs(cents[i]) > 50)) { ++i; continue; }
    const sign = Math.sign(cents[i]), begin = i;
    let strength = 0;
    while (i < cents.length && cents[i] * sign > 50) {
      strength += confidence[i];
      ++i;
    }
    const takeStart = takeTimes[begin], takeEnd = Math.min(takeDuration, takeTimes[i - 1] + hop);
    if (i - begin < minFrames || takeEnd - takeStart < .14) continue;
    issues.push({
      start: times[begin], end: Math.min(end, times[i - 1] + hop), takeStart, takeEnd,
      cents: median(cents.slice(begin, i)), direction: sign > 0 ? 'high' : 'low',
      confidence: strength / (i - begin)
    });
  }
  return issues;
}

function compare(reference, take, options, progress) {
  const { start = 0, end = reference.duration, transpose = 0, octave = 'auto' } = options;
  const hop = reference.hop;
  if (!(hop > 0 && take.hop > 0 && Number.isFinite(start) && Number.isFinite(end) && end > start &&
        Number.isFinite(transpose) && (octave === 'auto' || octave === 'strict' || Number.isInteger(octave))))
    throw new Error('请检查片段时间和移调设置。');
  const from = clamp(start, 0, reference.duration), to = clamp(end, 0, reference.duration);
  const first = Math.min(reference.midi.length, Math.ceil(from / hop - 1e-7));
  const last = Math.min(reference.midi.length, Math.ceil(to / hop - 1e-7));
  const r = contour(reference, first, last), t = contour(take);
  const registerFit = register(r.voiced, t.voiced, transpose);
  const shift = octave === 'auto' ? registerFit.octave : octave === 'strict' ? 0 : octave;
  const offset = shift * 12 + transpose;
  progress(.1);
  // A brief take cannot support a whole song. Never stretch one vowel into
  // many "wrong" notes. A systematic key difference helps match the timing
  // only; actual cents are measured against the user's chosen transposition.
  const span = (t.last - t.first + 1) * take.hop / ((r.last - r.first + 1) * hop);
  const ratio = t.voiced.length * take.hop / (r.voiced.length * hop);
  const map = span > .33 && span < 3 && ratio > .3 && ratio < 3.3
    ? align(r, t, transpose + (registerFit.bias ?? shift * 12), progress) : null;
  const n = last - first;
  const result = {
    start: from, end: to, transpose, octave: shift, hop,
    times: new Float32Array(n), takeTimes: new Float32Array(n), reference: new Float32Array(n),
    sung: new Float32Array(n), cents: new Float32Array(n).fill(NaN), confidence: new Float32Array(n)
  };
  const errors = [];
  let good = 0;
  for (let i = 0; i < n; ++i) {
    result.times[i] = (first + i) * hop;
    if (r.raw[i]) result.reference[i] = r.raw[i] + offset;
    const index = i - r.first;
    let j;
    if (!map) j = i * hop / take.hop;
    else if (index < 0) j = t.first + index * hop / take.hop;
    else if (index >= map.length) j = t.last + (index - map.length + 1) * hop / take.hop;
    else j = t.first + map[index];
    const present = j >= 0 && j < t.raw.length;
    j = clamp(Math.round(j), 0, Math.max(0, t.raw.length - 1));
    result.takeTimes[i] = j * take.hop;
    if (present) result.sung[i] = t.raw[j] || 0;
    if (!map || !r.stable[i] || !t.stable[j]) continue;
    const error = 100 * (t.pitch[j] - r.pitch[i] - offset);
    result.confidence[i] = Math.min(r.confidence[i], t.confidence[j]);
    result.cents[i] = error;
    errors.push(error);
    if (Math.abs(error) <= 50) ++good;
  }
  result.issues = deviations(result, take.duration);
  result.stats = {
    referenceSeconds: Math.min(to - from, r.voiced.length * hop),
    matchedSeconds: Math.min(to - from, errors.length * hop),
    coverage: r.voiced.length ? errors.length / r.voiced.length : 0,
    inTune: errors.length ? good / errors.length : null,
    medianAbsCents: errors.length ? median(errors.map(Math.abs)) : null,
    biasCents: errors.length ? median(errors) : null
  };
  return result;
}

// Node tests use the same implementation directly. Browsers run each job in a
// dedicated worker so cancellation stops the CPU work and frees its buffers.
async function run(operation, args, { signal, onProgress }) {
  const progress = value => { onProgress?.(value); signal?.throwIfAborted(); };
  signal?.throwIfAborted();
  progress(0);
  if (typeof document === 'undefined' || typeof Worker === 'undefined') {
    const value = (operation === 'estimate' ? estimate : compare)(...args, progress);
    progress(1);
    return value;
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./pitch-worker.js', import.meta.url), { type: 'module' });
    function stop() {
      worker.onmessage = worker.onerror = null;
      worker.terminate();
      signal?.removeEventListener('abort', abort);
    }
    function fail(error) { stop(); reject(error); }
    function abort() { fail(signal.reason); }
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => {
      if (data.error) return fail(new Error(data.error));
      if (data.result) { stop(); resolve(data.result); return; }
      try { if (data.progress > 0) progress(data.progress); }
      catch (err) { fail(err); }
    };
    worker.onerror = () => fail(new Error('本机音高分析未能启动，请重新打开应用。'));
    try { worker.postMessage({ operation, args }); }
    catch (err) { fail(err); }
  });
}

export function analyzePitch(samples, sampleRate, options = {}) {
  return run('estimate', [samples, sampleRate, !!options.mixed], options);
}

export function comparePitch(reference, take, options = {}) {
  const { start, end, transpose, octave } = options;
  return run('compare', [reference, take, { start, end, transpose, octave }], options);
}
