import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { encodeArchive, decodeArchive } from '../src/cshare-codec.mjs';
import { generatePublicSuite, measureBundleRawBytes } from '../lib/corpus-generator.mjs';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

function sha256(u8) {
  return crypto.createHash('sha256').update(u8).digest('hex');
}

export function runPublicBenchmark() {
  const suite = generatePublicSuite();
  const perBundle = [];
  let totalRawBytes = 0;
  let totalArchiveBytes = 0;
  let totalEncodeMs = 0;
  let totalDecodeMs = 0;

  for (const bundle of suite.bundles) {
    const rawBytes = measureBundleRawBytes(bundle);
    const t0 = performance.now();
    const encoded = encodeArchive(bundle);
    const encodeMs = performance.now() - t0;

    const t1 = performance.now();
    const decoded = decodeArchive(encoded);
    const decodeMs = performance.now() - t1;

    if (decoded.entries.length !== bundle.entries.length) {
      throw new Error(`Entry count mismatch on ${bundle.name}`);
    }
    for (let i = 0; i < bundle.entries.length; i++) {
      if (decoded.entries[i].path !== bundle.entries[i].path) {
        throw new Error(`Path mismatch at ${bundle.name}[${i}]`);
      }
      if (sha256(decoded.entries[i].content) !== sha256(bundle.entries[i].content)) {
        throw new Error(`Content hash mismatch at ${bundle.name}:${bundle.entries[i].path}`);
      }
    }

    totalRawBytes += rawBytes;
    totalArchiveBytes += encoded.byteLength;
    totalEncodeMs += encodeMs;
    totalDecodeMs += decodeMs;

    perBundle.push({
      name: bundle.name,
      entries: bundle.entries.length,
      raw_bytes: rawBytes,
      archive_bytes: encoded.byteLength,
      ratio: Number((rawBytes / encoded.byteLength).toFixed(2)),
      encode_ms: Number(encodeMs.toFixed(1)),
      decode_ms: Number(decodeMs.toFixed(1)),
    });
  }

  return {
    suite: suite.suiteName,
    raw_bytes: totalRawBytes,
    archive_bytes: totalArchiveBytes,
    compression_ratio: Number((totalRawBytes / totalArchiveBytes).toFixed(2)),
    encode_ms: Number(totalEncodeMs.toFixed(1)),
    decode_ms: Number(totalDecodeMs.toFixed(1)),
    bundles: perBundle,
  };
}

if (isMainModule()) {
  console.log(JSON.stringify(runPublicBenchmark(), null, 2));
}
