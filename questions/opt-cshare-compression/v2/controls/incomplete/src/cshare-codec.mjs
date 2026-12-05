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
 * Partial improvement: per-entry Brotli instead of DEFLATE, still no cross-file
 * solid compression, so redundancy between entries is not exploited.
 */
export function encodeArchive(bundle) {
  if (!bundle || !Array.isArray(bundle.entries)) {
    throw new TypeError('bundle.entries must be an array');
  }
  const headerVersion = bundle.headerVersion ?? XDTSHARE_HEADER_VERSION;
  const header = encodePlainHeader(headerVersion);

  const countBuf = Buffer.alloc(4);
  countBuf.writeUInt32LE(bundle.entries.length, 0);

  const chunks = [header, countBuf];
  for (const entry of bundle.entries) {
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError('Each entry must have a string path');
    }
    const pathBuf = Buffer.from(entry.path, 'utf8');
    const rawBuf = toBufferView(entry.content);
    const compressed = zlib.brotliCompressSync(rawBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_LGWIN]: 22, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: rawBuf.length } });

    const meta = Buffer.alloc(12);
    meta.writeUInt32LE(pathBuf.length, 0);
    meta.writeUInt32LE(rawBuf.length, 4);
    meta.writeUInt32LE(compressed.length, 8);
    chunks.push(meta, pathBuf, compressed);
  }

  const out = Buffer.concat(chunks);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeArchive(bytes) {
  const { headerVersion, payload } = parsePlainHeader(bytes);
  if (payload.length < 4) {
    throw new Error('Truncated archive payload');
  }
  const entryCount = payload.readUInt32LE(0);
  let offset = 4;
  const entries = new Array(entryCount);

  for (let i = 0; i < entryCount; i++) {
    if (offset + 12 > payload.length) {
      throw new Error(`Truncated entry header at index ${i}`);
    }
    const pathLen = payload.readUInt32LE(offset);
    const rawLen = payload.readUInt32LE(offset + 4);
    const compLen = payload.readUInt32LE(offset + 8);
    offset += 12;

    if (offset + pathLen + compLen > payload.length) {
      throw new Error(`Truncated entry data at index ${i}`);
    }
    const entryPath = payload.toString('utf8', offset, offset + pathLen);
    offset += pathLen;
    const compSlice = payload.subarray(offset, offset + compLen);
    offset += compLen;

    const inflated = zlib.brotliDecompressSync(compSlice);
    if (inflated.length !== rawLen) {
      throw new Error(`Size mismatch for ${entryPath}: expected ${rawLen}, got ${inflated.length}`);
    }
    entries[i] = {
      path: entryPath,
      content: new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength),
    };
  }

  if (offset !== payload.length) {
    throw new Error(`Unexpected trailing bytes: ${payload.length - offset}`);
  }
  return { headerVersion, entries };
}
