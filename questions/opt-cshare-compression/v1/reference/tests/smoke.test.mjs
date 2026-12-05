import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
  XDTSHARE_MAGIC,
  XDTSHARE_PLAIN_HEADER_LENGTH,
  encodeArchive,
  decodeArchive,
} from '../src/cshare-codec.mjs';
import { generatePublicSuite } from '../lib/corpus-generator.mjs';

function sha256(u8) {
  return crypto.createHash('sha256').update(u8).digest('hex');
}

function assertHeader(encoded) {
  assert.ok(encoded instanceof Uint8Array, 'encodeArchive must return Uint8Array');
  assert.ok(encoded.byteLength >= XDTSHARE_PLAIN_HEADER_LENGTH, 'archive shorter than 12-byte header');
  const buf = Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  assert.equal(buf.toString('ascii', 0, 8), XDTSHARE_MAGIC);
  assert.equal(buf.readUInt8(8), 1, 'headerVersion must be 1');
  assert.equal(buf.readUInt8(9), 0, 'cipher must be 0');
  assert.equal(buf.readUInt16BE(10), 0, 'reserved bytes must be 0');
}

function assertRoundTrip(bundle) {
  const originalHashes = bundle.entries.map((e) => ({
    path: e.path,
    bytes: e.content.byteLength,
    sha256: sha256(e.content),
  }));

  const encoded = encodeArchive(bundle);
  assertHeader(encoded);

  // Verify caller buffers were not mutated.
  for (let i = 0; i < bundle.entries.length; i++) {
    assert.equal(sha256(bundle.entries[i].content), originalHashes[i].sha256, `input mutated at ${bundle.entries[i].path}`);
  }

  const decoded = decodeArchive(encoded);
  assert.equal(decoded.headerVersion, 1);
  assert.equal(decoded.entries.length, bundle.entries.length);

  for (let i = 0; i < bundle.entries.length; i++) {
    assert.equal(decoded.entries[i].path, originalHashes[i].path, `path mismatch at index ${i}`);
    assert.ok(decoded.entries[i].content instanceof Uint8Array, `content must be Uint8Array at ${originalHashes[i].path}`);
    assert.equal(decoded.entries[i].content.byteLength, originalHashes[i].bytes, `length mismatch at ${originalHashes[i].path}`);
    assert.equal(sha256(decoded.entries[i].content), originalHashes[i].sha256, `content hash mismatch at ${originalHashes[i].path}`);
  }
  return encoded;
}

test('XDTSHARE header validation rejects malformed or unsupported headers', () => {
  assert.equal(XDTSHARE_MAGIC, 'XDTSHARE');
  assert.equal(XDTSHARE_PLAIN_HEADER_LENGTH, 12);

  assert.throws(() => decodeArchive(new Uint8Array(4)), /short|invalid|header/i);

  const badMagic = Buffer.from('BADMAGIC\x01\x00\x00\x00', 'latin1');
  assert.throws(() => decodeArchive(badMagic));

  const badVersion = Buffer.from('XDTSHARE\x02\x00\x00\x00', 'latin1');
  assert.throws(() => decodeArchive(badVersion));

  const badCipher = Buffer.from('XDTSHARE\x01\x01\x00\x00', 'latin1');
  assert.throws(() => decodeArchive(badCipher));
});

test('lossless round-trip on adversarial edge cases and non-zero byteOffset views', () => {
  const allBytes = new Uint8Array(256);
  for (let i = 0; i < 256; i++) allBytes[i] = i;

  const emptyBundle = { headerVersion: 1, entries: [] };
  assertRoundTrip(emptyBundle);

  const backing = Buffer.alloc(64);
  Buffer.from('offset-view-payload-\x00\xff-你好🚀', 'utf8').copy(backing, 11);
  const slicedView = new Uint8Array(backing.buffer, backing.byteOffset + 11, 30);

  const edgeBundle = {
    headerVersion: 1,
    entries: [
      { path: 'empty.txt', content: new Uint8Array(0) },
      { path: 'empty.json', content: new Uint8Array(0) },
      { path: 'empty.png', content: new Uint8Array(0) },
      { path: 'all-bytes.bin', content: allBytes },
      { path: 'notes/会话-日志-🚀.txt', content: Buffer.from('你好世界 🚀👨‍👩‍👧‍👦 café\r\nline2\nno-eol', 'utf8') },
      { path: 'malformed.jsonl', content: Buffer.from('not-json\r\n{broken\n\x00\x01\x02\x1e\x1f@@B64:0@@', 'latin1') },
      { path: 'dup.txt', content: Buffer.from('first version\n', 'utf8') },
      { path: 'dup.txt', content: Buffer.from('second version\r\n', 'utf8') },
      { path: 'dup.txt', content: Buffer.from('first version\n', 'utf8') },
      { path: 'sliced-view.bin', content: slicedView },
    ],
  };

  const encoded = assertRoundTrip(edgeBundle);
  const encoded2 = encodeArchive(edgeBundle);
  assert.equal(sha256(encoded), sha256(encoded2), 'encodeArchive must be deterministic');

  // Decode via a non-zero byteOffset Uint8Array view
  const padded = new Uint8Array(encoded.byteLength + 19);
  padded.set(encoded, 13);
  const view = padded.subarray(13, 13 + encoded.byteLength);
  const decodedFromView = decodeArchive(view);
  assert.equal(decodedFromView.entries.length, edgeBundle.entries.length);
  assert.equal(sha256(decodedFromView.entries[3].content), sha256(allBytes));
});

test('lossless round-trip on the full public .cshare corpus', () => {
  const suite = generatePublicSuite();
  assert.equal(suite.bundles.length, 3);
  for (const bundle of suite.bundles) {
    assertRoundTrip(bundle);
  }
});
