// png-squeeze: a lossless PNG re-encoder for make.fun's png-squeeze-01-run-20261127.
//
// Each input screenshot (a stored RGBA PNG under <input>/<id>/image.png) is decoded to raw
// RGBA pixels and written back as the smallest PNG we can build that decodes to exactly the
// same pixels, channel for channel, including the colour of fully transparent pixels:
//
//   - colour-type reduction: a palette (type 3) when the image holds at most 256 colours,
//     grey (0), grey+alpha (4), RGB (2) or RGBA (6), and a tRNS colour key (types 0 and 2)
//     when exactly one fully transparent value appears and no opaque pixel uses it;
//   - several palette orderings, because the order decides both the tRNS length and how
//     well the index rows filter and match;
//   - per-row filter choice: fixed filters and two heuristics (the minimum sum of
//     absolute differences, and the fewest distinct neighbouring byte pairs), every
//     candidate really deflated with zlib at level 9 and weighed whole, so the file we
//     keep is the smallest we actually produced, never a guess.
//
// Everything is decided by the pixels alone (no clock, no randomness), so two runs over the
// same set write byte-identical files. If anything unexpected happens on an instance, the
// stored input is copied instead, so every instance is always answered in format.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

/* ------------------------------------------------------------------ PNG pieces */

// CRC-32 (PNG's ISO 3309 polynomial), table driven.
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const text = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

/** Assemble a PNG file from [type, data] chunks, each with its length and CRC. */
function assemblePng(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(text(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdr(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

/* ------------------------------------------------------------------ decoding */

/** Samples per pixel by colour type, at bit depth 8. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/**
 * Decode a PNG of any colour type the contest reads into { width, height, rgba }.
 * Throws on anything malformed; the caller treats a throw as "copy the stored file".
 */
function decodeToRgba(bytes) {
  if (bytes.length < 8) throw new Error('short file');
  let width = 0;
  let height = 0;
  let colourType = -1;
  let palette = null;
  let trns = null;
  const idatParts = [];
  let at = 8;
  while (at < bytes.length) {
    const len = ((bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3]) >>> 0;
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      const v = new DataView(data.buffer, data.byteOffset, 13);
      width = v.getUint32(0);
      height = v.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
      colourType = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  if (colourType < 0 || !(colourType in CHANNELS)) throw new Error('no usable IHDR');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  let joined;
  if (idatParts.length === 1) joined = idatParts[0];
  else {
    joined = new Uint8Array(idatParts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of idatParts) {
      joined.set(p, o);
      o += p.length;
    }
  }
  const raw = inflateSync(joined);
  if (raw.length !== height * (stride + 1)) throw new Error('inflated size mismatch');

  // Undo the filters, row by row, in place in a fresh sample buffer.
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
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error('bad filter type');
  }

  // Expand the samples to RGBA.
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
    if (palette === null) throw new Error('palette image without PLTE');
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

/* ------------------------------------------------------------------ analysis */

/**
 * One pass over the pixels: is every pixel opaque, is every pixel grey, and the colour
 * histogram when the image holds at most 256 colours (null when it holds more).
 */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const seen = counts.get(word);
      if (seen === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, seen + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      word,
      r: (word >>> 24) & 0xff,
      g: (word >>> 16) & 0xff,
      b: (word >>> 8) & 0xff,
      a: word & 0xff,
      count,
    }));
  }
  return { opaque, grey, colours };
}

/**
 * The single value an image may key as transparent through tRNS instead of carrying an
 * alpha channel: every pixel is opaque or exactly this value at alpha 0, and no opaque
 * pixel holds the same value. Null when the image has no such key.
 */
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

/* ------------------------------------------------------------------ forms */

/** The image's samples in a channel colour type (0, 2, 4 or 6) taken from its RGBA. */
function samplesOf(rgba, colourType) {
  if (colourType === 6) return rgba;
  const n = rgba.length >>> 2;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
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

const luminance = (c) => 299 * c.r + 587 * c.g + 114 * c.b;

/**
 * A palette form of the image under one ordering: entries with alpha below 255 come first
 * (so the tRNS chunk stops at the last of them), ordered among themselves by alpha; the
 * opaque entries follow in the ordering's own key. Ties always fall back to the colour
 * word, so the palette is a function of the image alone.
 */
function paletteForm(rgba, colours, order) {
  const entries = [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'count') return y.count - x.count || x.word - y.word;
    if (order === 'word') return x.word - y.word;
    return luminance(x) - luminance(y) || x.word - y.word;
  });
  const plte = new Uint8Array(entries.length * 3);
  let lastTransparent = -1;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) lastTransparent = i;
  });
  const trns =
    lastTransparent === -1 ? null : Uint8Array.from(entries.slice(0, lastTransparent + 1), (c) => c.a);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

/** Every lossless form worth weighing for this image. */
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    forms.push(paletteForm(rgba, info.colours, 'count'));
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    forms.push(paletteForm(rgba, info.colours, 'word'));
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  if (info.grey) {
    if (info.opaque || key !== null) {
      forms.push({
        colourType: 0,
        bpp: 1,
        samples: samplesOf(rgba, 0),
        plte: null,
        trns: key === null ? null : Uint8Array.of(0, key),
      });
    } else {
      forms.push({ colourType: 4, bpp: 2, samples: samplesOf(rgba, 4), plte: null, trns: null });
    }
  } else if (info.opaque || key !== null) {
    forms.push({
      colourType: 2,
      bpp: 3,
      samples: samplesOf(rgba, 2),
      plte: null,
      trns: key === null ? null : Uint8Array.of(0, (key >>> 16) & 0xff, 0, (key >>> 8) & 0xff, 0, key & 0xff),
    });
  } else {
    forms.push({ colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null });
  }
  return forms;
}

/* ------------------------------------------------------------------ filtering */

/** Row `cur` filtered by `type` into `out` (PNG's five filters; arithmetic mod 256). */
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

/** The minimum-sum heuristic's cost of a filtered row: its bytes as signed values, absolute. */
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

/**
 * The 'pairs' heuristic's cost of a filtered row: how many distinct pairs of neighbouring
 * bytes it holds. A row built from few repeated pairs gives the deflate matcher long,
 * cheap matches, which the signed-sum cost cannot see. `seen`/`stamp` are the caller's
 * scratch: a pair counts the first time this row shows it.
 */
function pairsCost(row, seen, stamp) {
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

/**
 * The filtered data of an image of samples: every row behind its filter byte. `choose` is
 * one filter type for all rows, or 'minsum' / 'pairs' for each row's own cheapest under
 * that heuristic (the lower type on a tie).
 */
function filteredData(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choose === 'number') {
      raw[at] = choose;
      filterRow(choose, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trials[t]);
      const cost = choose === 'pairs' ? pairsCost(trials[t], seen, ++stamp) : signedSum(trials[t]);
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type], at + 1);
  }
  return raw;
}

/* ------------------------------------------------------------------ the squeeze */

const ZLIB9 = { level: 9, memLevel: 9 };

/** The whole file's size if `form`'s data were deflated into `idatLength` IDAT bytes. */
function fileSize(form, idatLength) {
  return (
    8 + // signature
    25 + // IHDR chunk
    (form.plte === null ? 0 : 12 + form.plte.length) +
    (form.trns === null ? 0 : 12 + form.trns.length) +
    12 +
    idatLength + // IDAT chunk
    12 // IEND chunk
  );
}

/** The smallest PNG of this image we can build, as bytes. */
function encodeSmallest({ width, height, rgba }) {
  const info = analyse(rgba);
  let best = null;
  for (const form of formsOf(rgba, info)) {
    const choosers =
      form.colourType === 3 ? [0, 'minsum', 'pairs'] : [0, 1, 2, 3, 4, 'minsum', 'pairs'];
    for (const choose of choosers) {
      const data = filteredData(form.samples, width, height, form.bpp, choose);
      const idat = deflateSync(data, ZLIB9);
      const size = fileSize(form, idat.length);
      if (best === null || size < best.size) best = { form, data, idat, size };
    }
  }
  // The winner's data once more under zlib's other level-9 tunings: its default memory
  // level, and the strategy meant for filtered data. Either can shave bytes the first
  // pass left; the smallest stream of the three is the one that goes out.
  for (const opts of [
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  ]) {
    const idat = deflateSync(best.data, opts);
    const size = fileSize(best.form, idat.length);
    if (size < best.size) best = { form: best.form, data: best.data, idat, size };
  }
  const chunks = [['IHDR', ihdr(width, height, best.form.colourType)]];
  if (best.form.plte !== null) chunks.push(['PLTE', best.form.plte]);
  if (best.form.trns !== null) chunks.push(['tRNS', best.form.trns]);
  chunks.push(['IDAT', best.idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return assemblePng(chunks);
}

/* ------------------------------------------------------------------ the run */

for (const id of readdirSync(INPUT_DIR).sort()) {
  const stored = readFileSync(join(INPUT_DIR, id, 'image.png'));
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  let out = null;
  try {
    const image = decodeToRgba(stored);
    const squeezed = encodeSmallest(image);
    // Trust nothing: the answer goes out only if our own decoder reads it back as the
    // very same pixels; otherwise the stored file answers, exact by construction.
    const back = decodeToRgba(squeezed);
    if (back.width === image.width && back.height === image.height && back.rgba.length === image.rgba.length) {
      let same = true;
      for (let i = 0; i < image.rgba.length; i++) {
        if (back.rgba[i] !== image.rgba[i]) {
          same = false;
          break;
        }
      }
      if (same) out = squeezed;
    }
  } catch {
    out = null;
  }
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out ?? stored);
}
