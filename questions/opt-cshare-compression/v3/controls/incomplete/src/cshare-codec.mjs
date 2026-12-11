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
 * Reference codec: one solid Brotli stream (quality 11, large window) over a small entry
 * table followed by every entry's bytes in archive order. Cross-file redundancy (the same
 * tool output in messages.jsonl and in the native transcript, repeated prompt blocks) is
 * found by the long window; vendor-encrypted thinking signatures stay near-incompressible.
 */
const BROTLI_ENCODE = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
    [zlib.constants.BROTLI_PARAM_LGWIN]: 26,
    [zlib.constants.BROTLI_PARAM_LARGE_WINDOW]: true,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
  },
};
const BROTLI_DECODE = { params: { [zlib.constants.BROTLI_DECODER_PARAM_LARGE_WINDOW]: true } };

export function encodeArchive(bundle) {
  if (!bundle || !Array.isArray(bundle.entries)) {
    throw new TypeError('bundle.entries must be an array');
  }
  const header = encodePlainHeader(bundle.headerVersion ?? XDTSHARE_HEADER_VERSION);
  const table = [];
  const bodies = [];
  let total = 0;
  for (const entry of bundle.entries) {
    if (!entry || typeof entry.path !== 'string') {
      throw new TypeError('Each entry must have a string path');
    }
    const body = toBufferView(entry.content);
    const pathBuf = Buffer.from(entry.path, 'utf8');
    const meta = Buffer.alloc(8);
    meta.writeUInt32LE(pathBuf.length, 0);
    meta.writeUInt32LE(body.length, 4);
    table.push(meta, pathBuf);
    bodies.push(body);
    total += body.length;
  }
  const count = Buffer.alloc(4);
  count.writeUInt32LE(bundle.entries.length, 0);
  const solid = Buffer.concat([count, ...table, ...bodies]);
  const opts = { params: { ...BROTLI_ENCODE.params, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: solid.length } };
  const out = Buffer.concat([header, zlib.brotliCompressSync(solid, opts)]);
  void total;
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export function decodeArchive(bytes) {
  const { headerVersion, payload } = parsePlainHeader(bytes);
  const solid = zlib.brotliDecompressSync(payload, BROTLI_DECODE);
  if (solid.length < 4) throw new Error('Truncated archive payload');
  const count = solid.readUInt32LE(0);
  let offset = 4;
  const metas = [];
  for (let i = 0; i < count; i++) {
    if (offset + 8 > solid.length) throw new Error(`Truncated entry table at ${i}`);
    const pathLen = solid.readUInt32LE(offset);
    const size = solid.readUInt32LE(offset + 4);
    offset += 8;
    if (offset + pathLen > solid.length) throw new Error(`Truncated path at ${i}`);
    metas.push({ path: solid.toString('utf8', offset, offset + pathLen), size });
    offset += pathLen;
  }
  const entries = metas.map((m) => {
    if (offset + m.size > solid.length) throw new Error(`Truncated body for ${m.path}`);
    const copy = Buffer.from(solid.subarray(offset, offset + m.size));
    offset += m.size;
    return { path: m.path, content: new Uint8Array(copy.buffer, copy.byteOffset, copy.byteLength) };
  });
  if (offset !== solid.length) throw new Error(`Unexpected trailing bytes: ${solid.length - offset}`);
  return { headerVersion, entries };
}
