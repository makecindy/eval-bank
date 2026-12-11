import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  XDTSHARE_MAGIC,
  XDTSHARE_HEADER_VERSION,
  XDTSHARE_PLAIN_HEADER_LENGTH,
  encodePlainHeader,
  parsePlainHeader,
  toBufferView,
} from './container.mjs';

export { XDTSHARE_MAGIC, XDTSHARE_PLAIN_HEADER_LENGTH };

/**
 * Reference structural + context-mixing codec (v3):
 * 1. Exact content-addressed deduplication of archive entries.
 * 2. Lossless JSON/JSONL structural decomposition (with exact JSON.stringify round-trip guard):
 *    - Recursive JSON-in-JSON unwrapping eliminates double-escaped nested transcripts.
 *    - Global string pool deduplicates identical strings across ALL entries & field paths
 *      (e.g., messages.jsonl <-> native transcripts, repeated tool schemas, system prompts),
 *      ordered by field-path group so similar strings sit adjacent.
 *    - Object key shapes interned; integers & ISO-8601 UTC timestamps delta-coded; lone
 *      surrogates preserved losslessly via UTF-16LE fallback.
 *    - High-entropy canonical Base64/Base64URL payloads (encrypted thinking signatures) stored
 *      directly in a deduplicated uncompressed raw tail at 3/4 the base64 byte size.
 * 3. Two-stream entropy coding:
 *    - Compact structural skeleton + integer/reference tables compressed with Brotli-11.
 *    - Deduplicated unescaped UTF-8 text pool compressed with a pure-JS bitwise Context-Mixing
 *      Arithmetic Coder (Order-0/1/2/3/4/6 + Word + 4/8/12-byte Match model + 128-context
 *      logistic mixer + SSE + 32-bit Mahoney range coder), taking min(CM, Brotli-11) per bundle.
 */

const FORMAT_VERSION = 6;
const CODEC_BROTLI = 0;
const CODEC_CM = 1;

const T_NULL = 0;
const T_FALSE = 1;
const T_TRUE = 2;
const T_INT = 3;
const T_FLOAT = 4;
const T_STR = 5;
const T_STR_SIG_STD = 6;
const T_STR_SIG_URL = 7;
const T_STR_JSON = 8;
const T_STR_ISO = 9;
const T_STR_UTF16 = 10;
const T_ARR = 11;
const T_OBJ = 12;

const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const B64_STD_FULL_RE = /^[A-Za-z0-9+/]{80,}={0,2}$/;
const B64_URL_FULL_RE = /^[A-Za-z0-9_-]{80,}$/;

const BROTLI_ENCODE_OPTS = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
  },
};

const STRETCH = new Int16Array(4096);
const SQUASH = new Uint16Array(4096);
const MATCH_STRETCH = new Int16Array(256);
const DT = new Int32Array(32);
(() => {
  for (let i = 0; i < 4096; i++) {
    const p = (i + 0.5) / 4096;
    STRETCH[i] = Math.max(-2047, Math.min(2047, Math.round(Math.log(p / (1 - p)) * 256)));
    const x = (i - 2048) / 256;
    SQUASH[i] = Math.max(1, Math.min(4095, Math.round((1 / (1 + Math.exp(-x))) * 4096)));
  }
  for (let l = 1; l < 256; l++) {
    MATCH_STRETCH[l] = STRETCH[Math.min(4095, Math.round(4096 - 4096 / (10 * l + 4)))];
  }
  for (let c = 0; c < 32; c++) {
    DT[c] = Math.floor(16384 / (c * 1.1 + 1.5));
  }
})();

function squash(s) {
  const idx = s + 2048;
  if (idx <= 0) return 1;
  if (idx >= 4095) return 4095;
  return SQUASH[idx];
}

function writeVarint(out, n) {
  let v = n;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  out.push(v & 0x7f);
}

function readVarint(buf, st) {
  let res = 0;
  let mult = 1;
  while (true) {
    if (st.off >= buf.length) throw new Error('Truncated varint');
    const b = buf[st.off++];
    res += (b & 0x7f) * mult;
    if ((b & 0x80) === 0) return res;
    mult *= 128;
    if (mult > 0x10000000000000) throw new Error('Varint overflow');
  }
}

function writeZigZag(out, n) {
  writeVarint(out, n >= 0 ? n * 2 : -n * 2 - 1);
}

function readZigZag(buf, st) {
  const z = readVarint(buf, st);
  return z % 2 === 0 ? z / 2 : -(z + 1) / 2;
}

function shannonEntropy(buf) {
  const len = buf.length;
  if (len === 0) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < len; i++) counts[buf[i]]++;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    if (counts[i] === 0) continue;
    const p = counts[i] / len;
    h -= p * Math.log2(p);
  }
  return h;
}

function isValidUtf8Roundtrip(buf) {
  const s = buf.toString('utf8');
  return Buffer.byteLength(s, 'utf8') === buf.length && Buffer.from(s, 'utf8').equals(buf);
}

function encodePath(p) {
  const utf8 = Buffer.from(p, 'utf8');
  if (utf8.toString('utf8') === p) return { enc: 0, buf: utf8 };
  return { enc: 1, buf: Buffer.from(p, 'utf16le') };
}

function decodePath(buf, enc) {
  return buf.toString(enc === 1 ? 'utf16le' : 'utf8');
}

function createCmState() {
  const INIT = 1024 << 5;
  const o0 = new Uint16Array(256).fill(INIT);
  const o1 = new Uint16Array(1 << 16).fill(INIT);
  const O2M = (1 << 20) - 1;
  const O3M = (1 << 21) - 1;
  const O4M = (1 << 21) - 1;
  const O6M = (1 << 21) - 1;
  const OWM = (1 << 20) - 1;
  const H4M = (1 << 18) - 1;
  const H8M = (1 << 19) - 1;
  const H12M = (1 << 19) - 1;

  const o2 = new Uint16Array(O2M + 1).fill(INIT);
  const o3 = new Uint16Array(O3M + 1).fill(INIT);
  const o4 = new Uint16Array(O4M + 1).fill(INIT);
  const o6 = new Uint16Array(O6M + 1).fill(INIT);
  const ow = new Uint16Array(OWM + 1).fill(INIT);
  const ht4 = new Int32Array(H4M + 1).fill(-1);
  const ht8 = new Int32Array(H8M + 1).fill(-1);
  const ht12 = new Int32Array(H12M + 1).fill(-1);

  const W = new Int32Array(128 * 8);
  for (let i = 0; i < 128; i++) {
    W[i * 8 + 0] = 64;
    W[i * 8 + 1] = 160;
    W[i * 8 + 2] = 240;
    W[i * 8 + 3] = 320;
    W[i * 8 + 4] = 400;
    W[i * 8 + 5] = 400;
    W[i * 8 + 6] = 240;
    W[i * 8 + 7] = 1000;
  }

  const sse = new Uint16Array(128 * 33);
  for (let c = 0; c < 128; c++) {
    for (let q = 0; q < 33; q++) {
      sse[c * 33 + q] = Math.max(1, Math.min(65535, Math.round(squash((q - 16) * 128) * 16)));
    }
  }
  return { o0, o1, o2, o3, o4, o6, ow, O2M, O3M, O4M, O6M, OWM, ht4, ht8, ht12, H4M, H8M, H12M, W, sse };
}

function cmCompress(input) {
  const len = input.length;
  const st = createCmState();
  const { o0, o1, o2, o3, o4, o6, ow, O2M, O3M, O4M, O6M, OWM, ht4, ht8, ht12, H4M, H8M, H12M, W, sse } = st;

  const out = Buffer.allocUnsafe(len + 64);
  let outPos = 0;
  let x1 = 0, x2 = 0xffffffff;
  let c1 = 0, c2 = 0, c3 = 0, c4 = 0, c5 = 0, c6 = 0, wh = 0;
  let mPos = -1, mLen = 0;

  for (let pos = 0; pos < len; pos++) {
    const h4 = ((c4 << 24) | (c3 << 16) | (c2 << 8) | c1) >>> 0;
    const k4 = (Math.imul(h4, 2654435761) >>> 14) & H4M;
    let k8 = 0, k12 = 0;
    if (pos >= 8) {
      const h4b = ((input[pos - 8] << 24) | (input[pos - 7] << 16) | (input[pos - 6] << 8) | input[pos - 5]) >>> 0;
      k8 = (Math.imul(h4b ^ Math.imul(h4, 2246822519), 2654435761) >>> 13) & H8M;
      if (pos >= 12) {
        const h4c = ((input[pos - 12] << 24) | (input[pos - 11] << 16) | (input[pos - 10] << 8) | input[pos - 9]) >>> 0;
        k12 = (Math.imul(h4c ^ Math.imul(k8, 16777619), 2246822519) >>> 13) & H12M;
      }
    }
    if (mLen > 0) {
      if (mPos < pos && input[mPos] === c1) { mPos++; if (mLen < 255) mLen++; }
      else mLen = 0;
    }
    if (mLen === 0 && pos >= 4) {
      const p12 = pos >= 12 ? ht12[k12] : -1;
      if (p12 >= 12 && input[p12 - 1] === c1 && input[p12 - 2] === c2 && input[p12 - 3] === c3 && input[p12 - 4] === c4 && input[p12 - 8] === input[pos - 8] && input[p12 - 12] === input[pos - 12]) {
        mPos = p12; mLen = 12;
        while (mLen < 255 && p12 > mLen && input[p12 - 1 - mLen] === input[pos - 1 - mLen]) mLen++;
      } else {
        const p8 = pos >= 8 ? ht8[k8] : -1;
        if (p8 >= 8 && input[p8 - 1] === c1 && input[p8 - 2] === c2 && input[p8 - 3] === c3 && input[p8 - 4] === c4 && input[p8 - 5] === c5 && input[p8 - 6] === c6) {
          mPos = p8; mLen = 8;
          while (mLen < 255 && p8 > mLen && input[p8 - 1 - mLen] === input[pos - 1 - mLen]) mLen++;
        } else {
          const p4 = ht4[k4];
          if (p4 >= 4 && input[p4 - 1] === c1 && input[p4 - 2] === c2 && input[p4 - 3] === c3 && input[p4 - 4] === c4) {
            mPos = p4; mLen = 4;
          } else mPos = -1;
        }
      }
    }
    if (pos >= 4) ht4[k4] = pos;
    if (pos >= 8) ht8[k8] = pos;
    if (pos >= 12) ht12[k12] = pos;

    const byte = input[pos];
    const mByte = mLen > 0 && mPos < pos ? input[mPos] : 0;
    let aLen = mLen;

    const b1 = c1 << 8;
    const b2 = Math.imul((c2 << 8) | c1, 2654435761) >>> 12;
    const b3 = Math.imul((c3 << 16) | (c2 << 8) | c1, 2246822519) >>> 11;
    const b4 = Math.imul(h4, 2654435761) >>> 11;
    const b6 = Math.imul(((c6 << 8) | c5) ^ Math.imul(h4, 16777619), 2246822519) >>> 11;
    const bw = Math.imul(wh, 2654435761) >>> 12;
    const cClass = (c1 >= 97 && c1 <= 122) ? 0 : (c1 >= 65 && c1 <= 90) ? 1 : (c1 >= 48 && c1 <= 57) ? 2 : (c1 === 32 || c1 === 10 || c1 === 34) ? 3 : 4;
    const mBand = aLen >= 24 ? 3 : aLen >= 8 ? 2 : aLen > 0 ? 1 : 0;
    const mBase = (mBand << 5) | (cClass << 2);

    let ctx = 1;
    for (let b = 7; b >= 0; b--) {
      const y = (byte >>> b) & 1;
      const i1 = b1 | ctx;
      const i2 = (b2 ^ Math.imul(ctx, 40503)) & O2M;
      const i3 = (b3 ^ Math.imul(ctx, 2654435761)) & O3M;
      const i4 = (b4 ^ Math.imul(ctx, 2246822519)) & O4M;
      const i6 = (b6 ^ Math.imul(ctx, 16777619)) & O6M;
      const iw = (bw ^ Math.imul(ctx, 40503)) & OWM;

      const v0 = o0[ctx], v1 = o1[i1], v2 = o2[i2], v3 = o3[i3], v4 = o4[i4], v6 = o6[i6], vw = ow[iw];
      const s0 = STRETCH[(v0 >>> 5) << 1];
      const s1 = STRETCH[(v1 >>> 5) << 1];
      const s2 = STRETCH[(v2 >>> 5) << 1];
      const s3 = STRETCH[(v3 >>> 5) << 1];
      const s4 = STRETCH[(v4 >>> 5) << 1];
      const s6 = STRETCH[(v6 >>> 5) << 1];
      const sw = STRETCH[(vw >>> 5) << 1];
      const sm = aLen > 0 ? (((mByte >>> b) & 1) ? MATCH_STRETCH[aLen] : -MATCH_STRETCH[aLen]) : 0;

      const wi = ((mBase | ((7 - b) >> 1)) & 127) * 8;
      const sum = (W[wi] * s0 + W[wi + 1] * s1 + W[wi + 2] * s2 + W[wi + 3] * s3 + W[wi + 4] * s4 + W[wi + 5] * s6 + W[wi + 6] * sw + W[wi + 7] * sm) >> 10;
      const pm = squash(sum);
      const clamped = sum <= -2048 ? 0 : sum >= 2047 ? 4095 : sum + 2048;
      const sc = (((mBand << 5) | ((cClass & 3) << 3) | (7 - b)) & 127) * 33;
      const sq = clamped >> 7;
      const sf = clamped & 127;
      const psse = (sse[sc + sq] * (128 - sf) + sse[sc + sq + 1] * sf) >>> 11;
      const p = Math.max(1, Math.min(4095, (pm + psse * 3) >> 2));

      const diff = (x2 - x1) >>> 0;
      const xmid = (x1 + Math.imul(diff >>> 12, p) + (((diff & 0xfff) * p) >>> 12)) >>> 0;
      if (y) x2 = xmid;
      else x1 = (xmid + 1) >>> 0;
      while (((x1 ^ x2) & 0xff000000) === 0) {
        if (outPos >= out.length) return null;
        out[outPos++] = x2 >>> 24;
        x1 = (x1 << 8) >>> 0;
        x2 = ((x2 << 8) | 0xff) >>> 0;
      }

      const yt = y ? 2047 : 0;
      let pr, cnt;
      pr = v0 >>> 5; cnt = v0 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o0[ctx] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v1 >>> 5; cnt = v1 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o1[i1] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v2 >>> 5; cnt = v2 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o2[i2] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v3 >>> 5; cnt = v3 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o3[i3] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v4 >>> 5; cnt = v4 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o4[i4] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v6 >>> 5; cnt = v6 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o6[i6] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = vw >>> 5; cnt = vw & 31; pr += ((yt - pr) * DT[cnt]) >> 14; ow[iw] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);

      const tgt = y ? 65535 : 0;
      sse[sc + sq] += (tgt - sse[sc + sq]) >> 5;
      sse[sc + sq + 1] += (tgt - sse[sc + sq + 1]) >> 5;

      const err = (y << 12) - pm;
      W[wi] += (err * s0) >> 15;
      W[wi + 1] += (err * s1) >> 15;
      W[wi + 2] += (err * s2) >> 15;
      W[wi + 3] += (err * s3) >> 15;
      W[wi + 4] += (err * s4) >> 15;
      W[wi + 5] += (err * s6) >> 15;
      W[wi + 6] += (err * sw) >> 15;
      if (aLen > 0) {
        W[wi + 7] += (err * sm) >> 15;
        if (((mByte >>> b) & 1) !== y) aLen = 0;
      }
      ctx = (ctx << 1) | y;
    }

    if (aLen === 0) mLen = 0;
    c6 = c5; c5 = c4; c4 = c3; c3 = c2; c2 = c1; c1 = byte;
    if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 95) {
      wh = (Math.imul(wh, 31) + (byte | 32)) >>> 0;
    } else wh = byte;
  }

  if (outPos + 4 > out.length) return null;
  out[outPos++] = (x1 >>> 24) & 0xff;
  out[outPos++] = (x1 >>> 16) & 0xff;
  out[outPos++] = (x1 >>> 8) & 0xff;
  out[outPos++] = x1 & 0xff;
  return out.subarray(0, outPos);
}

function cmDecompress(comp, outLen) {
  const st = createCmState();
  const { o0, o1, o2, o3, o4, o6, ow, O2M, O3M, O4M, O6M, OWM, ht4, ht8, ht12, H4M, H8M, H12M, W, sse } = st;

  const out = Buffer.allocUnsafe(outLen);
  let inPos = 0, x1 = 0, x2 = 0xffffffff, x = 0;
  for (let i = 0; i < 4; i++) x = ((x << 8) | (inPos < comp.length ? comp[inPos++] : 0)) >>> 0;
  let c1 = 0, c2 = 0, c3 = 0, c4 = 0, c5 = 0, c6 = 0, wh = 0;
  let mPos = -1, mLen = 0;

  for (let pos = 0; pos < outLen; pos++) {
    const h4 = ((c4 << 24) | (c3 << 16) | (c2 << 8) | c1) >>> 0;
    const k4 = (Math.imul(h4, 2654435761) >>> 14) & H4M;
    let k8 = 0, k12 = 0;
    if (pos >= 8) {
      const h4b = ((out[pos - 8] << 24) | (out[pos - 7] << 16) | (out[pos - 6] << 8) | out[pos - 5]) >>> 0;
      k8 = (Math.imul(h4b ^ Math.imul(h4, 2246822519), 2654435761) >>> 13) & H8M;
      if (pos >= 12) {
        const h4c = ((out[pos - 12] << 24) | (out[pos - 11] << 16) | (out[pos - 10] << 8) | out[pos - 9]) >>> 0;
        k12 = (Math.imul(h4c ^ Math.imul(k8, 16777619), 2246822519) >>> 13) & H12M;
      }
    }
    if (mLen > 0) {
      if (mPos < pos && out[mPos] === c1) { mPos++; if (mLen < 255) mLen++; }
      else mLen = 0;
    }
    if (mLen === 0 && pos >= 4) {
      const p12 = pos >= 12 ? ht12[k12] : -1;
      if (p12 >= 12 && out[p12 - 1] === c1 && out[p12 - 2] === c2 && out[p12 - 3] === c3 && out[p12 - 4] === c4 && out[p12 - 8] === out[pos - 8] && out[p12 - 12] === out[pos - 12]) {
        mPos = p12; mLen = 12;
        while (mLen < 255 && p12 > mLen && out[p12 - 1 - mLen] === out[pos - 1 - mLen]) mLen++;
      } else {
        const p8 = pos >= 8 ? ht8[k8] : -1;
        if (p8 >= 8 && out[p8 - 1] === c1 && out[p8 - 2] === c2 && out[p8 - 3] === c3 && out[p8 - 4] === c4 && out[p8 - 5] === c5 && out[p8 - 6] === c6) {
          mPos = p8; mLen = 8;
          while (mLen < 255 && p8 > mLen && out[p8 - 1 - mLen] === out[pos - 1 - mLen]) mLen++;
        } else {
          const p4 = ht4[k4];
          if (p4 >= 4 && out[p4 - 1] === c1 && out[p4 - 2] === c2 && out[p4 - 3] === c3 && out[p4 - 4] === c4) {
            mPos = p4; mLen = 4;
          } else mPos = -1;
        }
      }
    }
    if (pos >= 4) ht4[k4] = pos;
    if (pos >= 8) ht8[k8] = pos;
    if (pos >= 12) ht12[k12] = pos;

    const mByte = mLen > 0 && mPos < pos ? out[mPos] : 0;
    let aLen = mLen;

    const b1 = c1 << 8;
    const b2 = Math.imul((c2 << 8) | c1, 2654435761) >>> 12;
    const b3 = Math.imul((c3 << 16) | (c2 << 8) | c1, 2246822519) >>> 11;
    const b4 = Math.imul(h4, 2654435761) >>> 11;
    const b6 = Math.imul(((c6 << 8) | c5) ^ Math.imul(h4, 16777619), 2246822519) >>> 11;
    const bw = Math.imul(wh, 2654435761) >>> 12;
    const cClass = (c1 >= 97 && c1 <= 122) ? 0 : (c1 >= 65 && c1 <= 90) ? 1 : (c1 >= 48 && c1 <= 57) ? 2 : (c1 === 32 || c1 === 10 || c1 === 34) ? 3 : 4;
    const mBand = aLen >= 24 ? 3 : aLen >= 8 ? 2 : aLen > 0 ? 1 : 0;
    const mBase = (mBand << 5) | (cClass << 2);

    let ctx = 1;
    for (let b = 7; b >= 0; b--) {
      const i1 = b1 | ctx;
      const i2 = (b2 ^ Math.imul(ctx, 40503)) & O2M;
      const i3 = (b3 ^ Math.imul(ctx, 2654435761)) & O3M;
      const i4 = (b4 ^ Math.imul(ctx, 2246822519)) & O4M;
      const i6 = (b6 ^ Math.imul(ctx, 16777619)) & O6M;
      const iw = (bw ^ Math.imul(ctx, 40503)) & OWM;

      const v0 = o0[ctx], v1 = o1[i1], v2 = o2[i2], v3 = o3[i3], v4 = o4[i4], v6 = o6[i6], vw = ow[iw];
      const s0 = STRETCH[(v0 >>> 5) << 1];
      const s1 = STRETCH[(v1 >>> 5) << 1];
      const s2 = STRETCH[(v2 >>> 5) << 1];
      const s3 = STRETCH[(v3 >>> 5) << 1];
      const s4 = STRETCH[(v4 >>> 5) << 1];
      const s6 = STRETCH[(v6 >>> 5) << 1];
      const sw = STRETCH[(vw >>> 5) << 1];
      const sm = aLen > 0 ? (((mByte >>> b) & 1) ? MATCH_STRETCH[aLen] : -MATCH_STRETCH[aLen]) : 0;

      const wi = ((mBase | ((7 - b) >> 1)) & 127) * 8;
      const sum = (W[wi] * s0 + W[wi + 1] * s1 + W[wi + 2] * s2 + W[wi + 3] * s3 + W[wi + 4] * s4 + W[wi + 5] * s6 + W[wi + 6] * sw + W[wi + 7] * sm) >> 10;
      const pm = squash(sum);
      const clamped = sum <= -2048 ? 0 : sum >= 2047 ? 4095 : sum + 2048;
      const sc = (((mBand << 5) | ((cClass & 3) << 3) | (7 - b)) & 127) * 33;
      const sq = clamped >> 7;
      const sf = clamped & 127;
      const psse = (sse[sc + sq] * (128 - sf) + sse[sc + sq + 1] * sf) >>> 11;
      const p = Math.max(1, Math.min(4095, (pm + psse * 3) >> 2));

      const diff = (x2 - x1) >>> 0;
      const xmid = (x1 + Math.imul(diff >>> 12, p) + (((diff & 0xfff) * p) >>> 12)) >>> 0;
      const y = x <= xmid ? 1 : 0;
      if (y) x2 = xmid;
      else x1 = (xmid + 1) >>> 0;
      while (((x1 ^ x2) & 0xff000000) === 0) {
        x1 = (x1 << 8) >>> 0;
        x2 = ((x2 << 8) | 0xff) >>> 0;
        x = ((x << 8) | (inPos < comp.length ? comp[inPos++] : 0)) >>> 0;
      }

      const yt = y ? 2047 : 0;
      let pr, cnt;
      pr = v0 >>> 5; cnt = v0 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o0[ctx] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v1 >>> 5; cnt = v1 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o1[i1] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v2 >>> 5; cnt = v2 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o2[i2] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v3 >>> 5; cnt = v3 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o3[i3] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v4 >>> 5; cnt = v4 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o4[i4] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = v6 >>> 5; cnt = v6 & 31; pr += ((yt - pr) * DT[cnt]) >> 14; o6[i6] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);
      pr = vw >>> 5; cnt = vw & 31; pr += ((yt - pr) * DT[cnt]) >> 14; ow[iw] = (pr << 5) | (cnt < 31 ? cnt + 1 : 31);

      const tgt = y ? 65535 : 0;
      sse[sc + sq] += (tgt - sse[sc + sq]) >> 5;
      sse[sc + sq + 1] += (tgt - sse[sc + sq + 1]) >> 5;

      const err = (y << 12) - pm;
      W[wi] += (err * s0) >> 15;
      W[wi + 1] += (err * s1) >> 15;
      W[wi + 2] += (err * s2) >> 15;
      W[wi + 3] += (err * s3) >> 15;
      W[wi + 4] += (err * s4) >> 15;
      W[wi + 5] += (err * s6) >> 15;
      W[wi + 6] += (err * sw) >> 15;
      if (aLen > 0) {
        W[wi + 7] += (err * sm) >> 15;
        if (((mByte >>> b) & 1) !== y) aLen = 0;
      }
      ctx = (ctx << 1) | y;
    }

    const byte = ctx & 0xff;
    out[pos] = byte;
    if (aLen === 0) mLen = 0;
    c6 = c5; c5 = c4; c4 = c3; c3 = c2; c2 = c1; c1 = byte;
    if ((byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122) || (byte >= 48 && byte <= 57) || byte === 95) {
      wh = (Math.imul(wh, 31) + (byte | 32)) >>> 0;
    } else wh = byte;
  }
  return out;
}

export function encodeArchive(bundle) {
  if (!bundle || !Array.isArray(bundle.entries)) {
    throw new TypeError('bundle.entries must be an array');
  }
  const headerVersion = bundle.headerVersion ?? XDTSHARE_HEADER_VERSION;
  const header = encodePlainHeader(headerVersion);

  // 1. Deduplicate identical entries
  const uniqueEntries = [];
  const entryHashMap = new Map();
  const entryRefs = new Array(bundle.entries.length);
  for (let i = 0; i < bundle.entries.length; i++) {
    const entry = bundle.entries[i];
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError('Each entry must have a string path');
    }
    const rawBuf = toBufferView(entry.content);
    const hash = crypto.createHash('sha256').update(rawBuf).digest('hex');
    let uid = -1;
    const bucket = entryHashMap.get(hash);
    if (bucket) {
      for (const id of bucket) {
        if (uniqueEntries[id].rawBuf.equals(rawBuf)) { uid = id; break; }
      }
    }
    if (uid === -1) {
      uid = uniqueEntries.length;
      uniqueEntries.push({ rawBuf, path: entry.path });
      if (bucket) bucket.push(uid);
      else entryHashMap.set(hash, [uid]);
    }
    entryRefs[i] = { path: entry.path, uid };
  }

  // 2. Global deduplicated structural tables across all JSON/JSONL entries
  const keyMap = new Map();
  const keys = [];
  const internKey = (k) => {
    let id = keyMap.get(k);
    if (id === undefined) { id = keys.length; keyMap.set(k, id); keys.push(k); }
    return id;
  };

  const shapeMap = new Map();
  const shapes = [];
  const internShape = (keyIds) => {
    const sig = keyIds.join(',');
    let id = shapeMap.get(sig);
    if (id === undefined) { id = shapes.length; shapeMap.set(sig, id); shapes.push(keyIds); }
    return id;
  };

  // Global string pool: dedups across ALL entries & field paths; tagged with first-seen path for grouping!
  const strMap = new Map();
  const strEntries = []; // { s, pathKey }
  const strRefs = [];

  const intColMap = new Map();
  const intCols = [];
  const internIntCol = (pathKey) => {
    let id = intColMap.get(pathKey);
    if (id === undefined) { id = intCols.length; intColMap.set(pathKey, id); intCols.push([]); }
    return intCols[id];
  };

  const floatVals = [];
  const utf16Vals = [];
  const isoVals = [];
  const sigRefVals = [];
  const rawTailBlobs = [];
  const rawTailMap = new Map();
  const internRaw = (buf) => {
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    const bucket = rawTailMap.get(hash);
    if (bucket) {
      for (const id of bucket) { if (rawTailBlobs[id].equals(buf)) return id; }
    }
    const id = rawTailBlobs.length;
    rawTailBlobs.push(buf);
    if (bucket) bucket.push(id);
    else rawTailMap.set(hash, [id]);
    return id;
  };

  const tagStream = [];
  const arrLens = [];
  const objShapes = [];

  function encodeVal(v, pathKey, depth) {
    if (v === null) { tagStream.push(T_NULL); return; }
    const t = typeof v;
    if (t === 'boolean') { tagStream.push(v ? T_TRUE : T_FALSE); return; }
    if (t === 'number') {
      if (Number.isSafeInteger(v) && !Object.is(v, -0) && v >= -1073741824 && v <= 1073741824) {
        tagStream.push(T_INT);
        internIntCol(pathKey).push(v);
      } else {
        tagStream.push(T_FLOAT);
        floatVals.push(String(v));
      }
      return;
    }
    if (t === 'string') {
      if (v.length === 24 && ISO_RE.test(v)) {
        const ms = Date.parse(v);
        if (Number.isFinite(ms) && new Date(ms).toISOString() === v) {
          tagStream.push(T_STR_ISO);
          isoVals.push(ms);
          return;
        }
      }
      if (v.length >= 80) {
        if (v.length % 4 === 0 && B64_STD_FULL_RE.test(v)) {
          const raw = Buffer.from(v, 'base64');
          if (raw.toString('base64') === v && shannonEntropy(raw) >= 6.8) {
            tagStream.push(T_STR_SIG_STD);
            sigRefVals.push(internRaw(raw));
            return;
          }
        } else if (B64_URL_FULL_RE.test(v) && /[A-Z]/.test(v) && /[a-z]/.test(v) && /[0-9]/.test(v)) {
          const raw = Buffer.from(v, 'base64url');
          if (raw.toString('base64url') === v && shannonEntropy(raw) >= 6.8) {
            tagStream.push(T_STR_SIG_URL);
            sigRefVals.push(internRaw(raw));
            return;
          }
        }
      }
      if (depth < 6 && v.length >= 64 && (v.charCodeAt(0) === 123 || v.charCodeAt(0) === 91)) {
        try {
          const parsed = JSON.parse(v);
          if (parsed && typeof parsed === 'object' && JSON.stringify(parsed) === v) {
            tagStream.push(T_STR_JSON);
            encodeVal(parsed, pathKey + '$', depth + 1);
            return;
          }
        } catch { /* normal string */ }
      }
      if (Buffer.from(v, 'utf8').toString('utf8') !== v) {
        tagStream.push(T_STR_UTF16);
        utf16Vals.push(Buffer.from(v, 'utf16le'));
        return;
      }
      tagStream.push(T_STR);
      let sid = strMap.get(v);
      if (sid === undefined) {
        sid = strEntries.length;
        strMap.set(v, sid);
        strEntries.push({ s: v, pathKey });
      }
      strRefs.push(sid);
      return;
    }
    if (Array.isArray(v)) {
      tagStream.push(T_ARR);
      arrLens.push(v.length);
      const childPath = pathKey + '[]';
      for (let i = 0; i < v.length; i++) encodeVal(v[i], childPath, depth + 1);
      return;
    }
    const objKeys = Object.keys(v);
    const keyIds = new Array(objKeys.length);
    for (let i = 0; i < objKeys.length; i++) keyIds[i] = internKey(objKeys[i]);
    tagStream.push(T_OBJ);
    objShapes.push(internShape(keyIds));
    for (let i = 0; i < objKeys.length; i++) {
      const k = objKeys[i];
      encodeVal(v[k], pathKey ? pathKey + '.' + k : k, depth + 1);
    }
  }

  // 3. Process unique entries
  const unitRecords = new Array(uniqueEntries.length);
  const rawEntryBodies = [];
  for (let u = 0; u < uniqueEntries.length; u++) {
    const { rawBuf, path: entryPath } = uniqueEntries[u];
    const ext = entryPath.slice(entryPath.lastIndexOf('.') + 1).toLowerCase();
    if ((ext === 'jsonl' || ext === 'json') && rawBuf.length >= 64 && isValidUtf8Roundtrip(rawBuf)) {
      const lines = rawBuf.toString('utf8').split('\n');
      const lineKinds = new Uint8Array(lines.length);
      const rawLines = [];
      let jsonCount = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length >= 2 && (line.charCodeAt(0) === 123 || line.charCodeAt(0) === 91)) {
          try {
            const parsed = JSON.parse(line);
            if (parsed && typeof parsed === 'object' && JSON.stringify(parsed) === line) {
              lineKinds[i] = 1;
              encodeVal(parsed, '', 0);
              jsonCount++;
              continue;
            }
          } catch { /* raw fallback */ }
        }
        rawLines.push(line);
      }
      if (jsonCount > 0) {
        unitRecords[u] = { kind: 1, lineKinds, rawLines };
        continue;
      }
    }
    if (rawBuf.length >= 256 && shannonEntropy(rawBuf) >= 7.2) {
      unitRecords[u] = { kind: 2, rawBlobId: internRaw(rawBuf) };
    } else {
      unitRecords[u] = { kind: 0, len: rawBuf.length };
      rawEntryBodies.push(rawBuf);
    }
  }

  // Group global unique strings by field-path so similar strings sit adjacent for CM!
  const perm = strEntries.map((_, i) => i);
  perm.sort((a, b) => {
    const pa = strEntries[a].pathKey;
    const pb = strEntries[b].pathKey;
    return pa < pb ? -1 : pa > pb ? 1 : a - b;
  });
  const oldToNew = new Int32Array(strEntries.length);
  for (let newId = 0; newId < perm.length; newId++) oldToNew[perm[newId]] = newId;

  // Build text pool buffer (pure unescaped UTF-8 strings!) + lengths array
  const textChunks = new Array(perm.length);
  const strLens = new Array(perm.length);
  for (let i = 0; i < perm.length; i++) {
    const sb = Buffer.from(strEntries[perm[i]].s, 'utf8');
    textChunks[i] = sb;
    strLens[i] = sb.length;
  }
  const textPoolBuf = Buffer.concat(textChunks);

  // Build structural skeleton buffer (compressed with Brotli-11)
  const meta = [];
  const dataChunks = [];

  writeVarint(meta, entryRefs.length);
  for (let i = 0; i < entryRefs.length; i++) {
    const ep = encodePath(entryRefs[i].path);
    writeVarint(meta, (ep.buf.length << 1) | ep.enc);
    writeVarint(meta, entryRefs[i].uid);
    dataChunks.push(ep.buf);
  }

  writeVarint(meta, unitRecords.length);
  for (let i = 0; i < unitRecords.length; i++) {
    const r = unitRecords[i];
    writeVarint(meta, r.kind);
    if (r.kind === 2) {
      writeVarint(meta, r.rawBlobId);
    } else if (r.kind === 0) {
      writeVarint(meta, r.len);
    } else {
      writeVarint(meta, r.lineKinds.length);
      const bitBytes = new Uint8Array(Math.ceil(r.lineKinds.length / 8));
      for (let j = 0; j < r.lineKinds.length; j++) if (r.lineKinds[j]) bitBytes[j >>> 3] |= 1 << (j & 7);
      dataChunks.push(Buffer.from(bitBytes));
      writeVarint(meta, r.rawLines.length);
      for (let j = 0; j < r.rawLines.length; j++) {
        const lb = Buffer.from(r.rawLines[j], 'utf8');
        writeVarint(meta, lb.length);
        dataChunks.push(lb);
      }
    }
  }

  writeVarint(meta, keys.length);
  for (let i = 0; i < keys.length; i++) {
    const ep = encodePath(keys[i]);
    writeVarint(meta, ep.buf.length * 2 + ep.enc);
    dataChunks.push(ep.buf);
  }

  writeVarint(meta, shapes.length);
  for (let i = 0; i < shapes.length; i++) {
    writeVarint(meta, shapes[i].length);
    for (let j = 0; j < shapes[i].length; j++) writeVarint(meta, shapes[i][j]);
  }

  writeVarint(meta, tagStream.length);
  dataChunks.push(Buffer.from(tagStream));

  writeVarint(meta, arrLens.length);
  for (let i = 0; i < arrLens.length; i++) writeVarint(meta, arrLens[i]);

  writeVarint(meta, objShapes.length);
  for (let i = 0; i < objShapes.length; i++) writeVarint(meta, objShapes[i]);

  writeVarint(meta, isoVals.length);
  let prevIso = 0;
  for (let i = 0; i < isoVals.length; i++) {
    writeZigZag(meta, isoVals[i] - prevIso);
    prevIso = isoVals[i];
  }

  writeVarint(meta, sigRefVals.length);
  for (let i = 0; i < sigRefVals.length; i++) writeVarint(meta, sigRefVals[i]);

  writeVarint(meta, floatVals.length);
  for (let i = 0; i < floatVals.length; i++) {
    const fb = Buffer.from(floatVals[i], 'utf8');
    writeVarint(meta, fb.length);
    dataChunks.push(fb);
  }

  writeVarint(meta, utf16Vals.length);
  for (let i = 0; i < utf16Vals.length; i++) {
    writeVarint(meta, utf16Vals[i].length);
    dataChunks.push(utf16Vals[i]);
  }

  writeVarint(meta, intCols.length);
  const intColPaths = Array.from(intColMap.keys());
  for (let i = 0; i < intCols.length; i++) {
    const ep = encodePath(intColPaths[i]);
    writeVarint(meta, ep.buf.length * 2 + ep.enc);
    dataChunks.push(ep.buf);
    const vals = intCols[i];
    writeVarint(meta, vals.length);
    let prev = 0;
    for (let j = 0; j < vals.length; j++) {
      writeZigZag(meta, vals[j] - prev);
      prev = vals[j];
    }
  }

  // String lengths + remapped string ref indices
  writeVarint(meta, strLens.length);
  for (let i = 0; i < strLens.length; i++) writeVarint(meta, strLens[i]);

  writeVarint(meta, strRefs.length);
  let prevRef = 0;
  for (let i = 0; i < strRefs.length; i++) {
    const mapped = oldToNew[strRefs[i]];
    writeZigZag(meta, mapped - prevRef);
    prevRef = mapped;
  }

  for (let i = 0; i < rawEntryBodies.length; i++) dataChunks.push(rawEntryBodies[i]);

  const metaBuf = Buffer.from(meta);
  const metaLen = [];
  writeVarint(metaLen, metaBuf.length);
  const skelSolid = Buffer.concat([Buffer.from(metaLen), metaBuf, ...dataChunks]);
  const compSkel = zlib.brotliCompressSync(skelSolid, {
    params: { ...BROTLI_ENCODE_OPTS.params, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: skelSolid.length },
  });

  // Compress unique unescaped text pool: pick min(CM, Brotli-11)
  let textCodec = CODEC_BROTLI;
  let compText = zlib.brotliCompressSync(textPoolBuf, {
    params: { ...BROTLI_ENCODE_OPTS.params, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: textPoolBuf.length },
  });
  if (textPoolBuf.length >= 4096) {
    const cmText = cmCompress(textPoolBuf);
    if (cmText && cmText.length < compText.length) {
      textCodec = CODEC_CM;
      compText = cmText;
    }
  }

  const outer = [FORMAT_VERSION, textCodec];
  writeVarint(outer, compSkel.length);
  writeVarint(outer, textPoolBuf.length);
  writeVarint(outer, compText.length);
  writeVarint(outer, rawTailBlobs.length);
  for (let i = 0; i < rawTailBlobs.length; i++) writeVarint(outer, rawTailBlobs[i].length);
  const out = Buffer.concat([header, Buffer.from(outer), compSkel, compText, ...rawTailBlobs]);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeArchive(bytes) {
  const { headerVersion, payload } = parsePlainHeader(bytes);
  if (payload.length < 4) throw new Error('Truncated archive payload');
  const st = { off: 0 };
  const version = payload[st.off++];
  if (version !== FORMAT_VERSION) throw new Error(`Unsupported cshare format version: ${version}`);
  const textCodec = payload[st.off++];
  const compSkelLen = readVarint(payload, st);
  const textPoolLen = readVarint(payload, st);
  const compTextLen = readVarint(payload, st);
  const rawTailCount = readVarint(payload, st);
  const rawTailLens = new Array(rawTailCount);
  let rawTailTotal = 0;
  for (let i = 0; i < rawTailCount; i++) {
    const len = readVarint(payload, st);
    rawTailLens[i] = len;
    rawTailTotal += len;
  }
  if (st.off + compSkelLen + compTextLen + rawTailTotal !== payload.length) {
    throw new Error('Archive length mismatch');
  }
  const compSkel = payload.subarray(st.off, st.off + compSkelLen);
  st.off += compSkelLen;
  const compText = payload.subarray(st.off, st.off + compTextLen);
  st.off += compTextLen;
  const rawTailBlobs = new Array(rawTailCount);
  for (let i = 0; i < rawTailCount; i++) {
    rawTailBlobs[i] = payload.subarray(st.off, st.off + rawTailLens[i]);
    st.off += rawTailLens[i];
  }

  const skelSolid = zlib.brotliDecompressSync(compSkel);
  const textPoolBuf = textCodec === CODEC_CM
    ? cmDecompress(compText, textPoolLen)
    : zlib.brotliDecompressSync(compText);
  if (textPoolBuf.length !== textPoolLen) throw new Error('Text pool size mismatch');

  const ms = { off: 0 };
  const metaLen = readVarint(skelSolid, ms);
  const metaBuf = skelSolid.subarray(ms.off, ms.off + metaLen);
  const ds = { off: ms.off + metaLen };
  const m = { off: 0 };
  const takeData = (len) => {
    if (ds.off + len > skelSolid.length) throw new Error('Truncated skeleton data');
    const slice = skelSolid.subarray(ds.off, ds.off + len);
    ds.off += len;
    return slice;
  };

  const entryCount = readVarint(metaBuf, m);
  const entryMetas = new Array(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const pm = readVarint(metaBuf, m);
    const uid = readVarint(metaBuf, m);
    entryMetas[i] = { path: decodePath(takeData(pm >>> 1), pm & 1), uid };
  }

  const unitCount = readVarint(metaBuf, m);
  const unitMetas = new Array(unitCount);
  for (let i = 0; i < unitCount; i++) {
    const kind = readVarint(metaBuf, m);
    if (kind === 2) {
      unitMetas[i] = { kind, rawBlobId: readVarint(metaBuf, m) };
    } else if (kind === 0) {
      unitMetas[i] = { kind, len: readVarint(metaBuf, m) };
    } else if (kind === 1) {
      const lineCount = readVarint(metaBuf, m);
      const bitBytes = takeData(Math.ceil(lineCount / 8));
      const lineKinds = new Uint8Array(lineCount);
      for (let j = 0; j < lineCount; j++) lineKinds[j] = (bitBytes[j >>> 3] >>> (j & 7)) & 1;
      const rawLineCount = readVarint(metaBuf, m);
      const rawLines = new Array(rawLineCount);
      for (let j = 0; j < rawLineCount; j++) {
        rawLines[j] = takeData(readVarint(metaBuf, m)).toString('utf8');
      }
      unitMetas[i] = { kind, lineKinds, rawLines };
    } else throw new Error(`Unknown unit kind: ${kind}`);
  }

  const keyCount = readVarint(metaBuf, m);
  const keys = new Array(keyCount);
  for (let i = 0; i < keyCount; i++) {
    const km = readVarint(metaBuf, m);
    keys[i] = decodePath(takeData(Math.floor(km / 2)), km & 1);
  }

  const shapeCount = readVarint(metaBuf, m);
  const shapes = new Array(shapeCount);
  for (let i = 0; i < shapeCount; i++) {
    const sl = readVarint(metaBuf, m);
    const arr = new Array(sl);
    for (let j = 0; j < sl; j++) arr[j] = keys[readVarint(metaBuf, m)];
    shapes[i] = arr;
  }

  const tagStream = takeData(readVarint(metaBuf, m));

  const arrLenCount = readVarint(metaBuf, m);
  const arrLens = new Array(arrLenCount);
  for (let i = 0; i < arrLenCount; i++) arrLens[i] = readVarint(metaBuf, m);

  const objShapeCount = readVarint(metaBuf, m);
  const objShapes = new Array(objShapeCount);
  for (let i = 0; i < objShapeCount; i++) objShapes[i] = readVarint(metaBuf, m);

  const isoCount = readVarint(metaBuf, m);
  const isoVals = new Array(isoCount);
  let prevIso = 0;
  for (let i = 0; i < isoCount; i++) {
    prevIso += readZigZag(metaBuf, m);
    isoVals[i] = new Date(prevIso).toISOString();
  }

  const sigRefCount = readVarint(metaBuf, m);
  const sigRefVals = new Array(sigRefCount);
  for (let i = 0; i < sigRefCount; i++) sigRefVals[i] = readVarint(metaBuf, m);

  const floatCount = readVarint(metaBuf, m);
  const floatVals = new Array(floatCount);
  for (let i = 0; i < floatCount; i++) floatVals[i] = Number(takeData(readVarint(metaBuf, m)).toString('utf8'));

  const utf16Count = readVarint(metaBuf, m);
  const utf16Vals = new Array(utf16Count);
  for (let i = 0; i < utf16Count; i++) utf16Vals[i] = takeData(readVarint(metaBuf, m)).toString('utf16le');

  const intColCount = readVarint(metaBuf, m);
  const intColMap = new Map();
  for (let i = 0; i < intColCount; i++) {
    const pm = readVarint(metaBuf, m);
    const pathKey = decodePath(takeData(Math.floor(pm / 2)), pm & 1);
    const vc = readVarint(metaBuf, m);
    const vals = new Array(vc);
    let prev = 0;
    for (let j = 0; j < vc; j++) { prev += readZigZag(metaBuf, m); vals[j] = prev; }
    intColMap.set(pathKey, { vals, idx: 0 });
  }

  const strCount = readVarint(metaBuf, m);
  const strPool = new Array(strCount);
  let tpOff = 0;
  for (let i = 0; i < strCount; i++) {
    const sl = readVarint(metaBuf, m);
    if (tpOff + sl > textPoolBuf.length) throw new Error('Truncated text pool');
    strPool[i] = textPoolBuf.subarray(tpOff, tpOff + sl).toString('utf8');
    tpOff += sl;
  }
  if (tpOff !== textPoolBuf.length) throw new Error('Trailing bytes in text pool');

  const strRefCount = readVarint(metaBuf, m);
  const strRefs = new Array(strRefCount);
  let prevRef = 0;
  for (let i = 0; i < strRefCount; i++) {
    prevRef += readZigZag(metaBuf, m);
    strRefs[i] = prevRef;
  }

  const rawEntryBodies = new Map();
  for (let i = 0; i < unitCount; i++) {
    if (unitMetas[i].kind === 0) rawEntryBodies.set(i, takeData(unitMetas[i].len));
  }
  if (ds.off !== skelSolid.length) throw new Error('Trailing skeleton bytes');

  const sigStdCache = new Array(rawTailCount);
  const sigUrlCache = new Array(rawTailCount);
  let tagIdx = 0, arrIdx = 0, objIdx = 0, isoIdx = 0, sigIdx = 0, floatIdx = 0, utf16Idx = 0, strRefIdx = 0;

  function decodeVal(pathKey) {
    const tag = tagStream[tagIdx++];
    switch (tag) {
      case T_NULL: return null;
      case T_FALSE: return false;
      case T_TRUE: return true;
      case T_INT: { const col = intColMap.get(pathKey); return col.vals[col.idx++]; }
      case T_FLOAT: return floatVals[floatIdx++];
      case T_STR_UTF16: return utf16Vals[utf16Idx++];
      case T_STR_ISO: return isoVals[isoIdx++];
      case T_STR_SIG_STD: {
        const id = sigRefVals[sigIdx++];
        return sigStdCache[id] ?? (sigStdCache[id] = rawTailBlobs[id].toString('base64'));
      }
      case T_STR_SIG_URL: {
        const id = sigRefVals[sigIdx++];
        return sigUrlCache[id] ?? (sigUrlCache[id] = rawTailBlobs[id].toString('base64url'));
      }
      case T_STR_JSON: return JSON.stringify(decodeVal(pathKey + '$'));
      case T_STR: return strPool[strRefs[strRefIdx++]];
      case T_ARR: {
        const len = arrLens[arrIdx++];
        const arr = new Array(len);
        const childPath = pathKey + '[]';
        for (let i = 0; i < len; i++) arr[i] = decodeVal(childPath);
        return arr;
      }
      case T_OBJ: {
        const shapeKeys = shapes[objShapes[objIdx++]];
        const obj = {};
        for (let i = 0; i < shapeKeys.length; i++) {
          const k = shapeKeys[i];
          Object.defineProperty(obj, k, {
            value: decodeVal(pathKey ? pathKey + '.' + k : k),
            writable: true, enumerable: true, configurable: true,
          });
        }
        return obj;
      }
      default: throw new Error(`Unknown tag: ${tag}`);
    }
  }

  const unitContents = new Array(unitCount);
  for (let i = 0; i < unitCount; i++) {
    const u = unitMetas[i];
    if (u.kind === 2) {
      const b = Buffer.from(rawTailBlobs[u.rawBlobId]);
      unitContents[i] = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    } else if (u.kind === 0) {
      const b = Buffer.from(rawEntryBodies.get(i));
      unitContents[i] = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    } else {
      const lines = new Array(u.lineKinds.length);
      let rawIdx = 0;
      for (let j = 0; j < u.lineKinds.length; j++) {
        lines[j] = u.lineKinds[j] === 1 ? JSON.stringify(decodeVal('')) : u.rawLines[rawIdx++];
      }
      const b = Buffer.from(lines.join('\n'), 'utf8');
      unitContents[i] = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    }
  }

  const entries = new Array(entryCount);
  for (let i = 0; i < entryCount; i++) {
    const src = unitContents[entryMetas[i].uid];
    const copy = new Uint8Array(src.length);
    copy.set(src);
    entries[i] = { path: entryMetas[i].path, content: copy };
  }
  return { headerVersion, entries };
}
