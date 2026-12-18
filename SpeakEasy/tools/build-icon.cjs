// Rebuild with Node 24: node tools/build-icon.cjs [--check]
// Compile the small, fixed SVG vocabulary used by web/logo.svg. No browser,
// service, image package or intermediate raster files are needed.
const fs = require('node:fs');
const path = require('node:path');
const { crc32, deflateSync } = require('node:zlib');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');
const target = path.join(root, 'src/app.ico');
const svg = fs.readFileSync(path.join(root, 'web/logo.svg'), 'utf8');
const sizes = [16,20,24,28,30,32,36,40,42,44,48,56,60,64,72,80,84,96,112,128,144,160,192,224,256];

function attributes(tag) {
  return Object.fromEntries(Array.from(tag.matchAll(/([\w-]+)="([^"]+)"/g), m => [m[1], m[2]]));
}
const read = tag => attributes(svg.match(new RegExp('<' + tag + ' [^>]+>'))[0]);
const box = read('rect'), line = read('path'), gradient = read('linearGradient');
const stops = svg.match(/<stop [^>]+>/g).map(attributes).map(s => ({
  at: +s.offset || 0, rgb: [...Buffer.from(s['stop-color'].slice(1), 'hex')]
}));
assert.equal(read('svg').viewBox, '0 0 64 64');
assert.equal(box.width, box.height);
assert.equal(box.x, box.y);
assert.equal(line.stroke, '#fff');
assert.equal(line['stroke-linecap'], 'round');
assert.equal(line.d.replace(/[^A-Za-z]/g, ''), 'Mvmvmvmvmv');
assert.equal(stops.length, 3);
assert.equal(+gradient.x1 + +gradient.y1, 0);
const values = line.d.match(/-?[\d.]+/g).map(Number);
const bars = [];
let x = 0, y = 0;
for (let p = 0; p < values.length; p += 3) {
  x += values[p];
  y += values[p + 1];
  bars.push({ x, top: y, bottom: y += values[p + 2] });
}

function render(size) {
  const scale = size / 64, small = size < 64;
  const margin = small ? Math.round(box.x * scale) : box.x * scale;
  const side = size - 2 * margin;
  const radius = box.rx * side / box.width;
  const gx = +gradient.x2, gy = +gradient.y2;
  const strokes = bars.map(bar => {
    // Snap vertical edges to pixel boundaries at taskbar sizes. A centred
    // stroke needs an even width to remain symmetric on an even-size grid.
    const w = line['stroke-width'] * scale;
    const width = !small ? w : bar.x === 32 ? 2 * Math.ceil(Math.round(w) / 2) : Math.round(w);
    const cx = !small ? bar.x * scale : bar.x === 32 ? size / 2 :
      size / 2 + Math.sign(bar.x - 32) * (Math.round(Math.abs(bar.x - 32) * scale - width / 2) + width / 2);
    return { cx, top: bar.top * scale, bottom: bar.bottom * scale, r: width / 2 };
  });

  // Supersample only the geometry. Straight strokes stay sharp, rounded
  // corners and caps retain fractional coverage even at 16 px.
  const samples = small ? 16 : 8;
  const pixels = Buffer.alloc(size * size * 4);
  for (let j = 0; j < size; ++j) for (let i = 0; i < size; ++i) {
    let coverage = 0, white = 0;
    for (let v = 0; v < samples; ++v) for (let u = 0; u < samples; ++u) {
      const px = i + (u + 0.5) / samples, py = j + (v + 0.5) / samples;
      const dx = Math.max(0, margin + radius - Math.min(px, size - px));
      const dy = Math.max(0, margin + radius - Math.min(py, size - py));
      if (dx * dx + dy * dy > radius * radius) continue;
      coverage++;
      for (const bar of strokes) {
        const dx = px - bar.cx, dy = Math.max(0, bar.top - py, py - bar.bottom);
        if (dx * dx + dy * dy <= bar.r * bar.r) { white++; break; }
      }
    }
    if (!coverage) continue;
    const t = Math.max(0, Math.min(1, ((i + .5 - margin) * gx + (j + .5 - margin) * gy)
      / (side * (gx * gx + gy * gy))));
    const start = t <= stops[1].at ? 0 : 1;
    const a = stops[start], b = stops[start + 1];
    const f = (t - a.at) / (b.at - a.at);
    const k = 4 * (j * size + i);
    for (let c = 0; c < 3; ++c) {
      const color = a.rgb[c] * (1 - f) + b.rgb[c] * f;
      pixels[k + c] = Math.round(color + (255 - color) * white / coverage);
    }
    pixels[k + 3] = Math.round(255 * coverage / (samples * samples));
  }
  return pixels;
}

function chunk(type, data) {
  const buf = Buffer.alloc(data.length + 12);
  buf.writeUInt32BE(data.length, 0);
  buf.write(type, 4);
  data.copy(buf, 8);
  buf.writeUInt32BE(crc32(buf.subarray(4, -4)), buf.length - 4);
  return buf;
}

function png(size) {
  const pixels = render(size);
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6; // RGBA
  const width = 4 * size;
  const rows = Buffer.alloc(size * (width + 1));
  for (let y = 0, p = 0; y < size; ++y) {
    rows[p++] = 1; // PNG Sub filter
    for (let x = 0; x < width; ++x) {
      const i = y * width + x;
      rows[p++] = pixels[i] - (x < 4 ? 0 : pixels[i - 4]);
    }
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

const table = Buffer.alloc(6 + 16 * sizes.length);
table.writeUInt16LE(1, 2);
table.writeUInt16LE(sizes.length, 4);
let offset = table.length;
const frames = sizes.map((n, i) => {
  const frame = png(n), entry = 6 + 16 * i;
  table[entry] = table[entry + 1] = n === 256 ? 0 : n;
  table.writeUInt16LE(1, entry + 4);
  table.writeUInt16LE(32, entry + 6);
  table.writeUInt32LE(frame.length, entry + 8);
  table.writeUInt32LE(offset, entry + 12);
  offset += frame.length;
  return frame;
});
const icon = Buffer.concat([table, ...frames]);
if (process.argv.includes('--check')) {
  assert.ok(fs.readFileSync(target).equals(icon), 'Run node tools/build-icon.cjs to refresh app.ico');
  const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
  const tag = attributes(html.match(/<link rel="icon" [^>]+>/)[0]);
  assert.equal(tag.href, '/favicon.ico');
  assert.equal(tag.sizes, sizes.map(n => n + 'x' + n).join(' '));
} else {
  fs.writeFileSync(target, icon);
}
console.log('ICO: %d RGBA frames, %d bytes', sizes.length, icon.length);
