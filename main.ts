// png-squeeze-01 entry v1: lossless PNG re-encoder.
// Decode the stored RGBA PNG, pick the smallest colour form (palette / grey /
// grey+alpha / RGB / RGBA, with a tRNS key where that saves a channel), filter
// each row by the minimum signed-sum heuristic, and compress with a custom
// lazy-matching LZ77 + per-block dynamic Huffman DEFLATE, keeping whichever of
// it or zlib level 9 is smaller. Deterministic: fixed work counts, no clock,
// no environment-dependent choices.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(buf) {
  let a = 1, b = 0;
  for (let i = 0; i < buf.length;) {
    const end = Math.min(buf.length, i + 5552);
    for (; i < end; i++) { a += buf[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ---------------------------------------------------------------- PNG decode
const CHAN = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8, width = 0, height = 0, ct = 6, palette = null, trns = null;
  const idat = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = view.getUint32(at + 8); height = view.getUint32(at + 12); ct = data[9];
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = CHAN[ct], stride = width * bpp;
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1, o = y * stride, p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height, rgba = new Uint8Array(n * 4);
  if (ct === 6) rgba.set(samples);
  else if (ct === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s]; rgba[d + 1] = samples[s + 1]; rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (ct === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g; rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (ct === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s]; rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3, lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3]; lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4]; rgba[d + 1] = lut[e * 4 + 1]; rgba[d + 2] = lut[e * 4 + 2]; rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- PNG encode
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0); out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2); out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, ct) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width); v.setUint32(4, height);
  d[8] = 8; d[9] = ct;
  return d;
}

// ---------------------------------------------------------------- filtering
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
  for (let i = 0; i < row.length; i++) { const v = row[i]; s += v < 128 ? v : 256 - v; }
  return s;
}
// Each row: the filter with the least signed sum (ties -> lower type).
function filterMinsum(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const s = signedSum(trial[t]);
      if (s < best) { best = s; type = t; }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
// Every row with one fixed filter type.
function filterFixed(samples, width, height, bpp, type) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    raw[at] = type;
    filterRow(type, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
  }
  return raw;
}
// Each row: the filter with the fewest distinct neighbouring byte pairs.
function filterPairs(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const row = trial[t];
      let n = 0;
      stamp++;
      for (let i = 1; i < row.length; i++) {
        const pair = (row[i - 1] << 8) | row[i];
        if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
      }
      if (n < best) { best = n; type = t; }
    }
    const at = y * (stride + 1);
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}
function filterBy(samples, width, height, bpp, choice) {
  if (choice === 'minsum') return filterMinsum(samples, width, height, bpp);
  if (choice === 'pairs') return filterPairs(samples, width, height, bpp);
  if (choice === 'brute') return filterBrute(samples, width, height, bpp);
  return filterFixed(samples, width, height, bpp, choice);
}
// Each row: the filter whose row compresses smallest by zlib level 4 given
// the 32 KiB already written before it as dictionary (the reference's brute
// force). Costs one small deflate per filter per row, but it finds choices
// the heuristics miss.
function filterBrute(samples, width, height, bpp) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    const dict = raw.subarray(Math.max(0, at - 32768), at);
    let best = Infinity, type = 0;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      const len = deflateSync(trial[t], dict.length === 0
        ? { level: 4, memLevel: 9 }
        : { level: 4, memLevel: 9, dictionary: dict }).length;
      if (len < best) { best = len; type = t; }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true, grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  let colours = null;
  if (!many) {
    colours = [...counts.entries()].map(([word, count]) => ({
      r: word & 0xff, g: (word >>> 8) & 0xff, b: (word >>> 16) & 0xff, a: (word >>> 24) & 0xff,
      word, count,
    }));
  }
  return { opaque, grey, colours };
}
// The single fully-transparent value usable as a tRNS key, or null.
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
function paletteForm(rgba, colours, order) {
  const lum = (c) => 299 * c.r + 587 * c.g + 114 * c.b;
  const entries = [...colours].sort((x, y) => {
    const ta = x.a === 255 ? 1 : 0, tb = y.a === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r; plte[i * 3 + 1] = c.g; plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}
function channelForm(rgba, grey, opaque) {
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct, trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const ch = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  const n = rgba.length >>> 2;
  if (ct === 6) return { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null };
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return { colourType: ct, bpp: ch, samples: out, plte: null, trns };
}
function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    forms.push(paletteForm(rgba, colours, 'count'));
    forms.push(paletteForm(rgba, colours, 'luminance'));
    if (!grey) return forms;
  }
  forms.push(channelForm(rgba, grey, opaque));
  return forms;
}
const chunkBytes = (f) => (f.plte === null ? 0 : 12 + f.plte.length) + (f.trns === null ? 0 : 12 + f.trns.length);

// ---------------------------------------------------------------- DEFLATE
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
function lenSym(len) { for (let i = 28; i >= 0; i--) if (len >= LEN_BASE[i]) return 257 + i; return 257; }
function distSym(d) { for (let i = 29; i >= 0; i--) if (d >= DIST_BASE[i]) return i; return 0; }
// O(1) extra-bit counts for the match scorer (built once, no per-candidate loops).
const LEN_EXTRA_BY_LEN = (() => {
  const t = new Uint8Array(259);
  for (let len = 3; len <= 258; len++) t[len] = LEN_EXTRA[lenSym(len) - 257];
  return t;
})();
const DIST_EXTRA_BY_DIST = (() => {
  const t = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) t[d] = DIST_EXTRA[distSym(d)];
  return t;
})();

const CHAIN = 256;      // max hash-chain candidates per position
const NICE_LEN = 258;   // stop searching once a match this long is found
const BLOCK = 65536;    // input bytes per dynamic-Huffman block

function lzParse(data) {
  const n = data.length;
  const syms = new Uint16Array(n + 1);
  const lens = new Uint16Array(n + 1);
  const dists = new Uint16Array(n + 1);
  const bounds = [0];
  let nt = 0;
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n);
  let nextBound = BLOCK;
  const hashAt = (p) => ((data[p] << 10) ^ (data[p + 1] << 5) ^ data[p + 2]) & 0xffff;
  const insert = (p) => { const h = hashAt(p); prev[p] = head[h]; head[h] = p; };
  const find = (p) => {
    let bestLen = 0, bestDist = 0, bestScore = -1, maxLen = 0;
    const h = hashAt(p);
    let c = head[h], cnt = 0;
    const maxLenCap = Math.min(258, n - p);
    while (c >= 0 && cnt < CHAIN) {
      cnt++;
      const dist = p - c;
      if (dist > 32768) break;
      // A later candidate is always farther away, so one that cannot beat the
      // longest length seen cannot beat the best score either: skip it.
      if (maxLen > 0 && maxLen < maxLenCap && data[c + maxLen] !== data[p + maxLen]) { c = prev[c]; continue; }
      let len = 0;
      while (len < maxLenCap && data[c + len] === data[p + len]) len++;
      if (len > maxLen) maxLen = len;
      if (len >= 3) {
        // Prefer a near match over a far one that is only slightly longer:
        // score a match by the bytes it saves minus the bits its distance costs.
        const score = len * 8 - LEN_EXTRA_BY_LEN[len] - DIST_EXTRA_BY_DIST[dist];
        if (score > bestScore) {
          bestScore = score; bestLen = len; bestDist = dist;
          if (len >= NICE_LEN) break;
        }
      }
      c = prev[c];
    }
    return [bestLen, bestDist, bestScore];
  };
  let pos = 0;
  while (pos < n) {
    if (pos >= nextBound) { bounds.push(nt); nextBound += BLOCK; }
    if (pos + 3 <= n) {
      const [len, dist, score] = find(pos);
      if (len >= 3) {
        // Lazy evaluation, skipped when the match is already long: the next
        // position's match cannot repay the lost byte then.
        let score2 = -1;
        if (len < 32 && pos + 1 + 3 <= n) score2 = find(pos + 1)[2];
        if (score2 > score) {
          syms[nt] = data[pos]; lens[nt] = 0; dists[nt] = 0; nt++;
          insert(pos); pos++; continue;
        }
        syms[nt] = lenSym(len); lens[nt] = len; dists[nt] = dist; nt++;
        for (let k = 1; k < len; k++) if (pos + k + 3 <= n) insert(pos + k);
        insert(pos);
        pos += len; continue;
      }
    }
    syms[nt] = data[pos]; lens[nt] = 0; dists[nt] = 0; nt++;
    if (pos + 3 <= n) insert(pos);
    pos++;
  }
  bounds.push(nt);
  return { syms: syms.subarray(0, nt), lens: lens.subarray(0, nt), dists: dists.subarray(0, nt), bounds };
}

// Huffman code lengths from frequencies (heap tree, zlib-style overflow fix).
function buildLengths(freq, maxLen) {
  const n = freq.length;
  const lens = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) syms.push(i);
  if (syms.length === 0) return lens;
  if (syms.length === 1) { lens[syms[0]] = 1; return lens; }
  const wt = new Float64Array(2 * n);
  const parent = new Int32Array(2 * n).fill(-1);
  for (let i = 0; i < n; i++) wt[i] = freq[i];
  const heap = [];
  const push = (id) => {
    heap.push(id);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (wt[heap[p]] - wt[heap[i]] < 0 || (wt[heap[p]] === wt[heap[i]] && heap[p] < heap[i])) break;
      const t = heap[p]; heap[p] = heap[i]; heap[i] = t; i = p;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && (wt[heap[l]] < wt[heap[m]] || (wt[heap[l]] === wt[heap[m]] && heap[l] < heap[m]))) m = l;
        if (r < heap.length && (wt[heap[r]] < wt[heap[m]] || (wt[heap[r]] === wt[heap[m]] && heap[r] < heap[m]))) m = r;
        if (m === i) break;
        const t = heap[m]; heap[m] = heap[i]; heap[i] = t; i = m;
      }
    }
    return top;
  };
  for (const s of syms) push(s);
  let next = n;
  while (heap.length > 1) {
    const a = pop(), b = pop();
    wt[next] = wt[a] + wt[b];
    parent[a] = next; parent[b] = next;
    push(next); next++;
  }
  for (const s of syms) {
    let d = 0, x = s;
    while (parent[x] >= 0) { d++; x = parent[x]; }
    lens[s] = d;
  }
  const bl = new Uint32Array(32);
  for (const s of syms) bl[lens[s]]++;
  let overflow = 0;
  for (let l = maxLen + 1; l < 32; l++) overflow += bl[l];
  if (overflow > 0) {
    do {
      let bits = maxLen - 1;
      while (bl[bits] === 0) bits--;
      bl[bits]--; bl[bits + 1] += 2; bl[maxLen]--; overflow -= 2;
    } while (overflow > 0);
    const ordered = [...syms].sort((a, b) => freq[b] - freq[a] || a - b);
    let k = 0;
    for (let l = 1; l <= maxLen; l++) for (let j = 0; j < bl[l]; j++) lens[ordered[k++]] = l;
  }
  return lens;
}
function kraftOk(lens, used, maxLen = 15) {
  let sum = 0;
  for (const s of used) {
    if (lens[s] === 0 || lens[s] > maxLen) return false;
    sum += 1 << (maxLen - lens[s]);
  }
  return sum === (1 << maxLen);
}
function canonical(lens) {
  const n = lens.length, codes = new Uint32Array(n);
  const bl = new Uint32Array(16);
  for (let i = 0; i < n; i++) bl[lens[i]]++;
  let code = 0;
  const next = new Uint32Array(16);
  for (let b = 1; b < 16; b++) { code = (code + bl[b - 1]) << 1; next[b] = code; }
  for (let i = 0; i < n; i++) { const l = lens[i]; if (l) codes[i] = next[l]++; }
  return codes;
}
function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | (code & 1); code >>= 1; }
  return r;
}
class BitW {
  constructor(cap) { this.buf = new Uint8Array(cap); this.n = 0; this.acc = 0; this.cnt = 0; }
  push(b) {
    if (this.n >= this.buf.length) { const nb = new Uint8Array(this.buf.length * 2); nb.set(this.buf); this.buf = nb; }
    this.buf[this.n++] = b;
  }
  put(v, len) {
    this.acc |= (v << this.cnt) >>> 0; this.cnt += len;
    while (this.cnt >= 8) { this.push(this.acc & 255); this.acc >>>= 8; this.cnt -= 8; }
  }
  putCode(codes, lens, sym) { this.put(revBits(codes[sym], lens[sym]), lens[sym]); }
  finish() { if (this.cnt > 0) { this.push(this.acc & 255); this.acc = 0; this.cnt = 0; } return this.buf.subarray(0, this.n); }
}
const FIXED_LL = (() => {
  const l = new Uint8Array(288);
  for (let i = 0; i < 144; i++) l[i] = 8;
  for (let i = 144; i < 256; i++) l[i] = 9;
  for (let i = 256; i < 280; i++) l[i] = 7;
  for (let i = 280; i < 288; i++) l[i] = 8;
  return l;
})();
const FIXED_D = new Uint8Array(30).fill(5);
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function emitTokens(bw, toks, from, to, lcodes, llens, dcodes, dlens) {
  const { syms, lens, dists } = toks;
  for (let i = from; i < to; i++) {
    const s = syms[i];
    bw.putCode(lcodes, llens, s);
    if (s >= 257) {
      const li = s - 257, len = lens[i];
      if (LEN_EXTRA[li]) bw.put(len - LEN_BASE[li], LEN_EXTRA[li]);
      const ds = distSym(dists[i]);
      bw.putCode(dcodes, dlens, ds);
      if (DIST_EXTRA[ds]) bw.put(dists[i] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.putCode(lcodes, llens, 256);
}

function deflateCustom(data) {
  const toks = lzParse(data);
  const { syms, bounds } = toks;
  const bw = new BitW(data.length + 1024);
  bw.put(0x78, 8); bw.put(0x9c, 8); // zlib header (CMF/FLG)
  for (let b = 0; b < bounds.length - 1; b++) {
    const from = bounds[b], to = bounds[b + 1];
    if (to === from) continue;
    // This block is the last non-empty one exactly when every later bound
    // equals its end (all later blocks are empty).
    let isLast = true;
    for (let k = b + 2; k < bounds.length; k++) if (bounds[k] !== to) { isLast = false; break; }
    const lf = new Uint32Array(288), df = new Uint32Array(30);
    for (let i = from; i < to; i++) {
      const s = syms[i];
      lf[s]++;
      if (s >= 257) df[distSym(toks.dists[i])]++;
    }
    lf[256]++;
    // At least two literal/length codes must exist.
    let usedLL = 0, firstLL = -1;
    for (let i = 0; i < 288; i++) if (lf[i] > 0) { usedLL++; if (firstLL < 0) firstLL = i; }
    if (usedLL === 1) { lf[firstLL === 0 ? 1 : 0] = 1; }
    let usedD = 0;
    for (let i = 0; i < 30; i++) if (df[i] > 0) usedD++;
    if (usedD === 0) df[0] = 1;
    const ll = buildLengths(lf, 15), dl = buildLengths(df, 15);
    const llUsed = [], dUsed = [];
    for (let i = 0; i < 288; i++) if (lf[i] > 0) llUsed.push(i);
    for (let i = 0; i < 30; i++) if (df[i] > 0) dUsed.push(i);
    let llens = ll, dlens = dl, fixed = false;
    if (!kraftOk(ll, llUsed) || !kraftOk(dl, dUsed)) fixed = true;
    // Dynamic header data, built before any header bit is written so a bad
    // code-length code can still fall back to fixed Huffman for this block.
    let hlit = 287, hdist = 29, hclen = 19, items = null, clLens = null;
    if (!fixed) {
      while (hlit > 256 && llens[hlit] === 0) hlit--;
      while (hdist > 0 && dlens[hdist] === 0) hdist--;
      const all = new Uint8Array(hlit + 1 + hdist + 1);
      all.set(llens.subarray(0, hlit + 1), 0);
      all.set(dlens.subarray(0, hdist + 1), hlit + 1);
      // RLE-encode the code lengths.
      items = [];
      let i = 0;
      while (i < all.length) {
        const v = all[i];
        if (v === 0) {
          let j = i;
          while (j < all.length && all[j] === 0) j++;
          let run = j - i;
          while (run >= 11) { const t = Math.min(run, 138); items.push([18, t - 11, 7]); run -= t; }
          if (run >= 3) { items.push([17, run - 3, 3]); run = 0; }
          while (run > 0) { items.push([0, 0, 0]); run--; }
          i = j;
        } else {
          items.push([v, 0, 0]); i++;
          let j = i;
          while (j < all.length && all[j] === v) j++;
          let run = j - i;
          while (run >= 3) { const t = Math.min(run, 6); items.push([16, t - 3, 2]); run -= t; }
          while (run > 0) { items.push([v, 0, 0]); run--; }
          i = j;
        }
      }
      const clf = new Uint32Array(19);
      for (const [s] of items) clf[s]++;
      // A code-length code of a single symbol is incomplete and inflate
      // rejects it: give an unused symbol a dummy frequency.
      let clCount = 0;
      for (let s = 0; s < 19; s++) if (clf[s] > 0) clCount++;
      if (clCount === 1) for (let s = 0; s < 19; s++) if (clf[s] === 0) { clf[s] = 1; break; }
      clLens = buildLengths(clf, 7);
      const clUsed = [];
      for (let s = 0; s < 19; s++) if (clf[s] > 0) clUsed.push(s);
      if (!kraftOk(clLens, clUsed, 7)) fixed = true;
    }
    if (fixed) { llens = FIXED_LL; dlens = FIXED_D; }
    const lcodes = canonical(llens), dcodes = canonical(dlens);
    bw.put(isLast ? 1 : 0, 1);
    if (fixed) {
      bw.put(1, 2);
      emitTokens(bw, toks, from, to, lcodes, llens, dcodes, dlens);
      continue;
    }
    bw.put(2, 2);
    hclen = 19;
    while (hclen > 4 && clLens[CL_ORDER[hclen - 1]] === 0) hclen--;
    const clCodes = canonical(clLens);
    bw.put(hlit - 256, 5); // HLIT-257  (count = hlit+1)
    bw.put(hdist, 5);              // HDIST-1   (count = hdist+1)
    bw.put(hclen - 4, 4);
    for (let k = 0; k < hclen; k++) bw.put(clLens[CL_ORDER[k]], 3);
    for (const [s, ev, eb] of items) {
      bw.putCode(clCodes, clLens, s);
      if (eb) bw.put(ev, eb);
    }
    emitTokens(bw, toks, from, to, lcodes, llens, dcodes, dlens);
  }
  const body = bw.finish();
  const out = new Uint8Array(body.length + 4);
  out.set(body, 0);
  new DataView(out.buffer).setUint32(body.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- per image
function encodeImage(rgba, width, height) {
  // Screen every form x filter choice by zlib level 6, keep the smallest.
  // Fixed filters beat the min-sum heuristic on these screenshots: unfiltered
  // rows repeat exactly across rows, which LZ77 exploits and filtering breaks.
  let best = null;
  for (const form of formsOf(rgba)) {
    const choices = form.colourType === 3 ? [0, 'minsum', 'pairs'] : [0, 1, 2, 4, 'minsum', 'pairs'];
    for (const choice of choices) {
      const filtered = filterBy(form.samples, width, height, form.bpp, choice);
      const screened = deflateSync(filtered, { level: 6, memLevel: 8 }).length + chunkBytes(form);
      if (best === null || screened < best.bytes) best = { form, filtered, bytes: screened };
    }
  }
  const { form, filtered } = best;
  // Brute-force filter search on the winning form: often beats every
  // heuristic choice by a little. Screened the same way as the rest.
  const brute = filterBrute(form.samples, width, height, form.bpp);
  const bruteBytes = deflateSync(brute, { level: 6, memLevel: 8 }).length + chunkBytes(form);
  const data = bruteBytes < best.bytes ? brute : filtered;
  const z9 = deflateSync(data, { level: 9, memLevel: 9 });
  const z9f = deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED });
  let idat = z9.length <= z9f.length ? z9 : z9f;
  const custom = deflateCustom(data);
  // Never ship a stream our own decoder cannot read back exactly.
  if (custom.length < idat.length) {
    try {
      const back = inflateSync(custom);
      if (back.length === data.length && Buffer.from(back).equals(Buffer.from(data))) idat = custom;
    } catch { /* keep zlib */ }
  }
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { rgba, width, height } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(rgba, width, height));
}
