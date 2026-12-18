import { waveHeader } from './segments.js';

const MAX_SECONDS = 360;

// Input comes only from SpeechCutter, which emits fixed-layout mono PCM16.
// Check the format before combining clips so a rate change cannot change pitch.
function readClip(wav, expectedRate) {
  if (!(wav instanceof ArrayBuffer) || wav.byteLength < 44 || wav.byteLength % 2)
    throw new Error('无效的录音片段。');
  const view = new DataView(wav);
  const rate = view.getUint32(24, true);
  if (view.getUint32(0) !== 0x52494646 || view.getUint32(4, true) !== wav.byteLength - 8 ||
      view.getUint32(8) !== 0x57415645 || view.getUint32(12) !== 0x666d7420 ||
      view.getUint32(16, true) !== 16 || view.getUint16(20, true) !== 1 ||
      view.getUint16(22, true) !== 1 || rate < 8000 || rate > 24000 ||
      view.getUint32(28, true) !== 2 * rate || view.getUint16(32, true) !== 2 ||
      view.getUint16(34, true) !== 16 || view.getUint32(36) !== 0x64617461 ||
      view.getUint32(40, true) !== wav.byteLength - 44)
    throw new Error('录音片段格式不正确。');
  if (expectedRate && rate !== expectedRate) throw new Error('录音片段的采样率不一致。');
  return { rate, pcm: new Int16Array(wav, 44) };
}

// Keep intact utterances in chronological groups. On very long calls discard
// one interior group from the densest region, preserving both ends of the call.
export class LongAudio {
  constructor() { this.clear(); }

  clear() {
    if (this.groups) for (const group of this.groups) group.pcm.fill(0);
    this.groups = [];
    this.rate = this.elapsed = this.kept = 0;
    this.sampled = false;
  }

  add(wav) {
    const { rate, pcm } = readClip(wav, this.rate);
    if (!pcm.some(x => x !== 0)) return;
    this.rate = rate;
    const minimum = 8 * rate, maximum = 28 * rate;
    for (let offset = 0; offset < pcm.length; offset += maximum) {
      const part = pcm.subarray(offset, offset + maximum);
      let group = this.groups.at(-1);
      if (!group || group.length >= minimum || group.length + part.length > maximum) {
        group = { start: this.elapsed, length: 0, breaks: [],
          pcm: new Int16Array(Math.max(minimum, part.length)) };
        this.groups.push(group);
      } else if (group.length + part.length > group.pcm.length) {
        const larger = new Int16Array(group.length + part.length);
        larger.set(group.pcm);
        group.pcm.fill(0);
        group.pcm = larger;
      }
      // Mark natural boundaries without spending any of the speech budget yet.
      if (!offset && this.elapsed && group.length - (group.breaks.at(-1) ?? -rate) >= 0.08 * rate)
        group.breaks.push(group.length);
      group.pcm.set(part, group.length);
      group.length += part.length;
      this.elapsed += part.length;
      this.kept += part.length;
      this.compact();
    }
  }

  compact() {
    const groups = this.groups;
    const budget = MAX_SECONDS * this.rate;
    if (this.kept > budget) this.sampled = true;
    // Once sampling is unavoidable, leave space between disjoint excerpts.
    const middle = g => g.start + g.length / 2;
    while (this.sampled && this.kept + (groups.length - 1) * this.rate * 0.06 > budget) {
      let remove = 1, closest = Infinity;
      for (let i = 1; i < groups.length - 1; i++) {
        const span = middle(groups[i + 1]) - middle(groups[i - 1]);
        if (span < closest) { closest = span; remove = i; }
      }
      const [old] = groups.splice(remove, 1);
      this.kept -= old.length;
      old.pcm.fill(0);
    }
  }

  finish() {
    if (!this.kept) return null;
    const { rate, sampled, groups, kept } = this;
    let previousEnd = 0, count = 0;
    for (const group of groups) {
      if (group.start > previousEnd && group.breaks[0] !== 0) group.breaks.unshift(0);
      previousEnd = group.start + group.length;
      count += group.breaks.length;
    }
    // Each cut already has a short natural tail. Use only spare space for
    // extra separators so even 360 seconds of clips fit without truncation.
    const gap = count ? Math.min(Math.round(rate * 0.12), Math.floor((MAX_SECONDS * rate - kept) / count)) : 0;
    const length = kept + count * gap;
    const wav = new ArrayBuffer(44 + 2 * length);
    const out = new Int16Array(wav, 44);
    let index = 0;
    for (const group of groups) {
      let start = 0;
      for (const end of group.breaks) {
        out.set(group.pcm.subarray(start, end), index);
        index += end - start + gap; // ArrayBuffer is zero-initialized.
        start = end;
      }
      out.set(group.pcm.subarray(start, group.length), index);
      index += group.length - start;
    }
    waveHeader(wav, rate, length);
    this.clear();
    return { wav, sampled };
  }
}
