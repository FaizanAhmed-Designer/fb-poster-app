// Builds public/icon.ico from the PNG the web app already ships.
//
// A .lnk's IconLocation has to point at a real .ico, and the repo only had PNGs,
// so without this the desktop shortcut shows the generic wscript icon.
//
// The obvious shortcut — wrapping the PNG bytes in an ICONDIR, which Vista+ allows
// — does not work here: System.Drawing.Icon loads such a file but ToBitmap() dies
// with "Requested range extends past the end of the array", and Explorer shares
// that GDI+ path. So this decodes the PNG and writes classic 32bpp BGRA DIB
// entries instead, which every Windows version and every GDI+ consumer reads.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'public', 'icons', 'icon-192.png');
const OUT = path.join(ROOT, 'public', 'icon.ico');

// Classic shell sizes: taskbar/small list, desktop/list, and the jumbo view.
const SIZES = [16, 32, 48];

// --- minimal PNG decoder (8-bit truecolour, non-interlaced) ------------------
function decodePng(file) {
  const buf = fs.readFileSync(file);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buf.subarray(0, 8).equals(sig)) throw new Error(`${path.basename(file)} is not a PNG`);

  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat = [];

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len;
  }

  if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth} (need 8)`);
  if (interlace !== 0) throw new Error('interlaced PNGs are not supported');
  if (colorType !== 6 && colorType !== 2) throw new Error(`unsupported colour type ${colorType} (need 2 or 6)`);
  if (!width || !height) throw new Error('no IHDR found');

  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  if (raw.length < (stride + 1) * height) throw new Error('truncated image data');

  const out = Buffer.alloc(width * height * 4); // always RGBA out
  let prev = Buffer.alloc(stride);

  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride));

    for (let i = 0; i < stride; i++) {
      const a = i >= channels ? line[i - channels] : 0;   // left
      const b = prev[i];                                   // up
      const c = i >= channels ? prev[i - channels] : 0;    // up-left
      switch (filter) {
        case 0: break;
        case 1: line[i] = (line[i] + a) & 0xff; break;
        case 2: line[i] = (line[i] + b) & 0xff; break;
        case 3: line[i] = (line[i] + ((a + b) >> 1)) & 0xff; break;
        case 4: {
          const p = a + b - c;
          const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
          const pr = (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
          line[i] = (line[i] + pr) & 0xff;
          break;
        }
        default: throw new Error(`unknown PNG filter ${filter} on row ${y}`);
      }
    }

    for (let x = 0; x < width; x++) {
      const s = x * channels;
      const d = (y * width + x) * 4;
      out[d] = line[s];
      out[d + 1] = line[s + 1];
      out[d + 2] = line[s + 2];
      out[d + 3] = channels === 4 ? line[s + 3] : 255;
    }
    prev = line;
  }

  return { width, height, rgba: out };
}

// --- resize -----------------------------------------------------------------
// Area-average rather than point-sampling: at 16px a nearest-neighbour pick
// drops most of the artwork and the icon reads as noise.
function resize(src, size) {
  const { width: sw, height: sh, rgba } = src;
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const y0 = Math.floor(y * sh / size), y1 = Math.max(y0 + 1, Math.ceil((y + 1) * sh / size));
    for (let x = 0; x < size; x++) {
      const x0 = Math.floor(x * sw / size), x1 = Math.max(x0 + 1, Math.ceil((x + 1) * sw / size));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let sy = y0; sy < y1; sy++) {
        for (let sx = x0; sx < x1; sx++) {
          const s = (sy * sw + sx) * 4;
          r += rgba[s]; g += rgba[s + 1]; b += rgba[s + 2]; a += rgba[s + 3]; n++;
        }
      }
      const d = (y * size + x) * 4;
      out[d] = Math.round(r / n); out[d + 1] = Math.round(g / n);
      out[d + 2] = Math.round(b / n); out[d + 3] = Math.round(a / n);
    }
  }
  return { width: size, height: size, rgba: out };
}

// --- ICO (DIB) encoding -----------------------------------------------------
function encodeDib(img) {
  const { width, height, rgba } = img;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(width, 4);
  // Doubled: an ICO DIB carries the XOR image then the AND mask in one bitmap.
  header.writeInt32LE(height * 2, 8);
  header.writeUInt16LE(1, 12);   // planes
  header.writeUInt16LE(32, 14);  // bpp
  header.writeUInt32LE(0, 16);   // BI_RGB

  // DIB rows run bottom-up, and each pixel is BGRA rather than RGBA.
  const xor = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcRow = (height - 1 - y) * width * 4;
    const dstRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      xor[dstRow + x * 4] = rgba[srcRow + x * 4 + 2];
      xor[dstRow + x * 4 + 1] = rgba[srcRow + x * 4 + 1];
      xor[dstRow + x * 4 + 2] = rgba[srcRow + x * 4];
      xor[dstRow + x * 4 + 3] = rgba[srcRow + x * 4 + 3];
    }
  }

  // 1bpp AND mask, rows padded to a 4-byte boundary. Left zeroed: the alpha
  // channel in the XOR image already carries transparency.
  const maskStride = Math.ceil(width / 32) * 4;
  const mask = Buffer.alloc(maskStride * height);

  return Buffer.concat([header, xor, mask]);
}

function buildIco(images) {
  const dibs = images.map(encodeDib);
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  let offset = 6 + 16 * images.length;
  const entries = [];
  for (let i = 0; i < images.length; i++) {
    const e = Buffer.alloc(16);
    e.writeUInt8(images[i].width >= 256 ? 0 : images[i].width, 0);
    e.writeUInt8(images[i].height >= 256 ? 0 : images[i].height, 1);
    e.writeUInt8(0, 2);   // no palette
    e.writeUInt8(0, 3);   // reserved
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(dibs[i].length, 8);
    e.writeUInt32LE(offset, 12);
    offset += dibs[i].length;
    entries.push(e);
  }
  return Buffer.concat([header, ...entries, ...dibs]);
}

function main() {
  const dryRun = process.argv.includes('--dry-run');
  if (!fs.existsSync(SOURCE)) throw new Error(`${SOURCE} is missing — cannot build an icon`);

  const src = decodePng(SOURCE);
  const images = SIZES.map(s => resize(src, s));
  const ico = buildIco(images);
  const desc = `${path.basename(SOURCE)} ${src.width}x${src.height} -> ${SIZES.join('/')}px`;

  if (dryRun) {
    console.log(`[ICON] (dry-run) would write ${OUT}`);
    console.log(`[ICON] (dry-run) ${images.length} DIB entries from ${desc}`);
    console.log(`[ICON] (dry-run) ${ico.length} bytes`);
    return;
  }

  fs.writeFileSync(OUT, ico);
  console.log(`[ICON] wrote ${path.relative(ROOT, OUT)} (${ico.length} bytes) from ${desc}`);
}

main();
