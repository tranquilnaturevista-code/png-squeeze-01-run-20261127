// PNG Squeeze — lossless PNG re-encoder for make.fun png-squeeze-01-run-20261127.
//
// One program answers all 8 instances of a set in one run (60 s wall, 1 CPU,
// 512 MB). It decodes each stored RGBA screenshot, then picks the smallest
// exact representation it can find, deterministically (no clock, no random):
//   - colour type: palette (<=256 colours, transparent entries first) when
//     possible, grey / grey+alpha when every pixel is grey, RGB when opaque,
//     RGBA otherwise; a single fully-transparent value is keyed by tRNS
//     instead of an alpha channel when the image allows it.
//   - per-row filter: every row its own filter, chosen by min-sum, by
//     distinct-pairs, or by brute force (each trial row deflated at level 4
//     against the 32 KiB written before it, the smallest kept) — the screen
//     of the kit's scale compressor, plus brute force.
//   - final deflate: the winner's filtered data is compressed at level 9
//     (default and filtered strategies) and level 6, and — in two tiers —
//     by an optimal-parse deflate (hash-chain match finder, shortest path
//     parse, dynamic Huffman): a short-chain, 2-pass parse where zlib's
//     best stream is still over ~2.8% of the filtered size (noisy /
//     photo-like data), and a 3-pass, chain-1024 parse for small (<= 1 MB
//     filtered) low-ratio data, where the short-chain parse loses to zlib;
//     the smallest stream wins. The output PNG holds only IHDR, PLTE, tRNS,
//     IDAT, IEND.
//
// Node 22 built-ins only, no dependencies. Plain JavaScript in a .ts file
// (erasable syntax only), so `node main.ts` runs it as-is.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------------------------------------------------------------- PNG codec

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/** Decode a bit-depth-8, non-interlaced PNG (colour types 0/2/3/4/6) to RGBA. */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('not a PNG');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType) || header.interlace !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('unexpected chunk ' + type);
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('row ' + y + ' filter ' + ft);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis

function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, colours if <=256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.keys()].map((c) => {
        const b = new Uint8Array(Uint32Array.of(c).buffer);
        return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
      });
  return { opaque, grey, colours };
}

/** The one fully-transparent value keyable by tRNS, or null. */
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

const FILTERS = {
  palette: [0],
  paletteByLuminance: [0, 'minsum', 'brute'],
  channels: [0, 1, 2, 4, 'minsum', 'pairs', 'brute'],
};

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

// ---------------------------------------------------------------- filtering

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;
const SCREEN = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, (_, t) => {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    return row;
  });
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form x filter choice at level 6; return the winner (form, data, zlib). */
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      } else spare = data;
    }
  }
  return best;
}

/** The final zlib stream for filtered data: best of level 6 / level 9 x strategies,
 * plus the optimal-parse deflate (single dynamic block, hash-chain match finder,
 * shortest-path parse, dynamic Huffman) — in two tiers, because the two tiers
 * win on different data (measured on the practice set and a second generated
 * set, on the screened winners' filtered data):
 *   - ratio over ~2.8% (noisy / photo-like data): the short-chain parse
 *     (2 passes, chain 32) wins big over zlib (94-98% of zlib-9) and beats
 *     longer chains, which find longer but farther matches the DP then
 *     mis-prices; i003 95.0%, i004 94.0%, i006 97.6% of zlib-9.
 *   - ratio at or under ~2.8% with small data (<= 1 MB filtered: palette and
 *     grey forms): the short-chain parse LOSES to zlib (100-106%), but a
 *     3-pass, chain-1024 parse wins (i001 97.0%, i005 98.8%, i008 97.7% of
 *     zlib-9), at 2-6 s a file.
 *   - large, low-ratio data (rich / alpha at 2.7-3.7 MB filtered) is left to
 *     zlib: the 3-pass parse would cost 12-22 s a file for ~1% there.
 * The smallest stream wins, so the optimal parse can only help. */
function bestDeflate(data) {
  let best = null;
  for (const opts of [
    { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 9, strategy: constants.Z_HUFFMAN_ONLY },
  ]) {
    const z = deflateSync(data, opts);
    if (best === null || z.length < best.length) best = z;
  }
  if (best.length / data.length > 0.028) {
    const { stream } = deflateOptimal(data, { passes: 2, maxChain: 32, goodLen: 32 });
    if (stream.length < best.length) best = stream;
  } else if (data.length <= 1000000) {
    const { stream } = deflateOptimal(data, { passes: 3, maxChain: 1024, goodLen: 96 });
    if (stream.length < best.length) best = stream;
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal-parse DEFLATE
//
// ---- DEFLATE tables -------------------------------------------------------
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// length code index (0..28) for a match length 3..258
const LEN_CODE = new Uint8Array(259);
for (let i = 0; i < 29; i++) {
  const lo = LEN_BASE[i];
  const hi = i === 28 ? 258 : LEN_BASE[i + 1] - 1;
  for (let l = lo; l <= hi; l++) LEN_CODE[l] = i;
}
// dist code index (0..29) for a distance 1..32768
const DIST_CODE = new Uint8Array(32769);
for (let i = 0; i < 30; i++) {
  const lo = DIST_BASE[i];
  const hi = i === 29 ? 32768 : DIST_BASE[i + 1] - 1;
  for (let d = lo; d <= hi; d++) DIST_CODE[d] = i;
}
// candidate match lengths to try in the DP for a longest match of length L:
// every length 3..10, then the first length of each longer length code, and L.
const CANDIDATES = (() => {
  const c = [];
  for (let l = 3; l <= 10; l++) c.push(l);
  for (let i = 8; i < 28; i++) c.push(LEN_BASE[i]);
  return c; // 18 entries; L itself is added by the caller when > 10
})();

// ---- Huffman (zlib-style: heap tree build + length limiting) --------------
const MAXBITS = 15;
const HEAP_SIZE = 573; // 2*286+1, enough for lit/len (286) and dist (30) trees

function buildLengths(freq, maxCode, maxBits) {
  // freq: Uint32Array over symbols 0..maxCode. Returns Uint8Array lengths.
  const elems = maxCode + 1;
  const tree = new Array(2 * elems);
  for (let i = 0; i < tree.length; i++) tree[i] = { freq: 0, len: 0, dad: 0, code: 0 };
  for (let i = 0; i < elems; i++) tree[i].freq = freq[i] || 0;
  const depth = new Int32Array(2 * elems);
  const heap = new Int32Array(HEAP_SIZE + 2);
  let heapLen = 0;
  let heapMax = HEAP_SIZE;
  let maxCodeUsed = -1;
  for (let n = 0; n < elems; n++) {
    if (tree[n].freq !== 0) {
      heap[++heapLen] = maxCodeUsed = n;
      depth[n] = 0;
    } else tree[n].len = 0;
  }
  // at least two codes (DEFLATE requirement for a usable tree)
  while (heapLen < 2) {
    const node = heap[++heapLen] = maxCodeUsed < 2 ? ++maxCodeUsed : 0;
    tree[node].freq = 1;
    depth[node] = 0;
  }
  const smaller = (a, b) => tree[a].freq < tree[b].freq || (tree[a].freq === tree[b].freq && depth[a] <= depth[b]);
  const pqdownheap = (k) => {
    const v = heap[k];
    for (;;) {
      let j = k << 1;
      if (j > heapLen) break;
      if (j < heapLen && smaller(heap[j + 1], heap[j])) j++;
      if (smaller(v, heap[j])) break;
      heap[k] = heap[j];
      k = j;
    }
    heap[k] = v;
  };
  for (let n = heapLen >> 1; n >= 1; n--) pqdownheap(n);
  let node = elems;
  do {
    const n = heap[1];
    heap[1] = heap[heapLen--];
    pqdownheap(1);
    const m = heap[1];
    heap[--heapMax] = n;
    heap[--heapMax] = m;
    tree[node].freq = tree[n].freq + tree[m].freq;
    depth[node] = Math.max(depth[n], depth[m]) + 1;
    tree[n].dad = tree[m].dad = node;
    heap[1] = node++;
    pqdownheap(1);
  } while (heapLen >= 2);
  heap[--heapMax] = heap[1];
  // gen_bitlen
  const blCount = new Int32Array(MAXBITS + 1);
  tree[heap[heapMax]].len = 0;
  let overflow = 0;
  for (let h = heapMax + 1; h < HEAP_SIZE; h++) {
    const n = heap[h];
    let bits = tree[tree[n].dad].len + 1;
    if (bits > maxBits) {
      bits = maxBits;
      overflow++;
    }
    tree[n].len = bits;
    if (n > maxCodeUsed) continue;
    blCount[bits]++;
  }
  if (overflow !== 0) {
    do {
      let bits = maxBits - 1;
      while (blCount[bits] === 0) bits--;
      blCount[bits]--;
      blCount[bits + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    // reassign lengths: least frequent symbols get the longest lengths.
    // Nodes are stored in heap[heapMax..HEAP_SIZE) in removal order (the
    // smallest first at the top), so pop from the top end.
    let hp = HEAP_SIZE;
    for (let bits = maxBits; bits !== 0; bits--) {
      let n = blCount[bits];
      while (n !== 0) {
        const m = heap[--hp];
        if (m > maxCodeUsed) continue;
        if (tree[m].freq === 0) continue;
        tree[m].len = bits;
        n--;
      }
    }
  }
  const lengths = new Uint8Array(elems);
  for (let i = 0; i < elems; i++) lengths[i] = tree[i].len;
  return lengths;
}

function canonicalCodes(lengths) {
  const maxBits = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let n = 0; n < lengths.length; n++) {
    const len = lengths[n];
    if (len !== 0) {
      let c = nextCode[len]++;
      // DEFLATE emits Huffman codes MSB-first: reverse the bits.
      let r = 0;
      for (let i = 0; i < len; i++) {
        r = (r << 1) | (c & 1);
        c >>= 1;
      }
      codes[n] = r;
    }
  }
  return { codes, maxBits };
}

// ---- bit writer ------------------------------------------------------------
class BitWriter {
  constructor(sizeHint) {
    this.out = new Uint8Array(sizeHint);
    this.at = 0;
    this.bitBuf = 0;
    this.bitLen = 0;
  }
  writeBits(value, len) {
    this.bitBuf |= value << this.bitLen;
    this.bitLen += len;
    while (this.bitLen >= 8) {
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitLen -= 8;
    }
  }
  writeCode(code, len) {
    this.writeBits(code, len);
  }
  align() {
    if (this.bitLen > 0) {
      this.out[this.at++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitLen = 0;
    }
  }
  bytes() {
    return this.out.subarray(0, this.at);
  }
}

function adler32(bytes) {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---- match finding ---------------------------------------------------------
const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;
const HASH_MASK = HASH_SIZE - 1;
let MAX_CHAIN = 512;
let GOOD_LEN = 64;
const WINDOW = 32768;
const MIN_MATCH = 3;
const MAX_MATCH = 258;

function hash4(d, i) {
  // Multiplicative hash of 4 bytes.
  const v = ((d[i] * 257 + d[i + 1]) * 257 + d[i + 2]) * 257 + d[i + 3];
  return ((v * 2654435761) >>> 16) & HASH_MASK;
}

function hash8(d, i) {
  // Multiplicative hash of 8 bytes (long matches only; very few collisions).
  let v = 0;
  for (let k = 0; k < 8; k++) v = (v * 257 + d[i + k]) | 0;
  return ((v * 2654435761) >>> 16) & HASH_MASK;
}

/**
 * For every position: up to two match candidates (len, dist):
 *  - candidate A: best match from the 4-byte hash chain (short or long);
 *  - candidate B: best match from the 8-byte hash chain (long, possibly far).
 * The 8-byte chain is short (few collisions), so far long matches are found
 * cheaply; the DP tries both candidates.
 */
function findMatches(data) {
  const n = data.length;
  const head4 = new Int32Array(HASH_SIZE).fill(-1);
  const prev4 = new Int32Array(n).fill(-1);
  const head8 = new Int32Array(HASH_SIZE).fill(-1);
  const prev8 = new Int32Array(n).fill(-1);
  const mlen = new Uint16Array(n);
  const mdist = new Uint16Array(n);
  const mlen2 = new Uint16Array(n);
  const mdist2 = new Uint16Array(n);
  for (let i = 0; i < n; i++) {
    const maxLen = Math.min(MAX_MATCH, n - i);
    const limit = i - WINDOW;
    if (i + 4 <= n) {
      const h = hash4(data, i);
      let best = 0;
      let bestDist = 0;
      let cand = head4[h];
      let chain = 0;
      while (cand > limit && chain < MAX_CHAIN) {
        chain++;
        if (best < maxLen && data[cand + best] === data[i + best]) {
          let l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l > best) {
            best = l;
            bestDist = i - cand;
            if (l >= maxLen || l >= GOOD_LEN) break;
          }
        }
        cand = prev4[cand];
      }
      if (best >= MIN_MATCH) {
        mlen[i] = best;
        mdist[i] = bestDist;
      }
      prev4[i] = head4[h];
      head4[h] = i;
    }
    if (i + 8 <= n) {
      const h = hash8(data, i);
      let best = 0;
      let bestDist = 0;
      let cand = head8[h];
      let chain = 0;
      while (cand > limit && chain < 64) {
        chain++;
        if (best < maxLen && data[cand + best] === data[i + best]) {
          let l = 0;
          while (l < maxLen && data[cand + l] === data[i + l]) l++;
          if (l > best) {
            best = l;
            bestDist = i - cand;
            if (l >= maxLen || l >= GOOD_LEN) break;
          }
        }
        cand = prev8[cand];
      }
      if (best >= 8 && best > mlen[i]) {
        // keep the 4-byte result as candidate B if it differs
        if (mlen[i] >= MIN_MATCH) {
          mlen2[i] = mlen[i];
          mdist2[i] = mdist[i];
        }
        mlen[i] = best;
        mdist[i] = bestDist;
      }
      prev8[i] = head8[h];
      head8[h] = i;
    }
  }
  return { len: mlen, dist: mdist, len2: mlen2, dist2: mdist2 };
}

// ---- optimal parse (DP) ----------------------------------------------------
/** Cost tables from Huffman lengths (in 1/16 bit units). */
function costTables(litLen, distLen) {
  const litCost = new Int32Array(256);
  for (let i = 0; i < 256; i++) litCost[i] = (litLen[i] || 1) * 16;
  const lenCost = new Int32Array(259); // match length 3..258 -> bits*16
  for (let l = 3; l <= 258; l++) {
    const ci = LEN_CODE[l];
    lenCost[l] = (litLen[257 + ci] + LEN_EXTRA[ci]) * 16;
  }
  const distCost = new Int32Array(WINDOW + 1);
  for (let d = 1; d <= WINDOW; d++) {
    const ci = DIST_CODE[d];
    distCost[d] = (distLen[ci] + DIST_EXTRA[ci]) * 16;
  }
  return { litCost, lenCost, distCost };
}

const FIXED_LIT_LEN = (() => {
  const a = new Uint8Array(288);
  for (let i = 0; i < 144; i++) a[i] = 8;
  for (let i = 144; i < 256; i++) a[i] = 9;
  for (let i = 256; i < 280; i++) a[i] = 7;
  for (let i = 280; i < 288; i++) a[i] = 8;
  return a;
})();
const FIXED_DIST_LEN = new Uint8Array(30).fill(5);

/**
 * Optimal parse of data given match tables and cost tables.
 * Returns {choice: Int32Array} where choice[i] = 0 (literal) or match length
 * used at position i, and dist via mdist. Also returns symbol frequencies.
 */
function optimalParse(data, mlen, mdist, mlen2, mdist2, litCost, lenCost, distCost) {
  const n = data.length;
  const INF = 0x7fffffff;
  const cost = new Int32Array(n + 1).fill(INF);
  const prevPos = new Int32Array(n + 1);
  const choiceLen = new Uint16Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const c = cost[i];
    if (c === INF) continue;
    // literal
    const lc = c + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      prevPos[i + 1] = i;
      choiceLen[i + 1] = 0;
    }
    // matches: up to two candidates (longest, and second)
    for (let cand = 0; cand < 2; cand++) {
      const ml = cand === 0 ? mlen[i] : mlen2[i];
      if (ml < MIN_MATCH) continue;
      const md = cand === 0 ? mdist[i] : mdist2[i];
      const dc = distCost[md];
      const maxL = Math.min(ml, n - i);
      // candidate lengths: 3..10, code breakpoints, and maxL
      let prevL = 0;
      for (let ci = 0; ci < CANDIDATES.length; ci++) {
        const L = CANDIDATES[ci];
        if (L > maxL) break;
        if (L <= prevL) continue;
        prevL = L;
        const mc = c + lenCost[L] + dc;
        if (mc < cost[i + L]) {
          cost[i + L] = mc;
          prevPos[i + L] = i;
          choiceLen[i + L] = L;
          choiceDist[i + L] = md;
        }
      }
      if (maxL > 10 && maxL !== prevL) {
        const mc = c + lenCost[maxL] + dc;
        if (mc < cost[i + maxL]) {
          cost[i + maxL] = mc;
          prevPos[i + maxL] = i;
          choiceLen[i + maxL] = maxL;
          choiceDist[i + maxL] = md;
        }
      }
    }
  }
  // backtrack: collect ops (0 = literal, [len, dist] = match) from last to
  // first, then reverse op-by-op (a flat reverse would swap len/dist pairs).
  const opList = [];
  let p = n;
  while (p > 0) {
    const q = prevPos[p];
    const L = choiceLen[p];
    if (L === 0) opList.push(0);
    else opList.push([L, choiceDist[p]]);
    p = q;
  }
  opList.reverse();
  const ops = [];
  for (const op of opList) {
    if (op === 0) ops.push(0);
    else ops.push(op[0], op[1]);
  }
  return { ops, cost: cost[n] };
}

/** Frequencies of lit/len and dist symbols for a parse. */
function parseFrequencies(data, ops) {
  const litFreq = new Uint32Array(286);
  const distFreq = new Uint32Array(30);
  let i = 0;
  let o = 0;
  while (o < ops.length) {
    const v = ops[o++];
    if (v === 0) {
      litFreq[data[i++]]++;
    } else {
      const d = ops[o++];
      litFreq[257 + LEN_CODE[v]]++;
      distFreq[DIST_CODE[d]]++;
      i += v;
    }
  }
  litFreq[256] = 1; // end of block
  return { litFreq, distFreq };
}

// ---- dynamic block emission ------------------------------------------------
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function deflateOptimal(data, { passes = 2, maxChain = 512, goodLen = 64 } = {}) {
  MAX_CHAIN = maxChain;
  GOOD_LEN = goodLen;
  const n = data.length;
  const { len: mlen, dist: mdist, len2: mlen2, dist2: mdist2 } = findMatches(data);
  // DP pass 1 with fixed-Huffman costs
  let ct = costTables(FIXED_LIT_LEN, FIXED_DIST_LEN);
  let parse = optimalParse(data, mlen, mdist, mlen2, mdist2, ct.litCost, ct.lenCost, ct.distCost);
  let litLen;
  let distLen;
  for (let pass = 0; pass < passes; pass++) {
    const { litFreq, distFreq } = parseFrequencies(data, parse.ops);
    litLen = buildLengths(litFreq, 285, 15);
    distLen = buildLengths(distFreq, 29, 15);
    if (pass === passes - 1) break;
    ct = costTables(litLen, distLen);
    parse = optimalParse(data, mlen, mdist, mlen2, mdist2, ct.litCost, ct.lenCost, ct.distCost);
  }
  // emit: choose dynamic vs fixed by estimated size
  const { litFreq, distFreq } = parseFrequencies(data, parse.ops);
  const fixedBits = (() => {
    let b = 3;
    for (let s = 0; s < 286; s++) if (litFreq[s]) b += litFreq[s] * FIXED_LIT_LEN[s];
    for (let s = 0; s < 30; s++) if (distFreq[s]) b += distFreq[s] * 5;
    return b;
  })();
  // dynamic size estimate: header (rough) + data bits
  let dynBits = 3 + 5 + 5 + 4;
  // (header exact size computed during emit; estimate 200 bits here)
  dynBits += 200;
  for (let s = 0; s < 286; s++) if (litFreq[s]) dynBits += litFreq[s] * litLen[s];
  for (let s = 0; s < 30; s++) if (distFreq[s]) dynBits += distFreq[s] * distLen[s];
  const useFixed = fixedBits <= dynBits;
  const bw = new BitWriter(Math.floor(n * 1.2) + 1024);
  bw.writeBits(1, 1); // BFINAL
  if (useFixed) {
    bw.writeBits(1, 2); // BTYPE fixed
    const { codes: litCode } = canonicalCodes(FIXED_LIT_LEN);
    const { codes: distCode } = canonicalCodes(FIXED_DIST_LEN);
    emitData(bw, data, parse.ops, litCode, FIXED_LIT_LEN, distCode, FIXED_DIST_LEN);
  } else {
    bw.writeBits(2, 2); // BTYPE dynamic
    emitDynamic(bw, data, parse.ops, litLen, distLen);
  }
  bw.align();
  const deflate = bw.bytes();
  const out = new Uint8Array(deflate.length + 6);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(deflate, 2);
  const ad = adler32(data);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return { stream: out, useFixed };
}

function emitData(bw, data, ops, litCode, litLen, distCode, distLen) {
  let i = 0;
  let o = 0;
  while (o < ops.length) {
    const v = ops[o++];
    if (v === 0) {
      const s = data[i++];
      bw.writeCode(litCode[s], litLen[s]);
    } else {
      const d = ops[o++];
      const li = 257 + LEN_CODE[v];
      bw.writeCode(litCode[li], litLen[li]);
      const le = LEN_EXTRA[LEN_CODE[v]];
      if (le) bw.writeBits(v - LEN_BASE[LEN_CODE[v]], le);
      const di = DIST_CODE[d];
      bw.writeCode(distCode[di], distLen[di]);
      const de = DIST_EXTRA[di];
      if (de) bw.writeBits(d - DIST_BASE[di], de);
      i += v;
    }
  }
  bw.writeCode(litCode[256], litLen[256]);
}

function emitDynamic(bw, data, ops, litLen, distLen) {
  // Trim trailing zero lengths for HLIT/HDIST.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  // RLE the lengths into (symbol, extraBits, extraValue) triples.
  const seq = [];
  const clFreq = new Uint32Array(19);
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    let left = run;
    if (v === 0) {
      while (left >= 11) {
        const take = Math.min(left, 138);
        seq.push([18, 7, take - 11]);
        clFreq[18]++;
        left -= take;
      }
      if (left >= 3) {
        seq.push([17, 3, left - 3]);
        clFreq[17]++;
        left = 0;
      }
      while (left > 0) {
        seq.push([0, 0, 0]);
        clFreq[0]++;
        left--;
      }
    } else {
      seq.push([v, 0, 0]);
      clFreq[v]++;
      left--;
      while (left >= 3) {
        const take = Math.min(left, 6);
        seq.push([16, 2, take - 3]);
        clFreq[16]++;
        left -= take;
      }
      while (left > 0) {
        seq.push([v, 0, 0]);
        clFreq[v]++;
        left--;
      }
    }
    i += run;
  }
  const clLen = buildLengths(clFreq, 18, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.writeBits(hlit - 257, 5);
  bw.writeBits(hdist - 1, 5);
  bw.writeBits(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.writeBits(clLen[CL_ORDER[k]], 3);
  const { codes: clCode } = canonicalCodes(clLen);
  for (const [s, eb, ev] of seq) {
    bw.writeCode(clCode[s], clLen[s]);
    if (eb) bw.writeBits(ev, eb);
  }
  const { codes: litCode } = canonicalCodes(litLen);
  const { codes: distCode } = canonicalCodes(distLen);
  emitData(bw, data, ops, litCode, litLen, distCode, distLen);
}

// ---------------------------------------------------------------- main

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const { form, data } = screen(image.rgba, image.width, image.height);
  const idat = bestDeflate(data);
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, form, idat));
}
