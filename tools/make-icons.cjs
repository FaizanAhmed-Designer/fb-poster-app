// Generates the PWA icons with no dependencies: a PNG encoder built on Node's
// zlib plus a signed-distance rasterizer for the brand mark (a white lowercase
// "f" on the #1d1d1f rounded square used by .logo in style.css).
//
// Run: node tools/make-icons.cjs
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.join(__dirname, '..', 'public', 'icons');

const BG = [0x1d, 0x1d, 0x1f];   // --text-1
const FG = [0xff, 0xff, 0xff];

// ---------- minimal PNG encoder ----------

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

function encodePng(size, sampleAt) {
  // sampleAt(x, y) -> [r, g, b, a] with x,y in unit space [0,1).
  const SS = 3; // supersample factor for antialiasing
  const raw = Buffer.alloc(size * (size * 4 + 1));
  let o = 0;
  for (let y = 0; y < size; y++) {
    raw[o++] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const [sr, sg, sb, sa] = sampleAt((x + (sx + 0.5) / SS) / size, (y + (sy + 0.5) / SS) / size);
          // "source over" accumulation across sub-samples
          const outA = sa + a * (1 - sa);
          if (outA > 0) {
            r = (sr * sa + r * a * (1 - sa)) / outA;
            g = (sg * sa + g * a * (1 - sa)) / outA;
            b = (sb * sa + b * a * (1 - sa)) / outA;
          }
          a = outA;
        }
      }
      raw[o++] = Math.round(r);
      raw[o++] = Math.round(g);
      raw[o++] = Math.round(b);
      raw[o++] = Math.round(a * 255);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// ---------- shape coverage (0..1) from signed distance ----------

// Distances are in unit space (the whole icon spans 0..1), but the antialiasing
// ramp must be about one PIXEL wide, so the distance is scaled by the size.
// Without that scale every edge blurs across the entire icon.
const cover = (dist, size) => Math.max(0, Math.min(1, 0.5 - dist * size));

// Rounded rect centred on (0,0), half-extents hx/hy, corner radius r.
function roundedRect(px, py, hx, hy, r) {
  const qx = Math.abs(px) - (hx - r);
  const qy = Math.abs(py) - (hy - r);
  const outside = Math.hypot(Math.max(qx, 0), Math.max(qy, 0));
  const inside = Math.min(Math.max(qx, qy), 0);
  return outside + inside - r;
}

// Band of width w following an arc of radius R about (cx,cy), from a0 to a1
// degrees (sweeping upward through increasing angle). Ends get round caps.
function arcBand(px, py, cx, cy, R, w, a0, a1) {
  const dx = px - cx, dy = py - cy;
  let ang = Math.atan2(dy, dx) * 180 / Math.PI;
  if (ang < 0) ang += 360;
  if (ang >= a0 && ang <= a1) return Math.abs(Math.hypot(dx, dy) - R) - w / 2;
  const rad = (d) => d * Math.PI / 180;
  const p0 = [cx + R * Math.cos(rad(a0)), cy + R * Math.sin(rad(a0))];
  const p1 = [cx + R * Math.cos(rad(a1)), cy + R * Math.sin(rad(a1))];
  return Math.min(Math.hypot(px - p0[0], py - p0[1]), Math.hypot(px - p1[0], py - p1[1])) - w / 2;
}

// ---------- the brand mark, in unit space ----------
//
// Lowercase "f": a vertical stem, a crossbar, and a hook that curves up and
// over to the right. Stroke width is shared so it reads as one glyph.
const W = 0.105;                       // stroke width
const STEM_X = 0.495;                  // stem centreline
const STEM_TOP = 0.33;
const STEM_BOT = 0.80;
const HOOK_R = 0.115;                  // hook turn radius
const HOOK_CX = STEM_X + HOOK_R;       // arc centre sits right of the stem
const BAR_Y = 0.50;                    // crossbar centreline

function glyphDistance(px, py) {
  const stem = roundedRect(px - STEM_X, py - (STEM_TOP + STEM_BOT) / 2, W / 2, (STEM_BOT - STEM_TOP) / 2, W / 2);
  const bar = roundedRect(px - 0.4975, py - BAR_Y, 0.1675, W * 0.45, W * 0.45);
  // Arc runs from the stem (180 deg) over the top to 290 deg, where the tip
  // angles down-right the way a lowercase f terminal does.
  const hook = arcBand(px, py, HOOK_CX, STEM_TOP, HOOK_R, W, 180, 290);
  return Math.min(stem, bar, hook);
}

// Centres the glyph's bounding box, so the mark sits optically in the tile.
const GLYPH_SHIFT_X = -0.0075;
const GLYPH_SHIFT_Y = -0.02;

function makeIcon({ size, maskable = false, radius = 0.225, glyphScale = 1 }) {
  const cx = 0.5 + GLYPH_SHIFT_X;
  const cy = 0.5 + GLYPH_SHIFT_Y;
  const s = glyphScale;

  return encodePng(size, (ux, uy) => {
    const bgDist = maskable
      ? -1 // full-bleed: the OS clips maskable icons, so no rounded corners
      : roundedRect(ux - 0.5, uy - 0.5, 0.5, 0.5, radius);
    const bgCov = cover(bgDist, size);

    // Map the unit point into glyph space, scaled about the tile centre.
    const gx = (ux - cx) / s + 0.5;
    const gy = (uy - cy) / s + 0.5;
    // A unit of glyph space is s*size pixels wide, so the ramp scales with it.
    const glyphCov = cover(glyphDistance(gx, gy), size * s);

    // Paint background, then the white glyph over it.
    let r = BG[0], g = BG[1], b = BG[2], a = bgCov;
    const outA = glyphCov + a * (1 - glyphCov);
    if (outA > 0) {
      r = (FG[0] * glyphCov + r * a * (1 - glyphCov)) / outA;
      g = (FG[1] * glyphCov + g * a * (1 - glyphCov)) / outA;
      b = (FG[2] * glyphCov + b * a * (1 - glyphCov)) / outA;
    }
    return [r, g, b, outA];
  });
}

const TARGETS = [
  { file: 'icon-192.png', size: 192 },
  { file: 'icon-512.png', size: 512 },
  // Maskable icons get cropped to a circle/blob by Windows and Android, so the
  // mark is scaled into the inner safe zone on a full-bleed background.
  { file: 'maskable-512.png', size: 512, maskable: true, glyphScale: 0.72, radius: 0 },
  { file: 'apple-touch-icon.png', size: 180, radius: 0 }, // Apple squares it off anyway
  { file: 'favicon-32.png', size: 32 },
];

fs.mkdirSync(OUT_DIR, { recursive: true });
for (const t of TARGETS) {
  const buf = makeIcon(t);
  const dest = path.join(OUT_DIR, t.file);
  fs.writeFileSync(dest, buf);
  console.log(`wrote public/icons/${t.file}  ${t.size}x${t.size}  ${buf.length} bytes`);
}
