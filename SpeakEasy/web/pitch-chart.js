// Time is always in seconds on the reference timeline, even for a partial take.
const REF = '#8963e8', TAKE = '#167dd9', OFF = '#e2435c';
const LEFT = 43, RIGHT = 19, TOP = 13, BOTTOM = 25;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const noteNames = ['C','C♯','D','D♯','E','F','F♯','G','G♯','A','A♯','B'];
function note(v) {
  const n = Math.round(v);
  return noteNames[n % 12] + (Math.floor(n / 12) - 1);
}
function clock(seconds, decimals = 0) {
  const rounded = Math.round(Math.max(0, seconds) * 10 ** decimals) / 10 ** decimals;
  return Math.floor(rounded / 60) + ':' + (rounded % 60).toFixed(decimals).padStart(decimals ? decimals + 3 : 2, '0');
}
function track(values, hop, start = 0, shift = 0, confidence) {
  if (!values?.length || !(hop > 0)) return null;
  return {
    values, hop, start,
    index: t => Math.round((t - start) / hop),
    at: i => values[i] > 0 && values[i] < 128 && (confidence?.[i] ?? 1) >= 0.45 ? values[i] + shift : 0
  };
}
function comparisonTrack(c) {
  const b = track(c.sung, c.hop, c.times?.[0] ?? c.start ?? 0);
  if (!b) return null;
  // Only sustained errors identified by the analysis count as red. A brief
  // slide can have a large instantaneous deviation but still be intentional.
  b.off = new Uint8Array(b.values.length);
  b.cents = c.cents;
  for (const issue of c.issues || []) {
    const frame = t => clamp(Math.ceil((t - b.start) / b.hop - 0.005), 0, b.values.length);
    b.off.fill(1, frame(issue.start), frame(issue.end));
  }
  return b;
}
function extent(tracks, from, to) {
  let min = Infinity, max = -Infinity;
  for (const s of tracks) {
    if (!s) continue;
    const end = Math.min(s.values.length, s.index(to) + 1);
    for (let i = Math.max(0, s.index(from)); i < end; i++) {
      const n = s.at(i);
      if (n > 0) { min = Math.min(min, n); max = Math.max(max, n); }
    }
  }
  if (!Number.isFinite(min)) return { min: 52, max: 68, silent: true };
  const mid = Math.round((min + max) / 2);
  return { min: Math.min(mid - 4, Math.floor(min - 0.8)), max: Math.max(mid + 4, Math.ceil(max + 0.8)) };
}
function fit(canvas) {
  const scale = Math.min(window.devicePixelRatio || 1, 3);
  canvas.width = Math.round(canvas.clientWidth * scale);
  canvas.height = Math.round(canvas.clientHeight * scale);
  const ctx = canvas.getContext('2d');
  ctx.scale(scale, scale);
  return ctx;
}
function curve(ctx, series, from, to, x, y, width, color, red = false) {
  if (!series) return;
  const last = Math.min(series.values.length, series.index(to) + 2);
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  let pen = false;
  for (let i = Math.max(0, series.index(from) - 1); i < last; i++) {
    const pitch = series.at(i);
    if (!pitch || (red && !(series.off[i] && Number.isFinite(series.cents?.[i])))) {
      pen = false;
      continue;
    }
    const px = x(series.start + i * series.hop), py = y(pitch);
    if (!pen) ctx.moveTo(px - 0.01, py);
    ctx.lineTo(px, py);
    pen = true;
  }
  ctx.stroke();
}

const icon = path => '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="' + path + '"/></svg>';
const minus = 'M5 12h14', plus = minus + 'M12 5v14';
const close = icon('M6 6l12 12M18 6 6 18');
const loop = icon('M3 11V9a4 4 0 0 1 4-4h13l-3-3M21 13v2a4 4 0 0 1-4 4H4l3 3M20 5l-3 3M4 19l3-3');
const score = icon('M9 16V6l11-3v10M9 9l11-3M9 17a3.5 2.8 -15 1 1-7 1 3.5 2.8 -15 1 1 7-1M20 14a3.5 2.8 -15 1 1-7 1 3.5 2.8 -15 1 1 7-1');

export class PitchChart {
  constructor(container, onSeek, onRange) {
    this.onSeek = onSeek;
    this.onRange = onRange;
    this.root = document.createElement('div');
    this.root.className = 'pitchviz';
    // This template is static. File names and analysis results never enter HTML.
    this.root.innerHTML = [
      '<div class="pv-tools">',
      '<div class="pv-legend"><span>原唱</span><span>我的演唱</span><span title="持续偏高或偏低的部分">持续偏差</span></div>',
      '<div class="pv-loop" hidden><button type="button" class="pv-fit" title="放大查看循环选段">' + loop + '<span></span></button>',
      '<button type="button" class="pv-clear" title="清除循环选段 (Esc)" aria-label="清除循环选段">' + close + '</button></div>',
      '<div class="pv-zoom"><button type="button" class="pv-less" aria-label="缩小音高曲线" title="缩小">' + icon(minus) + '</button>',
      '<span class="pv-scale"></span><button type="button" class="pv-more" aria-label="放大音高曲线" title="放大">' + icon(plus) + '</button>',
      '<button type="button" class="pv-full" title="显示完整时间轴">全曲</button></div></div>',
      '<div class="pv-stage" role="slider" aria-label="音高曲线播放位置" aria-valuemin="0">',
      '<canvas class="pv-plot"></canvas>',
      '<div class="pv-blank"><div>' + score + '</div><strong></strong><span></span></div>',
      '<div class="pv-band" hidden></div><div class="pv-head" hidden></div>',
      '<div class="pv-probe" hidden><i></i><i></i></div>',
      '<div class="pv-tip" hidden><strong></strong><span></span><span></span><b></b></div></div>',
      '<div class="pv-nav" hidden><canvas></canvas><div class="pv-window"></div><i></i></div>',
      '<div class="pv-help" hidden><span>点击定位 · 拖动选段</span><span>拖动缩略图平移 · Ctrl + 滚轮缩放</span></div>'
    ].join('');
    container.replaceChildren(this.root);
    const get = selector => this.root.querySelector(selector);
    for (const key of ['stage','plot','blank','loop','fit','clear','zoom','less','scale','more',
                       'full','band','head','probe','tip','nav','window','help']) this[key] = get('.pv-' + key);
    this.navHead = get('.pv-nav i');
    this.mini = get('.pv-nav canvas');
    this.abort = new AbortController();
    const listen = (el, type, fn) => el.addEventListener(type, fn, {signal:this.abort.signal});
    listen(this.more, 'click', () => this.magnify(2));
    listen(this.less, 'click', () => this.magnify(0.5));
    listen(this.full, 'click', () => this.zoomTo());
    listen(this.fit, 'click', () => this.zoomTo(...this.range));
    listen(this.clear, 'click', () => this.commitRange(null));
    listen(this.root, 'keydown', e => this.key(e));
    listen(this.stage, 'wheel', e => {
      if (!this.duration || !e.ctrlKey) return;
      e.preventDefault();
      this.magnify(e.deltaY < 0 ? 1.5 : 1/1.5, this.timeAt(e));
    });
    for (const el of [this.stage, this.nav]) {
      listen(el, 'pointerdown', e => this.startDrag(e, el));
      listen(el, 'pointermove', e => this.move(e, el));
      listen(el, 'pointerup', e => this.endDrag(e));
      listen(el, 'pointercancel', () => this.cancelDrag());
      listen(el, 'lostpointercapture', () => this.cancelDrag());
      listen(el, 'pointerleave', () => this.hideTip());
    }
    this.observer = new ResizeObserver(() => this.render(true));
    this.observer.observe(this.stage);
    this.setData(null);
  }

  setData(reference, take = null, comparison = null) {
    this.cancelDrag();
    const identity = reference || take;
    const reset = !identity || identity !== this.identity;
    this.identity = identity;
    const shift = (comparison?.transpose || 0) + (comparison?.octave || 0) * 12;
    this.a = track(reference?.midi, reference?.hop, 0, shift, reference?.confidence);
    this.b = comparison ? comparisonTrack(comparison) : track(take?.midi, take?.hop, 0, 0, take?.confidence);
    this.root.querySelector('.pv-legend span').textContent = shift
      ? '原唱 ' + (shift > 0 ? '+' : '−') + Math.abs(shift) + ' 半音' : '原唱';
    this.duration = Math.max(0, identity?.duration || 0);
    this.minSpan = Math.min(this.duration, 1.5);
    if (reset) {
      this.range = null;
      this.time = this.from = 0;
      this.to = this.duration;
    }
    this.all = extent([this.a, this.b], 0, this.duration);
    this.stage.tabIndex = this.duration ? 0 : -1;
    this.stage.setAttribute('aria-valuemax', String(this.duration));
    this.stage.setAttribute('aria-disabled', String(!this.duration));
    this.root.classList.toggle('pv-empty', !this.duration);
    this.nav.hidden = this.help.hidden = !this.duration;
    this.render(true);
  }

  setTime(t) {
    const prev = this.time;
    this.time = clamp(Number(t) || 0, 0, this.duration);
    if (!this.duration) return;
    // Playback only moves DOM cursors. Repaint the curves when crossing a
    // window boundary, leaving a manually panned view alone while paused.
    if (prev !== this.time && !this.drag && (this.time < this.from || this.time > this.to)) {
      const span = this.to - this.from;
      this.zoomTo(this.time - span * 0.12, this.time + span * 0.88);
    } else this.cursor();
  }

  setRange(start, end) {
    const a = clamp(Math.min(start, end), 0, this.duration);
    const b = clamp(Math.max(start, end), 0, this.duration);
    this.range = Number.isFinite(start) && Number.isFinite(end) && b > a ? [a, b] : null;
    this.paintRange(this.range);
  }

  zoomTo(start = 0, end = this.duration) {
    if (!this.duration || !Number.isFinite(start) || !Number.isFinite(end)) return;
    const span = clamp(end - start, this.minSpan, this.duration);
    this.from = clamp((start + end - span) / 2, 0, this.duration - span);
    this.to = this.from + span;
    this.render(false);
  }

  destroy() {
    this.observer.disconnect();
    this.abort.abort();
    this.root.remove();
    this.a = this.b = this.identity = this.drag = this.onSeek = this.onRange = null;
  }

  magnify(factor, anchor) {
    if (anchor == null) {
      const center = this.range ? (this.range[0] + this.range[1]) / 2 : this.time;
      anchor = center >= this.from && center <= this.to ? center : (this.from + this.to) / 2;
    }
    const span = clamp((this.to - this.from) / factor, this.minSpan, this.duration);
    const x = anchor - (anchor - this.from) * span / (this.to - this.from);
    this.zoomTo(x, x + span);
  }

  x(t) { return LEFT + (t - this.from) / (this.to - this.from) * this.w; }
  y(n) { return TOP + (this.hi - n) / (this.hi - this.lo) * this.h; }
  timeAt(e) {
    const dx = e.clientX - this.stage.getBoundingClientRect().left - LEFT;
    return this.from + clamp(dx / this.w, 0, 1) * (this.to - this.from);
  }

  render(resize) {
    const span = this.to - this.from;
    this.less.disabled = this.full.disabled = !this.duration || span >= this.duration - 0.001;
    this.more.disabled = span <= this.minSpan + 0.001;
    const scale = span ? this.duration / span : 1;
    this.scale.textContent = (scale >= 10 ? Math.round(scale) : Math.round(scale * 10) / 10) + '×';
    this.hideTip();
    this.w = this.plot.clientWidth - LEFT - RIGHT;
    this.h = this.plot.clientHeight - TOP - BOTTOM;
    if (this.w < 1 || this.h < 1) return;
    const visible = span < this.duration ? extent([this.a, this.b], this.from, this.to) : this.all;
    const limits = visible.silent ? this.all : visible;
    this.lo = limits.min;
    this.hi = limits.max;
    const ctx = fit(this.plot);
    this.grid(ctx);
    this.blank.hidden = !visible.silent;
    if (visible.silent) {
      this.blank.querySelector('strong').textContent = this.duration ? '这里没有清晰的音高' : '在这里对照两条旋律';
      this.blank.querySelector('span').textContent = !this.duration ? '导入原唱，再录下或导入你的演唱'
        : this.all.silent ? '试试人声更清晰的音频' : '可以在下方拖动查看其他片段';
    }
    this.paintRange(this.range);
    this.cursor();
    if (!this.duration) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(LEFT, TOP - 2, this.w, this.h + 4);
    ctx.clip();
    const weight = clamp(1.15 - span / this.w * 2, 0.46, 1);
    const draw = (series, width, color, off) => curve(ctx, series, this.from, this.to,
      t => this.x(t), n => this.y(n), width * weight, color, off);
    draw(this.a, this.b ? 5.4 : 3.7, REF);
    draw(this.b, 2.6, TAKE);
    if (this.b?.off) draw(this.b, 3.6, OFF, true);
    ctx.restore();
    if (resize) this.overview();
    this.window.style.left = 100 * this.from / this.duration + '%';
    this.window.style.width = 100 * span / this.duration + '%';
    this.nav.classList.toggle('pv-pan', !this.full.disabled);
  }

  grid(ctx) {
    const line = (x1, y1, x2, y2, color) => {
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    };
    ctx.font = '500 11.5px "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = this.duration ? '#706e87' : '#9d9ab4';
    ctx.textAlign = 'right';
    const space = (this.hi - this.lo) * 18 / this.h;
    const step = [1,2,3,4,6,12,24].find(n => n >= space) || 36;
    for (let n = Math.ceil(this.lo / step) * step; n <= this.hi; n += step) {
      const y = Math.round(this.y(n)) + 0.5;
      line(LEFT, y, LEFT + this.w, y, n % 12 === 0 ? '#e1dff0' : '#ecebf5');
      ctx.fillText(note(n), LEFT - 10, y);
    }
    ctx.textAlign = 'center';
    const interval = (this.to - this.from) * 63 / this.w;
    const tick = [0.1,0.2,0.5,1,2,5,10,15,20,30,60,120,180,300,600,900,1800,3600]
      .find(n => n >= interval) || Math.ceil(interval);
    ctx.setLineDash([3, 4]);
    const count = this.duration ? 0 : Math.max(1, Math.floor(this.w / 80));
    const first = this.duration ? Math.ceil(this.from / tick) : 0;
    const last = this.duration ? Math.floor(this.to / tick) : count;
    for (let i = first; i <= last; i++) {
      const x = Math.round(this.duration ? this.x(i * tick) : LEFT + this.w * i / count) + 0.5;
      line(x, TOP, x, TOP + this.h, '#e7e6f2');
      if (this.duration) ctx.fillText(clock(i * tick, tick < 1 ? 1 : 0), Math.min(x, LEFT + this.w - 5), TOP + this.h + 13);
    }
    ctx.setLineDash([]);
    // Empty-state sound bars are decorative. No fabricated pitch or time labels.
    if (!this.duration && this.w > 470) {
      ctx.lineWidth = 3;
      ctx.lineCap = 'round';
      const middle = this.plot.clientHeight / 2;
      const count = Math.floor((this.w / 2 - 120) / 7);
      for (const side of [0,1]) {
        ctx.strokeStyle = side ? '#68ade744' : '#a893ef55';
        for (let i = 0; i < count; i++) {
          const a = i / count, x = side ? LEFT + this.w - i * 7 : LEFT + i * 7;
          const h = Math.sin(Math.PI*a) * (20 + 10*Math.cos(19*a + side) + 9*Math.sin(i*1.7));
          line(x, middle - h, x, middle + h, ctx.strokeStyle);
        }
      }
    }
  }

  overview() {
    const ctx = fit(this.mini);
    const x = t => t / this.duration * this.mini.clientWidth;
    const y = n => 2 + (this.all.max - n) / (this.all.max - this.all.min) * (this.mini.clientHeight - 4);
    ctx.globalAlpha = 0.63;
    curve(ctx, this.a, 0, this.duration, x, y, 1.6, REF);
    curve(ctx, this.b, 0, this.duration, x, y, 1.2, TAKE);
  }

  cursor() {
    this.head.hidden = !this.duration || this.time < this.from || this.time > this.to;
    if (!this.head.hidden) this.head.style.left = this.x(this.time) + 'px';
    if (this.duration) this.navHead.style.left = 100 * this.time / this.duration + '%';
    this.stage.setAttribute('aria-valuenow', String(this.time));
    this.stage.setAttribute('aria-valuetext', clock(this.time, 1));
  }

  paintRange(range) {
    const visible = range && range[1] > this.from && range[0] < this.to;
    this.loop.hidden = !range;
    this.band.hidden = !visible;
    if (!range) return;
    this.fit.querySelector('span').textContent = clock(range[0], 1) + ' – ' + clock(range[1], 1);
    if (!visible) return;
    const x1 = this.x(Math.max(this.from, range[0]));
    const x2 = this.x(Math.min(this.to, range[1]));
    this.band.style.left = x1 + 'px';
    this.band.style.width = x2 - x1 + 'px';
    this.band.classList.toggle('pv-cut-left', range[0] < this.from);
    this.band.classList.toggle('pv-cut-right', range[1] > this.to);
  }

  commitRange(range) {
    this.setRange(...(range || [null, null]));
    this.onRange?.(...(this.range || [null, null]));
  }
  seek(t) {
    this.setTime(t);
    this.onSeek?.(this.time);
  }
  hideTip() { this.probe.hidden = this.tip.hidden = true; }

  hover(t) {
    this.probe.hidden = this.tip.hidden = false;
    const x = this.x(t), tip = this.tip.children;
    this.probe.style.left = x + 'px';
    tip[0].textContent = clock(t, 2);
    for (const [i, s] of [this.a, this.b].entries()) {
      const pitch = s?.at(s.index(t));
      const dot = this.probe.children[i];
      dot.hidden = !pitch;
      if (pitch) dot.style.top = this.y(pitch) + 'px';
      tip[i + 1].hidden = !s;
      const hz = pitch ? Math.round(440 * 2 ** ((pitch - 69) / 12)) : 0;
      tip[i + 1].textContent = (i ? '演唱　' : '原唱　') + (pitch ? note(pitch) + ' · ' + hz + ' Hz' : '—');
    }
    const frame = this.b?.index(t), cents = this.b?.cents?.[frame];
    const red = Number.isFinite(cents) && this.b.off[frame];
    this.probe.classList.toggle('pv-off', !!red);
    tip[3].hidden = !Number.isFinite(cents);
    tip[3].classList.toggle('pv-off', !!red);
    if (!tip[3].hidden) {
      const n = Math.round(cents);
      tip[3].textContent = n === 0 ? '音高一致' : (n > 0 ? '偏高 ' : '偏低 ') + Math.abs(n) + ' 音分';
    }
    const w = this.tip.offsetWidth;
    this.tip.style.left = Math.max(2, x + w + 18 < this.stage.clientWidth ? x + 13 : x - w - 13) + 'px';
  }

  handleAt(t) {
    if (!this.range) return -1;
    const distance = this.range.map(v => v >= this.from && v <= this.to ? Math.abs(this.x(v) - this.x(t)) : Infinity);
    return Math.min(...distance) > 6 ? -1 : distance[0] <= distance[1] ? 0 : 1;
  }

  startDrag(e, el) {
    if (!this.duration || this.drag || !e.isPrimary || e.button !== 0) return;
    this.hideTip();
    const t = this.timeAt(e);
    const edge = el === this.stage ? this.handleAt(t) : -1;
    this.drag = {el, id:e.pointerId, x:e.clientX, fixed:edge >= 0 ? this.range[1-edge] : t, edge};
    if (el === this.nav) {
      const navTime = this.navTime(e);
      this.drag.offset = navTime >= this.from && navTime <= this.to ? navTime - this.from : (this.to - this.from) / 2;
    }
    el.setPointerCapture(e.pointerId);
  }
  navTime(e) {
    const rect = this.nav.getBoundingClientRect();
    return clamp((e.clientX - rect.left) / rect.width, 0, 1) * this.duration;
  }
  move(e, el) {
    if (!this.duration) return;
    const d = this.drag;
    if (!d) {
      if (el === this.stage && e.pointerType !== 'touch') {
        const t = this.timeAt(e);
        this.stage.style.cursor = this.handleAt(t) < 0 ? 'crosshair' : 'ew-resize';
        this.hover(t);
      }
      return;
    }
    if (d.id !== e.pointerId || el !== d.el) return;
    if (Math.abs(e.clientX - d.x) > 3) d.moved = true;
    if (el === this.nav) {
      if (!this.full.disabled) {
        const left = this.navTime(e) - d.offset;
        this.zoomTo(left, left + this.to - this.from);
      }
    } else if (d.moved) {
      const t = this.timeAt(e);
      d.range = [Math.min(d.fixed, t), Math.max(d.fixed, t)];
      this.paintRange(d.range);
    }
  }
  endDrag(e) {
    const d = this.drag;
    if (!d || e.pointerId !== d.id) return;
    this.move(e, d.el);
    this.drag = null;
    if (d.el === this.nav) {
      if (this.full.disabled) this.seek(this.navTime(e));
      else if (!d.moved) {
        const span = this.to - this.from, t = this.navTime(e);
        this.zoomTo(t - span / 2, t + span / 2);
      }
    } else if (d.range && d.range[1] - d.range[0] >= 0.2) this.commitRange(d.range);
    else {
      this.paintRange(this.range);
      if (!d.moved) this.seek(this.timeAt(e));
    }
  }
  cancelDrag() {
    if (!this.drag) return;
    this.drag = null;
    this.paintRange(this.range);
  }
  key(e) {
    if (!this.duration) return;
    if (e.key === 'Escape' && this.range) this.commitRange(null);
    else if (e.target !== this.stage) return;
    else if (e.key === 'Home') this.seek(0);
    else if (e.key === 'End') this.seek(this.duration);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') this.seek(this.time + (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 5 : 0.5));
    else if (e.key === '+' || e.key === '=') this.magnify(2);
    else if (e.key === '-') this.magnify(0.5);
    else return;
    e.preventDefault();
  }
}
