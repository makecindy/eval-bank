/**
 * Outer XDTSHARE plain header framing (pure helpers, zero IO).
 *
 * Layout (12 bytes):
 *   0..7   ASCII "XDTSHARE"
 *   8      headerVersion = 1 (uint8)
 *   9      cipher = 0 (uint8, plaintext)
 *   10..11 reserved = 0x0000 (uint16)
 */

export const XDTSHARE_MAGIC = 'XDTSHARE';
export const XDTSHARE_HEADER_VERSION = 1;
export const XDTSHARE_PLAIN_HEADER_LENGTH = 12;

export function toBufferView(bytes) {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('Expected Uint8Array or Buffer');
  }
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function encodePlainHeader(headerVersion = XDTSHARE_HEADER_VERSION) {
  if (headerVersion !== XDTSHARE_HEADER_VERSION) {
    throw new Error(`Unsupported headerVersion: ${headerVersion}`);
  }
  const header = Buffer.alloc(XDTSHARE_PLAIN_HEADER_LENGTH);
  header.write(XDTSHARE_MAGIC, 0, 'ascii');
  header.writeUInt8(headerVersion, 8);
  header.writeUInt8(0, 9);
  header.writeUInt16BE(0, 10);
  return header;
}

export function parsePlainHeader(bytes) {
  const buf = toBufferView(bytes);
  if (buf.length < XDTSHARE_PLAIN_HEADER_LENGTH) {
    throw new Error('Archive too short for XDTSHARE header');
  }
  if (buf.toString('ascii', 0, 8) !== XDTSHARE_MAGIC) {
    throw new Error('Invalid XDTSHARE magic');
  }
  const headerVersion = buf.readUInt8(8);
  if (headerVersion !== XDTSHARE_HEADER_VERSION) {
    throw new Error(`Unsupported XDTSHARE headerVersion: ${headerVersion}`);
  }
  const cipher = buf.readUInt8(9);
  if (cipher !== 0) {
    throw new Error(`Unsupported XDTSHARE cipher: ${cipher}`);
  }
  return {
    headerVersion,
    cipher,
    payload: buf.subarray(XDTSHARE_PLAIN_HEADER_LENGTH),
  };
}
