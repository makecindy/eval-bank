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

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|mp4|webm)$/i;
const B64_TOKEN_PREFIX = '\x1eB:';
const B64_TOKEN_SUFFIX = '\x1f';
const B64_TOKEN_RE = /\x1eB:(\d+)\x1f/g;

// Entry encoding modes:
//   0 = raw bytes inside solid Brotli stream
//   1 = deduplicated store-only media blob (index into media table)
//   2 = canonical compact JSON (restored via JSON.stringify(obj, null, 2) + '\n')
//   3 = UTF-8 text with inline Base64 media tokens referencing media table
const MODE_RAW = 0;
const MODE_MEDIA_STORE = 1;
const MODE_PRETTY_JSON2 = 2;
const MODE_INLINE_B64_REF = 3;

function isExactUtf8(buf, str) {
  return Buffer.byteLength(str, 'utf8') === buf.length && Buffer.from(str, 'utf8').equals(buf);
}

/**
 * Reference `.cshare` codec:
 * - Content-hash deduplication + store-only storage for binary media blobs
 * - Inline Base64-to-media deduplication inside JSONL transcripts
 * - Lossless pretty-printed JSON compaction (verified bit-exact)
 * - Solid cross-file Brotli compression (quality 5, lgwin 24)
 */
export function encodeArchive(bundle) {
  if (!bundle || !Array.isArray(bundle.entries)) {
    throw new TypeError('bundle.entries must be an array');
  }
  const headerVersion = bundle.headerVersion ?? XDTSHARE_HEADER_VERSION;
  const header = encodePlainHeader(headerVersion);

  // Pass 1: deduplicate store-only binary media blobs and build Base64 lookup list
  const mediaBlobs = [];
  const mediaHashToIdx = new Map();
  const entryMediaIdx = new Array(bundle.entries.length).fill(-1);
  const b64Refs = [];

  for (let i = 0; i < bundle.entries.length; i++) {
    const entry = bundle.entries[i];
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError('Each entry must have a string path');
    }
    const rawBuf = toBufferView(entry.content);
    if (MEDIA_EXT_RE.test(entry.path)) {
      const digest = crypto.createHash('sha256').update(rawBuf).digest('hex');
      let idx = mediaHashToIdx.get(digest);
      if (idx === undefined) {
        idx = mediaBlobs.length;
        mediaHashToIdx.set(digest, idx);
        const copy = Buffer.from(rawBuf);
        mediaBlobs.push(copy);
        if (copy.length >= 256) {
          b64Refs.push([copy.toString('base64'), idx]);
        }
      }
      entryMediaIdx[i] = idx;
    }
  }

  // Pass 2: build ordered TOC + solid stream chunks
  const toc = new Array(bundle.entries.length);
  const solidChunks = [];

  for (let i = 0; i < bundle.entries.length; i++) {
    const entry = bundle.entries[i];
    const mediaIdx = entryMediaIdx[i];
    if (mediaIdx >= 0) {
      toc[i] = [entry.path, MODE_MEDIA_STORE, mediaIdx];
      continue;
    }

    const rawBuf = toBufferView(entry.content);
    let outBuf = rawBuf;
    let mode = MODE_RAW;

    if (entry.path.endsWith('.json') && rawBuf.length > 0) {
      const str = rawBuf.toString('utf8');
      if (isExactUtf8(rawBuf, str)) {
        try {
          const parsed = JSON.parse(str);
          if (JSON.stringify(parsed, null, 2) + '\n' === str) {
            outBuf = Buffer.from(JSON.stringify(parsed), 'utf8');
            mode = MODE_PRETTY_JSON2;
          }
        } catch {
          // Malformed JSON: fall back to raw binary mode
        }
      }
    } else if (entry.path.endsWith('.jsonl') && b64Refs.length > 0 && rawBuf.length >= 256) {
      const str = rawBuf.toString('utf8');
      if (isExactUtf8(rawBuf, str) && !str.includes(B64_TOKEN_PREFIX)) {
        let transformed = str;
        let changed = false;
        for (const [b64, idx] of b64Refs) {
          if (transformed.includes(b64)) {
            transformed = transformed.split(b64).join(`${B64_TOKEN_PREFIX}${idx}${B64_TOKEN_SUFFIX}`);
            changed = true;
          }
        }
        if (changed) {
          outBuf = Buffer.from(transformed, 'utf8');
          mode = MODE_INLINE_B64_REF;
        }
      }
    }

    toc[i] = [entry.path, mode, outBuf.length];
    solidChunks.push(outBuf);
  }

  const tocBuf = Buffer.from(JSON.stringify(toc), 'utf8');
  const tocLenBuf = Buffer.alloc(4);
  tocLenBuf.writeUInt32LE(tocBuf.length, 0);
  const solidInput = Buffer.concat([tocLenBuf, tocBuf, ...solidChunks]);

  const solidCompressed = zlib.brotliCompressSync(solidInput, {
    params: {
      [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
      [zlib.constants.BROTLI_PARAM_LGWIN]: 24,
    },
  });

  const sectionHdr = Buffer.alloc(8);
  sectionHdr.writeUInt32LE(solidCompressed.length, 0);
  sectionHdr.writeUInt32LE(mediaBlobs.length, 4);

  const parts = [header, sectionHdr, solidCompressed];
  for (const blob of mediaBlobs) {
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(blob.length, 0);
    parts.push(lenBuf, blob);
  }

  const out = Buffer.concat(parts);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeArchive(bytes) {
  const { headerVersion, payload } = parsePlainHeader(bytes);
  if (payload.length < 8) {
    throw new Error('Truncated archive payload');
  }
  const solidLen = payload.readUInt32LE(0);
  const mediaCount = payload.readUInt32LE(4);
  let offset = 8;

  if (offset + solidLen > payload.length) {
    throw new Error('Truncated solid Brotli payload');
  }
  const solidRaw = zlib.brotliDecompressSync(payload.subarray(offset, offset + solidLen));
  offset += solidLen;

  const mediaBlobs = new Array(mediaCount);
  for (let i = 0; i < mediaCount; i++) {
    if (offset + 4 > payload.length) {
      throw new Error(`Truncated media header at index ${i}`);
    }
    const len = payload.readUInt32LE(offset);
    offset += 4;
    if (offset + len > payload.length) {
      throw new Error(`Truncated media body at index ${i}`);
    }
    mediaBlobs[i] = Buffer.from(payload.subarray(offset, offset + len));
    offset += len;
  }

  if (offset !== payload.length) {
    throw new Error(`Unexpected trailing bytes: ${payload.length - offset}`);
  }
  if (solidRaw.length < 4) {
    throw new Error('Truncated solid TOC length');
  }

  const tocLen = solidRaw.readUInt32LE(0);
  let solidPos = 4;
  if (solidPos + tocLen > solidRaw.length) {
    throw new Error('Truncated solid TOC');
  }
  const toc = JSON.parse(solidRaw.toString('utf8', solidPos, solidPos + tocLen));
  solidPos += tocLen;

  const mediaB64Cache = new Map();
  const getMediaB64 = (idx) => {
    let cached = mediaB64Cache.get(idx);
    if (cached === undefined) {
      const blob = mediaBlobs[idx];
      if (!blob) throw new Error(`Invalid media reference index ${idx}`);
      cached = blob.toString('base64');
      mediaB64Cache.set(idx, cached);
    }
    return cached;
  };

  const entries = new Array(toc.length);
  for (let i = 0; i < toc.length; i++) {
    const [entryPath, mode, arg] = toc[i];
    if (mode === MODE_MEDIA_STORE) {
      const blob = mediaBlobs[arg];
      if (!blob) throw new Error(`Invalid media blob index ${arg} for ${entryPath}`);
      const copy = Buffer.from(blob);
      entries[i] = {
        path: entryPath,
        content: new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength),
      };
      continue;
    }

    if (solidPos + arg > solidRaw.length) {
      throw new Error(`Truncated solid entry data for ${entryPath}`);
    }
    const slice = solidRaw.subarray(solidPos, solidPos + arg);
    solidPos += arg;

    let restored;
    if (mode === MODE_RAW) {
      restored = Buffer.from(slice);
    } else if (mode === MODE_PRETTY_JSON2) {
      const parsed = JSON.parse(slice.toString('utf8'));
      restored = Buffer.from(JSON.stringify(parsed, null, 2) + '\n', 'utf8');
    } else if (mode === MODE_INLINE_B64_REF) {
      const expanded = slice.toString('utf8').replace(B64_TOKEN_RE, (_, idxStr) => getMediaB64(Number(idxStr)));
      restored = Buffer.from(expanded, 'utf8');
    } else {
      throw new Error(`Unknown entry encoding mode ${mode} for ${entryPath}`);
    }

    entries[i] = {
      path: entryPath,
      content: new Uint8Array(restored.buffer, restored.byteOffset, restored.byteLength),
    };
  }

  if (solidPos !== solidRaw.length) {
    throw new Error(`Unexpected trailing solid bytes: ${solidRaw.length - solidPos}`);
  }

  return { headerVersion, entries };
}
