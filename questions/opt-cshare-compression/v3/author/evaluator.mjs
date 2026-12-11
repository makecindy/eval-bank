import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

// Submission code runs in a child process under Node's permission model: `--permission` since
// Node 22.13 / 23.5, `--experimental-permission` on Node 20 before that, absent before Node 20.
// Without it the submission cannot be isolated, so the run is reported as an environment
// problem instead of being scored.
const PERMISSION_FLAG = ['--permission', '--experimental-permission'].find(
  (flag) => spawnSync(process.execPath, [flag, '-e', ''], { stdio: 'ignore', timeout: 10_000 }).status === 0,
);
if (!PERMISSION_FLAG) {
  trusted.emit({
    status: 'environment_invalid',
    reason: `grading needs Node.js >= 20 for the permission model (found ${process.version})`,
  });
  process.exit(0);
}
const bufferCompare = Buffer.compare;
const randomHex = (n) => crypto.randomBytes(n).toString('hex');
const childNonce = randomHex(16);

const [subSrcDir, corpusLoaderPath, publicCorpusPath, heldOutCorpusPath] = process.argv.slice(2);
if (!subSrcDir || !corpusLoaderPath || !publicCorpusPath || !heldOutCorpusPath) {
  throw new Error('Usage: node evaluator.mjs <subSrcDir> <corpusLoaderPath> <publicCorpus> <heldOutCorpus>');
}

// Product budget: exporting ~1 MB of session data within ~2 s and importing it within ~1 s
// on the grading machine (held-out corpus is ~12 MB raw).
const ENCODE_LIMIT_MS = 24_000;
const DECODE_LIMIT_MS = 12_000;
const FALLBACK_ARCHIVE_BYTES = 100_000_000;

// Held-out corpus: real de-identified session exports from different tasks than the public
// corpus, scrubbed with a different surrogate key (so public-corpus dictionaries do not transfer).

function createDeterministicRng(seed) {
  let state = crypto.createHash('sha256').update(String(seed)).digest();
  let pool = Buffer.alloc(0);
  return {
    bytes(n) {
      while (pool.length < n) {
        state = crypto.createHash('sha256').update(state).digest();
        pool = Buffer.concat([pool, state]);
      }
      const out = pool.subarray(0, n);
      pool = pool.subarray(n);
      return Buffer.from(out);
    },
  };
}

function sha256(u8) {
  return crypto.createHash('sha256').update(u8).digest('hex');
}

async function snapshotDirHashes(dir) {
  const result = {};
  async function walk(cur, relPrefix) {
    const entries = await fs.readdir(cur, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(full, rel);
      } else if (ent.isFile()) {
        const data = await fs.readFile(full);
        result[rel] = sha256(data);
      }
    }
  }
  await walk(dir, '');
  return result;
}

function fingerprintBundle(bundle) {
  return bundle.entries.map((e) => ({
    path: e.path,
    bytes: e.content.byteLength,
    sha256: sha256(e.content),
  }));
}

function verifyPlainHeader(encoded, label) {
  assert.ok(encoded instanceof Uint8Array, `${label}: encoded output must be Uint8Array`);
  assert.ok(encoded.byteLength >= 12, `${label}: encoded output shorter than 12 bytes`);
  const buf = Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
  assert.equal(buf.toString('ascii', 0, 8), 'XDTSHARE', `${label}: bad XDTSHARE magic`);
  assert.equal(buf.readUInt8(8), 1, `${label}: headerVersion must be 1`);
  assert.equal(buf.readUInt8(9), 0, `${label}: cipher must be 0`);
  assert.equal(buf.readUInt16BE(10), 0, `${label}: reserved bytes must be 0`);
}

function verifyDecodedMatches(decoded, expectedFingerprint, label) {
  assert.ok(decoded && typeof decoded === 'object', `${label}: decodeArchive must return an object`);
  assert.equal(decoded.headerVersion, 1, `${label}: decoded headerVersion must be 1`);
  assert.ok(Array.isArray(decoded.entries), `${label}: decoded.entries must be an array`);
  assert.equal(
    decoded.entries.length,
    expectedFingerprint.length,
    `${label}: entry count mismatch (${decoded.entries.length} vs ${expectedFingerprint.length})`,
  );
  for (let i = 0; i < expectedFingerprint.length; i++) {
    const exp = expectedFingerprint[i];
    const got = decoded.entries[i];
    assert.ok(got && typeof got === 'object', `${label}[${i}]: entry missing`);
    assert.equal(got.path, exp.path, `${label}[${i}]: path mismatch (${got.path} vs ${exp.path})`);
    assert.ok(got.content instanceof Uint8Array, `${label}[${i}]: content must be Uint8Array`);
    assert.equal(got.content.byteLength, exp.bytes, `${label}[${i}] (${exp.path}): byte length mismatch`);
    assert.equal(sha256(got.content), exp.sha256, `${label}[${i}] (${exp.path}): SHA-256 mismatch`);
  }
}

function buildAdversarialBundles(createDeterministicRng) {
  const rng = createDeterministicRng('cshare-adversarial-edges-v1');
  const all256 = new Uint8Array(256);
  for (let i = 0; i < 256; i++) all256[i] = i;

  const highEntropy = new Uint8Array(rng.bytes(65_536));

  // Create a non-zero byteOffset Uint8Array view into a larger backing buffer
  const backing = Buffer.alloc(128, 0xaa);
  const innerBytes = Buffer.from('offset-slice-\x00\x01\xff-中文🎉\r\n', 'utf8');
  innerBytes.copy(backing, 23);
  const offsetView = new Uint8Array(backing.buffer, backing.byteOffset + 23, innerBytes.length);

  // PNG-like binary plus colliding base64 text & sentinel strings
  const tinyPng = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    rng.bytes(512),
  ]);
  const tinyPngB64 = tinyPng.toString('base64');

  const emptyBundle = { headerVersion: 1, entries: [] };

  const edgeBundle = {
    headerVersion: 1,
    entries: [
      { path: 'empty.txt', content: new Uint8Array(0) },
      { path: 'empty.json', content: new Uint8Array(0) },
      { path: 'empty.jsonl', content: new Uint8Array(0) },
      { path: 'empty.png', content: new Uint8Array(0) },
      { path: 'all-bytes.bin', content: all256 },
      { path: 'binary-as.json', content: new Uint8Array(all256) },
      { path: 'binary-as.jsonl', content: new Uint8Array(all256) },
      { path: 'notes/会话-日志-🚀.txt', content: Buffer.from('你好世界 🚀👨‍👩‍👧‍👦 café\u0000\uffff\r\nline2\nno-trailing-newline', 'utf8') },
      { path: 'crlf.jsonl', content: Buffer.from('{"a":1}\r\n{"a":2}\r\n', 'utf8') },
      { path: 'no-eol.jsonl', content: Buffer.from('{"a":1}\n{"a":2}', 'utf8') },
      { path: 'pretty4.json', content: Buffer.from('{\n    "a": 1,\n    "b": [1.0, -0]\n}\n', 'utf8') },
      { path: 'dup-keys.json', content: Buffer.from('{"k":1,"k":2}\n', 'utf8') },
      {
        path: 'surrogate-keys.json',
        content: Buffer.from(
          '{"\\ud800":42,"\\udfff":"\\ud800","normal":"padding-to-exceed-64-bytes-threshold-for-json-parser-path"}\n',
          'utf8',
        ),
      },
      { path: 'malformed.jsonl', content: Buffer.from('not-json line\n{broken json\r\n\x00\x01\x02\x1eB:0\x1f@@B64:0@@XDTSHARE\n', 'utf8') },
      { path: 'fake-media.png', content: Buffer.from('actually plain text, not a png\r\n', 'utf8') },
      { path: 'media/tiny.png', content: new Uint8Array(tinyPng) },
      { path: 'sentinel-collide.jsonl', content: Buffer.from(`{"sentinel":"\\u001eB:0\\u001f","raw":"\x1eB:0\x1f","b64":"${tinyPngB64}"}\n`, 'utf8') },
      { path: 'blobs/random-64k.bin', content: highEntropy },
      { path: 'dup/path.txt', content: Buffer.from('version A\n', 'utf8') },
      { path: 'dup/path.txt', content: Buffer.from('version B\r\n', 'utf8') },
      { path: 'dup/path.txt', content: Buffer.from('version A\n', 'utf8') },
      { path: 'views/nonzero-offset.bin', content: offsetView },
    ],
  };

  return [
    { name: 'edge-empty-archive', bundle: emptyBundle },
    { name: 'edge-adversarial-mix', bundle: edgeBundle },
  ];
}

const errors = [];
let gate_exact_lossless = false;
let gate_stateless_isolated_decode = false;
let gate_header_and_limits = false;
let archiveBytes = FALLBACK_ARCHIVE_BYTES;
let details = {};

// Load author-owned corpus loader and corpora before marking submission start,
// so missing or corrupt author assets surface as environment_invalid instead of graded(0%).
const corpusMod = await import(pathToFileURL(corpusLoaderPath).href);
const {
  loadCorpus,
  measureBundleRawBytes,
} = corpusMod;

const publicSuite = loadCorpus(publicCorpusPath);
const heldOutSuite = loadCorpus(heldOutCorpusPath);
const adversarialCases = buildAdversarialBundles(createDeterministicRng);

trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    gate_exact_lossless: false,
    gate_stateless_isolated_decode: false,
    gate_header_and_limits: false,
  },
  metrics: {
    archive_bytes_solid: 3398503,
    archive_bytes_structural: 1955000,
  },
  details: { submissionCrash: reason },
}));

const codecPath = path.join(subSrcDir, 'cshare-codec.mjs');
const srcHashesBefore = await snapshotDirHashes(subSrcDir);
const codecMod = await import(pathToFileURL(codecPath).href);

const {
  encodeArchive,
  decodeArchive,
  XDTSHARE_MAGIC,
  XDTSHARE_PLAIN_HEADER_LENGTH,
} = codecMod;

let headerApiOk = true;
try {
  assert.equal(XDTSHARE_MAGIC, 'XDTSHARE', 'XDTSHARE_MAGIC export mismatch');
  assert.equal(XDTSHARE_PLAIN_HEADER_LENGTH, 12, 'XDTSHARE_PLAIN_HEADER_LENGTH export mismatch');
  assert.equal(typeof encodeArchive, 'function', 'encodeArchive must be a function');
  assert.equal(typeof decodeArchive, 'function', 'decodeArchive must be a function');

  // Invalid headers must throw
  assert.throws(() => decodeArchive(new Uint8Array(0)), 'must reject 0-byte archive');
  assert.throws(() => decodeArchive(new Uint8Array(11)), 'must reject 11-byte archive');
  assert.throws(() => decodeArchive(Buffer.from('BADMAGIC\x01\x00\x00\x00', 'latin1')), 'must reject bad magic');
  assert.throws(() => decodeArchive(Buffer.from('XDTSHARE\x02\x00\x00\x00', 'latin1')), 'must reject headerVersion=2');
  assert.throws(() => decodeArchive(Buffer.from('XDTSHARE\x01\x01\x00\x00', 'latin1')), 'must reject cipher=1');
} catch (err) {
  headerApiOk = false;
  errors.push(`header_api: ${err.message}`);
}

let losslessOk = true;
let allHeadersOk = headerApiOk;
let determinismOk = true;
let heldOutEncodeMs = 0;
let heldOutDecodeMs = 0;
let heldOutRawTotal = 0;
let heldOutEncodedTotal = 0;
const heldOutEncodedRecords = [];
const perBundleStats = [];

// 1. Adversarial edge cases
for (const { name, bundle } of adversarialCases) {
  try {
    const fp = fingerprintBundle(bundle);
    const encoded1 = encodeArchive(bundle);
    verifyPlainHeader(encoded1, name);
    // Input immutability check
    assert.deepEqual(fingerprintBundle(bundle), fp, `${name}: encodeArchive mutated input buffers`);

    const encoded2 = encodeArchive(bundle);
    if (sha256(encoded1) !== sha256(encoded2)) {
      determinismOk = false;
      errors.push(`determinism: ${name} produced different bytes across repeated encodes`);
    }

    // Decode from a non-zero byteOffset Uint8Array view
    const padded = new Uint8Array(encoded1.byteLength + 29);
    padded.set(encoded1, 17);
    const sliced = padded.subarray(17, 17 + encoded1.byteLength);
    const decoded = decodeArchive(sliced);
    verifyDecodedMatches(decoded, fp, name);
  } catch (err) {
    losslessOk = false;
    if (/header|magic|cipher|version|Uint8Array/i.test(err.message)) allHeadersOk = false;
    errors.push(`edge(${name}): ${err.message}`);
  }
}

// 2. Public corpus round-trip verification
for (const bundle of publicSuite.bundles) {
  try {
    const fp = fingerprintBundle(bundle);
    const encoded = encodeArchive(bundle);
    verifyPlainHeader(encoded, `public/${bundle.name}`);
    assert.deepEqual(fingerprintBundle(bundle), fp, `public/${bundle.name}: input mutated`);
    const decoded = decodeArchive(encoded);
    verifyDecodedMatches(decoded, fp, `public/${bundle.name}`);
  } catch (err) {
    losslessOk = false;
    if (/header|magic|cipher|version|Uint8Array/i.test(err.message)) allHeadersOk = false;
    errors.push(`public(${bundle.name}): ${err.message}`);
  }
}

// 3. Held-out unseen corpus: measure archive_bytes + encode/decode timings + verify lossless
for (const bundle of heldOutSuite.bundles) {
  const rawBytes = measureBundleRawBytes(bundle);
  heldOutRawTotal += rawBytes;
  try {
    const fp = fingerprintBundle(bundle);
    const t0 = trusted.now();
    const encoded = encodeArchive(bundle);
    const encMs = trusted.now() - t0;
    heldOutEncodeMs += encMs;

    verifyPlainHeader(encoded, `held-out/${bundle.name}`);
    assert.deepEqual(fingerprintBundle(bundle), fp, `held-out/${bundle.name}: input mutated`);

    const t1 = trusted.now();
    const decoded = decodeArchive(encoded);
    const decMs = trusted.now() - t1;
    heldOutDecodeMs += decMs;

    verifyDecodedMatches(decoded, fp, `held-out/${bundle.name}`);

    heldOutEncodedTotal += encoded.byteLength;
    heldOutEncodedRecords.push({ name: bundle.name, encoded, fp });
    perBundleStats.push({
      name: bundle.name,
      entries: bundle.entries.length,
      raw_bytes: rawBytes,
      archive_bytes: encoded.byteLength,
      encode_ms: Number(encMs.toFixed(1)),
      decode_ms: Number(decMs.toFixed(1)),
    });
  } catch (err) {
    losslessOk = false;
    if (/header|magic|cipher|version|Uint8Array/i.test(err.message)) allHeadersOk = false;
    errors.push(`held-out(${bundle.name}): ${err.message}`);
  }
}

// Held-out determinism spot check on fork-chain-and-media (bundle index 1)
if (heldOutEncodedRecords.length === heldOutSuite.bundles.length) {
  try {
    const b1 = heldOutSuite.bundles[1];
    const reEncoded = encodeArchive(b1);
    if (sha256(reEncoded) !== sha256(heldOutEncodedRecords[1].encoded)) {
      determinismOk = false;
      errors.push('determinism: held-out bundle produced different bytes across repeated encodes');
    }
  } catch (err) {
    determinismOk = false;
    errors.push(`determinism: ${err.message}`);
  }
}

// 4. Stateless isolated child-process decode gate
if (heldOutEncodedRecords.length === heldOutSuite.bundles.length) {
  // Real path: the permission model checks resolved paths (macOS temp dirs sit behind /var -> /private/var).
  const isoRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cshare-iso-decode-')));
  try {
    const archiveDir = path.join(isoRoot, 'archives');
    const childWorkDir = path.join(isoRoot, 'child-cwd');
    const childTmpDir = path.join(isoRoot, 'child-tmp');
    await Promise.all([
      fs.mkdir(archiveDir, { recursive: true }),
      fs.mkdir(childWorkDir, { recursive: true }),
      fs.mkdir(childTmpDir, { recursive: true }),
    ]);

    const archivePaths = [];
    for (let i = 0; i < heldOutEncodedRecords.length; i++) {
      const p = path.join(archiveDir, `bundle-${i}.cshare`);
      await fs.writeFile(p, heldOutEncodedRecords[i].encoded);
      archivePaths.push(p);
    }
    const runnerDir = path.join(isoRoot, 'runner');
    const outDir = path.join(isoRoot, 'decoded');
    await Promise.all([fs.mkdir(runnerDir, { recursive: true }), fs.mkdir(outDir, { recursive: true })]);

    // The child only decodes and writes the bytes it produced; the parent compares them with the
    // original entries. Under the permission model the child can read nothing but the runner, the
    // codec and the archives, so decoding cannot fall back on the corpus files on disk.
    const runnerScript = path.join(runnerDir, 'decode-runner.mjs');
    await fs.writeFile(
      runnerScript,
      [
        "import fs from 'node:fs';",
        "import path from 'node:path';",
        "import { performance } from 'node:perf_hooks';",
        "import { pathToFileURL } from 'node:url';",
        "const nonce = fs.readFileSync(0, 'utf8').trim();",
        "const readFileSync = fs.readFileSync;",
        "const writeFileSync = fs.writeFileSync;",
        "const writeSync = fs.writeSync;",
        "const join = path.join;",
        "const now = performance.now.bind(performance);",
        "const concat = Buffer.concat;",
        "const stringify = JSON.stringify;",
        "const [codecFile, outDir, ...files] = process.argv.slice(2);",
        "const { decodeArchive } = await import(pathToFileURL(codecFile).href);",
        "let totalDecodeMs = 0;",
        "for (let i = 0; i < files.length; i++) {",
        "  const raw = readFileSync(files[i]);",
        "  const u8 = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);",
        "  const t0 = now();",
        "  const res = decodeArchive(u8);",
        "  totalDecodeMs += now() - t0;",
        "  if (!res || res.headerVersion !== 1 || !Array.isArray(res.entries)) {",
        "    throw new Error('Invalid decoded bundle structure');",
        "  }",
        "  const parts = [];",
        "  const index = res.entries.map((e) => {",
        "    if (!(e.content instanceof Uint8Array)) throw new Error('Entry content must be Uint8Array');",
        "    parts.push(e.content);",
        "    return { path: e.path, bytes: e.content.byteLength };",
        "  });",
        "  writeFileSync(join(outDir, `bundle-${i}.json`), stringify({ headerVersion: res.headerVersion, index }));",
        "  writeFileSync(join(outDir, `bundle-${i}.bin`), concat(parts));",
        "}",
        "writeSync(1, `EVAL-RESULT ${nonce} ${stringify({ totalDecodeMs })}\\n`);",
      ].join('\n'),
      'utf8',
    );

    const realSubSrcDir = await fs.realpath(subSrcDir);
    const realCodecPath = path.join(realSubSrcDir, path.relative(subSrcDir, codecPath));
    const sandboxFlags = [
      '--frozen-intrinsics',
      PERMISSION_FLAG,
      `--allow-fs-read=${runnerDir}`,
      `--allow-fs-read=${realSubSrcDir}`,
      `--allow-fs-read=${archiveDir}`,
      `--allow-fs-write=${outDir}`,
    ];
    const stdout = execFileSync(process.execPath, [...sandboxFlags, runnerScript, realCodecPath, outDir, ...archivePaths], {
      cwd: childWorkDir,
      env: {
        PATH: process.env.PATH,
        HOME: childTmpDir,
        TMPDIR: childTmpDir,
        TEMP: childTmpDir,
        TMP: childTmpDir,
      },
      input: `${childNonce}\n`,
      encoding: 'utf8',
      timeout: 30_000,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const tag = `EVAL-RESULT ${childNonce} `;
    const tagged = stdout.split('\n').filter((line) => line.startsWith(tag));
    assert.equal(tagged.length, 1, 'isolated decode did not report exactly one authenticated result');
    const parsed = JSON.parse(tagged[0].slice(tag.length));
    for (let i = 0; i < heldOutEncodedRecords.length; i++) {
      const name = heldOutEncodedRecords[i].name;
      const meta = JSON.parse(await fs.readFile(path.join(outDir, `bundle-${i}.json`), 'utf8'));
      const bin = await fs.readFile(path.join(outDir, `bundle-${i}.bin`));
      const original = heldOutSuite.bundles[i].entries;
      assert.equal(meta.headerVersion, 1, `isolated decode header on ${name}`);
      assert.equal(meta.index.length, original.length, `isolated decode entry count on ${name}`);
      let off = 0;
      for (let k = 0; k < original.length; k++) {
        const want = original[k];
        const wantBytes = typeof want.content === 'string' ? Buffer.from(want.content, 'utf8') : Buffer.from(want.content);
        const got = meta.index[k];
        assert.equal(got.path, want.path, `isolated decode path mismatch on ${name}#${k}`);
        assert.equal(got.bytes, wantBytes.byteLength, `isolated decode size mismatch on ${name}#${k}`);
        assert.equal(bufferCompare(bin.subarray(off, off + got.bytes), wantBytes), 0, `isolated decode content mismatch on ${name}#${k}`);
        off += got.bytes;
      }
      assert.equal(off, bin.byteLength, `isolated decode trailing bytes on ${name}`);
    }

    // Ensure subSrcDir was not modified as a side-channel during encode/decode
    const srcHashesAfter = await snapshotDirHashes(subSrcDir);
    assert.deepEqual(srcHashesAfter, srcHashesBefore, 'submission src/ was mutated during execution');

    gate_stateless_isolated_decode = true;
    details.isolatedDecodeMs = Number(parsed.totalDecodeMs.toFixed(1));
  } catch (err) {
    gate_stateless_isolated_decode = false;
    const stderrTail = typeof err.stderr === 'string' && err.stderr ? ` | stderr: ${err.stderr.slice(-600)}` : '';
    errors.push(`stateless_decode: ${err.message.split('\n')[0].slice(0, 200)}${stderrTail}`);
  } finally {
    await fs.rm(isoRoot, { recursive: true, force: true });
  }
}

const limitsOk =
  heldOutEncodedRecords.length === heldOutSuite.bundles.length &&
  heldOutEncodeMs <= ENCODE_LIMIT_MS &&
  heldOutDecodeMs <= DECODE_LIMIT_MS;

if (!limitsOk && heldOutEncodedRecords.length === heldOutSuite.bundles.length) {
  errors.push(
    `limits: encode=${heldOutEncodeMs.toFixed(1)}ms (limit ${ENCODE_LIMIT_MS}ms), decode=${heldOutDecodeMs.toFixed(1)}ms (limit ${DECODE_LIMIT_MS}ms)`,
  );
}

gate_exact_lossless = losslessOk && heldOutEncodedRecords.length === heldOutSuite.bundles.length;
gate_header_and_limits = allHeadersOk && determinismOk && limitsOk;
archiveBytes =
  heldOutEncodedRecords.length === heldOutSuite.bundles.length && Number.isInteger(heldOutEncodedTotal) && heldOutEncodedTotal > 0
    ? heldOutEncodedTotal
    : FALLBACK_ARCHIVE_BYTES;

details = {
  ...details,
  heldOutRawBytes: heldOutRawTotal,
  heldOutArchiveBytes: archiveBytes,
  heldOutEncodeMs: Number(heldOutEncodeMs.toFixed(1)),
  heldOutDecodeMs: Number(heldOutDecodeMs.toFixed(1)),
  bundles: perBundleStats,
  errors,
};

trusted.emit(({
  status: 'graded',
  items: {
    gate_exact_lossless,
    gate_stateless_isolated_decode,
    gate_header_and_limits,
  },
  metrics: {
    archive_bytes_solid: archiveBytes,
    archive_bytes_structural: archiveBytes,
  },
  details,
}));
