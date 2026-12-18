// Stereo centre suppression for rehearsal. This is not a stem separator:
// centred instruments may also be attenuated and wide vocals can remain.
const MONO = '这段音频是单声道或左右声道过于相似，无法可靠降低原唱。请导入独立伴奏，或关闭原曲播放。';
const monoError = () => Object.assign(new Error(MONO), { code: 'MONO' });
const sizeFor = rate => 2 ** Math.round(Math.log2(.082 * rate));
const EPS = 1e-15;

function smooth(a, b, value) {
  const t = Math.max(0, Math.min(1, (value - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// A scaled copy is still mono. Estimate AC correlation for the full selection,
// including short stereo sections that might follow a long mono introduction.
async function checkStereo(left, right, signal) {
  if (!right || right === left || !left.length) throw monoError();
  let l = 0, r = 0, ll = 0, rr = 0, lr = 0;
  for (let i = 0; i < left.length; ++i) {
    const a = left[i], b = right[i];
    l += a;
    r += b;
    ll += a * a;
    rr += b * b;
    lr += a * b;
    if ((i & 0xfffff) === 0xfffff) {
      await new Promise(resolve => setTimeout(resolve, 0));
      signal?.throwIfAborted();
    }
  }
  const n = left.length;
  ll -= l * l / n;
  rr -= r * r / n;
  lr -= l * r / n;
  if (!Number.isFinite(ll + rr)) throw new Error('音频包含无效样本，请更换音源。');
  if (Math.min(ll, rr) < n * 1e-12 || Math.abs(lr) >= .998 * Math.sqrt(ll * rr)) throw monoError();
}

// Four overlapping Hann windows, with two hops of lookahead for percussion.
// All state below is bounded by the FFT size, independent of song duration.
export class BackingProcessor {
  constructor(rate) {
    const n = this.n = sizeFor(rate), bins = n / 2 + 1;
    this.hop = n / 4;
    this.frame = this.received = this.emitted = 0;
    this.window = Float64Array.from({ length: n }, (_, i) => .5 - .5 * Math.cos(2 * Math.PI * (i + .5) / n));
    this.sin = Float64Array.from({ length: n / 2 }, (_, i) => Math.sin(-2 * Math.PI * i / n));
    this.cos = Float64Array.from({ length: n / 2 }, (_, i) => Math.cos(-2 * Math.PI * i / n));
    this.reverse = new Uint16Array(n);
    for (let i = 1; i < n; i++) this.reverse[i] = (this.reverse[i >> 1] >> 1) | ((i & 1) * n / 2);
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.mid = new Float32Array(n);
    this.side = new Float32Array(n);
    this.overlap = new Float64Array(n);
    this.band = new Float32Array(bins);
    this.diffuse = new Float32Array(bins);
    this.mask = new Float32Array(bins);
    this.mix = 1 - Math.exp(-this.hop / (.24 * rate));
    this.avgMid = new Float64Array(bins);
    this.avgSide = new Float64Array(bins);
    this.crossReal = new Float64Array(bins);
    this.crossImag = new Float64Array(bins);
    this.history = Array.from({ length: 5 }, () => ({
      real: new Float32Array(bins), imag: new Float32Array(bins),
      sideReal: new Float32Array(bins), sideImag: new Float32Array(bins),
      power: new Float32Array(bins), centre: new Float32Array(bins)
    }));
    const high = Math.min(8500, rate * .46);
    for (let i = 0; i < bins; i++) {
      const hz = rate * i / n;
      // Keep the centre of the kick/sub-bass and the top of the cymbals.
      this.band[i] = .978 * smooth(76, 125, hz) * (1 - smooth(Math.min(4600, high * .6), high, hz));
    }
  }

  fft() {
    const { n, re, im, sin, cos, reverse } = this;
    for (let i = 0; i < n; ++i) {
      const j = reverse[i];
      if (j <= i) continue;
      const a = re[i], b = im[i];
      re[i] = re[j]; im[i] = im[j];
      re[j] = a; im[j] = b;
    }
    for (let half = 1; half < n; half *= 2) {
      const step = n / (2 * half);
      for (let start = 0; start < n; start += 2 * half) {
        for (let i = start, k = 0; i < start + half; i++, k += step) {
          const j = i + half;
          const a = re[j] * cos[k] - im[j] * sin[k];
          const b = re[j] * sin[k] + im[j] * cos[k];
          re[j] = re[i] - a; im[j] = im[i] - b;
          re[i] += a; im[i] += b;
        }
      }
    }
  }

  analyse(left, right, offset, t) {
    const { n, hop, re, im, window, mid, side, diffuse } = this;
    mid.copyWithin(0, hop);
    side.copyWithin(0, hop);
    for (let i = 0; i < hop; i++) {
      const l = left[offset + i] || 0, r = right[offset + i] || 0;
      mid[n - hop + i] = .5 * (l + r);
      side[n - hop + i] = .5 * (l - r);
    }
    // Pack two real transforms into one complex FFT.
    for (let i = 0; i < n; ++i) {
      re[i] = mid[i] * window[i];
      im[i] = side[i] * window[i];
    }
    this.fft();
    const { real, imag, sideReal, sideImag, power, centre } = this.history[t % 5];
    for (let k = 0; k <= n / 2; ++k) {
      const j = (n - k) % n;
      const mr = .5 * (re[k] + re[j]), mi = .5 * (im[k] - im[j]);
      const sr = .5 * (im[k] + im[j]), si = .5 * (re[j] - re[k]);
      real[k] = mr;
      imag[k] = mi;
      sideReal[k] = sr;
      sideImag[k] = si;
      power[k] = mr * mr + mi * mi;
      // Out-of-phase energy is additional evidence for a stereo source, even
      // when the two channels have nearly identical magnitudes.
      const cross = mr * si - mi * sr;
      diffuse[k] = sr * sr + si * si + .85 * cross * cross / (power[k] + EPS);
    }
    for (let k = 1; k < n / 2; ++k) {
      const m = power[k] + .23 * (power[k - 1] + power[k + 1]);
      const s = diffuse[k] + .23 * (diffuse[k - 1] + diffuse[k + 1]);
      centre[k] = 1 - smooth(.055, .46, Math.sqrt(s / (m + EPS)));
    }
  }

  remove(t, out, offset) {
    const { n, hop, history, re, im, overlap, window, mask, band } = this;
    const { real, imag, sideReal, sideImag, power, centre } = history[t % 5];
    const { avgMid, avgSide, crossReal, crossImag, mix } = this;
    const prev = history[Math.max(0, t - 1) % 5], next = history[(t + 1) % 5];
    const earlier = history[Math.max(0, t - 2) % 5], later = history[(t + 2) % 5];
    for (let k = 1; k < n / 2; ++k) {
      if (!band[k]) continue;
      const m = power[k];
      const neighbours = .3 * (prev.power[k] + next.power[k]);
      const smoothCentre = (m * centre[k] + .3 *
        (prev.power[k] * prev.centre[k] + next.power[k] * next.centre[k])) / (m + neighbours + EPS);
      let burst = 0;
      if (k >= 5 && k <= n / 2 - 5) {
        // A short, broadband onset is more likely to be a drum than a vowel.
        // Only protect it where energy also spreads across nearby frequencies.
        const broad = Math.min(power[k - 3] + power[k + 3], power[k - 5] + power[k + 5]);
        const prior = .5 * (earlier.power[k] + later.power[k]);
        burst = smooth(.04, .9, broad / (m + EPS)) * smooth(.1, .9, (m - prior) / (m + EPS));
      }
      mask[k] = band[k] * Math.min(centre[k] * 1.08, .5 * (centre[k] + smoothCentre)) * (1 - .83 * burst);
    }
    re[0] = im[0] = re[n / 2] = im[n / 2] = 0;
    for (let k = 1; k < n / 2; ++k) {
      // A real-valued soft mask leaves the original complex phase intact.
      const g = .8 * mask[k] + .1 * (mask[k - 1] + mask[k + 1]);
      const a = real[k], b = imag[k], c = sideReal[k], d = sideImag[k];
      let removeRe = a * g, removeIm = b * g;
      // When a sustained panned instrument and voice share a bin, the side
      // channel predicts the instrument's mid component. Estimate its complex
      // stereo transfer from recent frames. Use it only for a coherent,
      // distinctly off-centre source, and avoid extrapolating through attacks.
      const m = power[k], s = c * c + d * d;
      avgMid[k] += mix * (m - avgMid[k]);
      avgSide[k] += mix * (s - avgSide[k]);
      crossReal[k] += mix * (a * c + b * d - crossReal[k]);
      crossImag[k] += mix * (b * c - a * d - crossImag[k]);
      if (band[k] && avgSide[k] > .09 * avgMid[k] && s > .04 * m && m > EPS) {
        const cr = crossReal[k], ci = crossImag[k];
        const coherence = (cr * cr + ci * ci) / (avgMid[k] * avgSide[k] + EPS);
        const reliable = smooth(.58, .9, coherence) * smooth(.09, .2, avgSide[k] / (avgMid[k] + EPS))
          * smooth(.04, .16, s / m);
        if (reliable > 0) {
          const dr = a - (cr * c - ci * d) / (avgSide[k] + EPS);
          const di = b - (cr * d + ci * c) / (avgSide[k] + EPS);
          const amount = reliable * (1 - smooth(.25, .75, (dr * dr + di * di) / m));
          removeRe += amount * (.85 * band[k] * dr - removeRe);
          removeIm += amount * (.85 * band[k] * di - removeIm);
        }
      }
      re[k] = re[n - k] = removeRe;
      im[k] = -removeIm;
      im[n - k] = -im[k];
    }
    this.fft();
    // Inverse by conjugation. Four squared Hann windows sum to 3/2.
    const scale = 2 / (3 * n);
    for (let i = 0; i < n; i++) overlap[i] += re[i] * window[i] * scale;
    if (t >= 3) out.set(overlap.subarray(0, hop), offset);
    overlap.copyWithin(0, hop);
    overlap.fill(0, n - hop);
  }

  push(left, right, final) {
    const { hop } = this;
    this.received += left.length;
    // Padding flushes three overlapping windows and two lookahead hops.
    const steps = Math.ceil(left.length / hop) + (final ? 5 : 0);
    const out = new Float32Array(steps * hop);
    let used = 0;
    for (let i = 0; i < steps; ++i) {
      const t = this.frame++;
      this.analyse(left, right, i * hop, t);
      if (t >= 2) this.remove(t - 2, out, used);
      if (t >= 5) used += hop;
    }
    const count = Math.min(used, this.received - this.emitted);
    this.emitted += count;
    return out.subarray(0, count);
  }
}

function send(worker, left, right, rate, final, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    const cleanup = () => signal?.removeEventListener('abort', abort);
    signal?.addEventListener('abort', abort, { once: true });
    worker.onmessage = ({ data }) => {
      cleanup();
      if (data instanceof Float32Array) resolve(data);
      else reject(new Error('无法生成伴奏，请检查音频格式。'));
    };
    worker.onerror = worker.onmessageerror = () => {
      cleanup();
      reject(new Error('本机伴奏处理失败，请重新打开应用。'));
    };
    try { worker.postMessage({ left, right, rate, final }, [left.buffer, right.buffer]); }
    catch (error) { cleanup(); reject(error); }
  });
}

export async function makeBacking(left, right, sampleRate, { signal, onProgress } = {}) {
  signal?.throwIfAborted();
  if (!(left instanceof Float32Array) ||
      (right != null && (!(right instanceof Float32Array) || left.length !== right.length)))
    throw new TypeError('请提供长度相同的左右声道。');
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 96000)
    throw new RangeError('伴奏采样率应在 8 至 96 kHz 之间。');
  if (left.length > sampleRate * 600) throw new RangeError('伴奏最长支持 10 分钟。');
  function progress(value) { onProgress?.(value); signal?.throwIfAborted(); }
  progress(0);
  await checkStereo(left, right, signal);
  signal?.throwIfAborted();
  progress(.03);
  const length = left.length, block = sizeFor(sampleRate) * 24;
  const output = { left: new Float32Array(length), right: new Float32Array(length) };
  const worker = typeof Worker === 'function'
    ? new Worker(new URL('./backing-worker.js', import.meta.url), { type: 'module' }) : null;
  const local = worker ? null : new BackingProcessor(sampleRate);
  let offset = 0, peak = 0;
  try {
    for (let start = 0; start < length; start += block) {
      const end = Math.min(start + block, length), final = end === length;
      let removed;
      if (worker) {
        // Only copies of bounded blocks are transferred; the playback source
        // remains valid and is never sent to any service.
        removed = await send(worker, left.slice(start, end), right.slice(start, end), sampleRate, final, signal);
      } else {
        await new Promise(resolve => setTimeout(resolve, 0));
        signal?.throwIfAborted();
        removed = local.push(left.subarray(start, end), right.subarray(start, end), final);
      }
      signal?.throwIfAborted();
      // Subtract exactly the same component from each channel. The original
      // stereo difference remains sample-aligned, including its phase.
      for (let i = 0; i < removed.length; i++, offset++) {
        const a = left[offset] - removed[i], b = right[offset] - removed[i];
        output.left[offset] = a;
        output.right[offset] = b;
        peak = Math.max(peak, Math.abs(a), Math.abs(b));
      }
      progress(.03 + .94 * end / length);
    }
  } finally { worker?.terminate(); }
  if (offset !== length || !Number.isFinite(peak)) throw new Error('伴奏处理未完成，请更换音源。');
  // Use a single stereo-linked trim instead of a compressor that pumps with
  // the vocal. Leave the original accompaniment level alone when possible.
  if (peak > .985) {
    const gain = .985 / peak;
    for (let i = 0; i < length; i++) {
      output.left[i] *= gain;
      output.right[i] *= gain;
      if ((i & 0xfffff) === 0xfffff) {
        await new Promise(resolve => setTimeout(resolve, 0));
        signal?.throwIfAborted();
      }
    }
  }
  progress(1);
  return output;
}
