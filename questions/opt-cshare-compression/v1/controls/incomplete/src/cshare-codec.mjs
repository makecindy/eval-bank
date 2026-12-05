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

const MEDIA_EXT_RE = /\.(png|jpe?g|webp|gif|mp4|webm|pdf|zip)$/i;

/**
 * Incomplete optimization control:
 * Adds media content-hash deduplication and store-only handling for incompressible
 * media blobs, but still compresses every non-media entry independently with
 * per-file raw DEFLATE (level 6) — missing solid cross-file compression and
 * domain-aware structural transforms.
 */
export function encodeArchive(bundle) {
  if (!bundle || !Array.isArray(bundle.entries)) {
    throw new TypeError('bundle.entries must be an array');
  }
  const headerVersion = bundle.headerVersion ?? XDTSHARE_HEADER_VERSION;
  const header = encodePlainHeader(headerVersion);

  const blobs = [];
  const mediaHashToIdx = new Map();
  const table = new Array(bundle.entries.length);

  for (let i = 0; i < bundle.entries.length; i++) {
    const entry = bundle.entries[i];
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError('Each entry must have a string path');
    }
    const rawBuf = toBufferView(entry.content);
    if (MEDIA_EXT_RE.test(entry.path)) {
      const digest = crypto.createHash('sha256').update(rawBuf).digest('hex');
      let blobIdx = mediaHashToIdx.get(digest);
      if (blobIdx === undefined) {
        blobIdx = blobs.length;
        mediaHashToIdx.set(digest, blobIdx);
        blobs.push({ stored: true, rawLen: rawBuf.length, data: Buffer.from(rawBuf) });
      }
      table[i] = [entry.path, blobIdx];
    } else {
      const blobIdx = blobs.length;
      const compressed = zlib.deflateRawSync(rawBuf, { level: 6 });
      blobs.push({ stored: false, rawLen: rawBuf.length, data: compressed });
      table[i] = [entry.path, blobIdx];
    }
  }

  const tocComp = zlib.deflateRawSync(Buffer.from(JSON.stringify(table), 'utf8'), { level: 6 });
  const sectionHdr = Buffer.alloc(8);
  sectionHdr.writeUInt32LE(tocComp.length, 0);
  sectionHdr.writeUInt32LE(blobs.length, 4);

  const parts = [header, sectionHdr, tocComp];
  for (const blob of blobs) {
    const bh = Buffer.alloc(9);
    bh.writeUInt8(blob.stored ? 1 : 0, 0);
    bh.writeUInt32LE(blob.rawLen, 1);
    bh.writeUInt32LE(blob.data.length, 5);
    parts.push(bh, blob.data);
  }

  const out = Buffer.concat(parts);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeArchive(bytes) {
  const { headerVersion, payload } = parsePlainHeader(bytes);
  if (payload.length < 8) {
    throw new Error('Truncated archive payload');
  }
  const tocCompLen = payload.readUInt32LE(0);
  const blobCount = payload.readUInt32LE(4);
  let offset = 8;

  if (offset + tocCompLen > payload.length) {
    throw new Error('Truncated TOC section');
  }
  const table = JSON.parse(zlib.inflateRawSync(payload.subarray(offset, offset + tocCompLen)).toString('utf8'));
  offset += tocCompLen;

  const decodedBlobs = new Array(blobCount);
  for (let i = 0; i < blobCount; i++) {
    if (offset + 9 > payload.length) {
      throw new Error(`Truncated blob header at index ${i}`);
    }
    const stored = payload.readUInt8(offset) === 1;
    const rawLen = payload.readUInt32LE(offset + 1);
    const dataLen = payload.readUInt32LE(offset + 5);
    offset += 9;
    if (offset + dataLen > payload.length) {
      throw new Error(`Truncated blob body at index ${i}`);
    }
    const slice = payload.subarray(offset, offset + dataLen);
    offset += dataLen;

    const raw = stored ? Buffer.from(slice) : zlib.inflateRawSync(slice);
    if (raw.length !== rawLen) {
      throw new Error(`Decoded blob length mismatch at index ${i}`);
    }
    decodedBlobs[i] = raw;
  }

  if (offset !== payload.length) {
    throw new Error(`Unexpected trailing bytes: ${payload.length - offset}`);
  }

  const entries = table.map(([entryPath, blobIdx]) => {
    const blob = decodedBlobs[blobIdx];
    if (!blob) throw new Error(`Invalid blob index ${blobIdx} for ${entryPath}`);
    const copy = Buffer.from(blob);
    return {
      path: entryPath,
      content: new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength),
    };
  });

  return { headerVersion, entries };
}
