'use strict';
// Renders the app icon (same shapes as public/icons/icon.svg) to PNG without dependencies.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const BRAND = [0x0e, 0x66, 0x55];
const WHITE = [0xff, 0xff, 0xff];

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const inRoundRect = (x, y, x0, y0, x1, y1, r) => {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
};
const inCapsule = (x, y, ax, ay, bx, by, r) => {
  const dx = bx - ax;
  const dy = by - ay;
  const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
  return (x - ax - t * dx) ** 2 + (y - ay - t * dy) ** 2 <= r * r;
};
// Glyph in a 64x64 design grid
const inGlyph = (x, y) => {
  const wave = 35.5 + 2.5 * Math.cos((2 * Math.PI * (x - 12)) / 24);
  const water = y >= wave && inRoundRect(x, y, 12, 20, 52, 52, 6);
  const plus = inCapsule(x, y, 32, 12, 32, 28, 2.5) || inCapsule(x, y, 24, 20, 40, 20, 2.5);
  return water || plus;
};

function render(size, { rounded, scale }) {
  const out = Buffer.alloc(size * size * 4);
  const ss = 4;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bg = 0;
      let fg = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = ((px + (sx + 0.5) / ss) / size) * 64;
          const y = ((py + (sy + 0.5) / ss) / size) * 64;
          const inBg = rounded ? inRoundRect(x, y, 0, 0, 64, 64, 14) : true;
          if (!inBg) continue;
          bg++;
          const gx = 32 + (x - 32) / scale;
          const gy = 32 + (y - 32) / scale;
          if (inGlyph(gx, gy)) fg++;
        }
      }
      const n = ss * ss;
      const a = bg / n;
      const f = bg ? fg / bg : 0;
      const i = (py * size + px) * 4;
      for (let c = 0; c < 3; c++) out[i + c] = Math.round(BRAND[c] * (1 - f) + WHITE[c] * f);
      out[i + 3] = Math.round(a * 255);
    }
  }
  return png(size, out);
}

const dir = path.join(__dirname, '..', 'public', 'icons');
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, 'icon-192.png'), render(192, { rounded: true, scale: 1 }));
fs.writeFileSync(path.join(dir, 'icon-512.png'), render(512, { rounded: true, scale: 1 }));
fs.writeFileSync(path.join(dir, 'icon-maskable-512.png'), render(512, { rounded: false, scale: 0.78 }));
fs.writeFileSync(path.join(dir, 'apple-touch-icon.png'), render(180, { rounded: false, scale: 0.9 }));
console.log('Icons written to', dir);
