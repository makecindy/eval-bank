import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir, baseDir] = process.argv.slice(2);
const load = async (dir) => {
  const [acp, pi, payload] = await Promise.all([
    import(pathToFileURL(path.join(dir, 'acp-line-decoder.mjs')).href),
    import(pathToFileURL(path.join(dir, 'pi-jsonl-reader.mjs')).href),
    import(pathToFileURL(path.join(dir, 'payload-parser.mjs')).href),
  ]);
  return { acp, pi, payload };
};

const sub = await load(subDir);
const base = await load(baseDir);

function checkFramingCorrectness() {
  // 1. ACP: multi-byte UTF-8 split across Uint8Array chunks, CRLF split across chunks, empty line skip, trailing flush.
  {
    const expected = [];
    const actual = [];
    const dBase = new base.acp.AcpLineDecoder((l) => expected.push(l), 64);
    const dSub = new sub.acp.AcpLineDecoder((l) => actual.push(l), 64);
    const utf8 = Buffer.from('{"msg":"你好🚀世界"}\r\n   \r\n{"k":"v"}', 'utf8');
    // Split mid-emoji and right between \r and \n.
    const cuts = [0, 10, 12, 14, 15, 19, 20, 21, 22, utf8.length];
    for (let i = 0; i < cuts.length - 1; i += 1) {
      const slice = utf8.subarray(cuts[i], cuts[i + 1]);
      dBase.push(slice);
      dSub.push(slice);
    }
    dBase.flush();
    dSub.flush();
    assert.deepEqual(actual, expected);
    assert.deepEqual(actual, ['{"msg":"你好🚀世界"}', '{"k":"v"}']);
  }

  // 2. ACP: AcpLineTooLongError thrown across multiple newline-free chunks & clean recovery after error.
  {
    const lines = [];
    const d = new sub.acp.AcpLineDecoder((l) => lines.push(l), 20);
    d.push('1234567890');
    d.push('1234567890');
    assert.throws(() => d.push('X'), (e) => e instanceof sub.acp.AcpLineTooLongError && e.limit === 20);
    // Recovery after oversized error.
    d.push('{"recovered":true}\n');
    d.flush();
    assert.deepEqual(lines, ['{"recovered":true}']);
  }

  // 3. ACP: exact limit with trailing \r\n should NOT throw.
  {
    const lines = [];
    const d = new sub.acp.AcpLineDecoder((l) => lines.push(l), 20);
    d.push('a'.repeat(19));
    d.push('\r\n');
    d.flush();
    assert.deepEqual(lines, ['a'.repeat(19)]);
  }

  // 4. Pi: multi-byte UTF-8 split, CRLF split, empty lines preserved, oversized multi-chunk resync + decoder reset!
  {
    const runPiCase = (mod) => {
      const s = new EventEmitter();
      const lines = [];
      let oversized = 0;
      mod.attachJsonlReader(s, (l) => lines.push(l), () => { oversized += 1; }, 24);
      const first = Buffer.from('{"a":"中文🎯"}\r\n\n', 'utf8');
      s.emit('data', first.subarray(0, 8));
      s.emit('data', first.subarray(8, 15));
      s.emit('data', first.subarray(15));
      // Oversized line split across chunks ending with a truncated UTF-8 lead byte before newline!
      const badTail = Buffer.concat([Buffer.from('x'.repeat(20)), Buffer.from([0xF0, 0x9F])]);
      s.emit('data', Buffer.from('y'.repeat(15)));
      s.emit('data', badTail);
      s.emit('data', Buffer.from('zzz\n{"ok":"正常"}\n'));
      // Single-chunk oversized complete line followed immediately by a valid line.
      s.emit('data', Buffer.from('z'.repeat(30) + '\n{"after":2}\r'));
      s.emit('data', Buffer.from('\n{"tail":3}'));
      // Stream error must not throw.
      s.emit('error', new Error('ignore'));
      s.emit('end');
      return { lines, oversized };
    };
    const exp = runPiCase(base.pi);
    const act = runPiCase(sub.pi);
    assert.deepEqual(act, exp);
    assert.equal(act.oversized, 2);
    assert.ok(act.lines.includes('{"ok":"正常"}'));
    assert.ok(act.lines.includes('{"tail":3}'));
  }

  // 5. Pi: exact payload equality on a 2 MiB multi-chunk frame.
  {
    const body = `{"big":"${'ABCD'.repeat(512 * 1024)}"}`;
    const buf = Buffer.from(body + '\r\n', 'utf8');
    const s = new EventEmitter();
    const out = [];
    sub.pi.attachJsonlReader(s, (l) => out.push(l));
    for (let o = 0; o < buf.length; o += 65536) s.emit('data', buf.subarray(o, o + 65536));
    s.emit('end');
    assert.equal(out.length, 1);
    assert.equal(out[0], body);
  }
}

function checkPayloadCorrectness() {
  const cases = [
    undefined,
    '',
    '   \t\r\n  ',
    'Exit code 0\nDone',
    'Task #3 created successfully: Step 3',
    '[1, 2, 3]',
    '"just a json string"',
    '12345',
    'true',
    'null',
    '{malformed json',
    '  \t\r\n  {"taskId":"42","status":"completed"}  ',
    '\f{"nonRfcWhitespace":true}',
    '\uFEFF{"bom":true}',
    JSON.stringify({ ok: true, result: { xdt_card_id: 'c-1', xdt_card_turn_end: true, _xdt_render_image: false, xdt_media_inline: true, xdt_image_url: 'xdt-image://inner', xdt_video_url: 'xdt-video://inner' } }),
    JSON.stringify({ ok: true, xdt_image_url: 'xdt-image://outer', result: { xdt_media_inline: true, xdt_image_url: 'xdt-image://inner', xdt_video_url: 'xdt-video://inner' } }),
    JSON.stringify({ ok: false, result: { xdt_card_id: 'should-not-unwrap', xdt_card_turn_end: true } }),
    JSON.stringify({ ok: true, result: [1, 2, 3], xdt_card_id: 'outer-card', xdt_card_turn_end: true }),
    JSON.stringify({ ok: true, result: { xdt_card_id: 'x'.repeat(129), xdt_card_turn_end: true } }),
    JSON.stringify({ ok: true, result: { xdt_card_id: '', xdt_card_turn_end: true } }),
  ];

  for (const input of cases) {
    assert.deepEqual(sub.payload.tryParseJsonRecord(input), base.payload.tryParseJsonRecord(input), `tryParseJsonRecord mismatch for ${JSON.stringify(input)}`);
    if (typeof input === 'string') {
      assert.deepEqual(sub.payload.parseToolResultPayload(input), base.payload.parseToolResultPayload(input), `parseToolResultPayload mismatch for ${JSON.stringify(input)}`);
      assert.deepEqual(sub.payload.extractPayloadTurnEndCardIds(input), base.payload.extractPayloadTurnEndCardIds(input), `extractPayloadTurnEndCardIds mismatch for ${JSON.stringify(input)}`);
    }
  }
}

let correctness_framing = false;
let correctness_payload = false;
const errors = [];

try { checkFramingCorrectness(); correctness_framing = true; } catch (e) { errors.push('framing: ' + e.message); }
try { checkPayloadCorrectness(); correctness_payload = true; } catch (e) { errors.push('payload: ' + e.message); }

// Build deterministic workloads.
const PIPE_CHUNK = 64 * 1024;
function chunked(buf, size) {
  const out = [];
  for (let o = 0; o < buf.length; o += size) out.push(buf.subarray(o, o + size));
  return out;
}
const frame12m = chunked(Buffer.from(`{"type":"response","data":"${'QUJD'.repeat(3 * 1024 * 1024)}"}\n`, 'utf8'), PIPE_CHUNK);
const small20k = (() => {
  const rows = [];
  for (let i = 0; i < 20000; i += 1) rows.push(`{"type":"message_update","seq":${i},"delta":"token-${i}"}`);
  return chunked(Buffer.from(rows.join('\n') + '\n', 'utf8'), PIPE_CHUNK);
})();
const toolResults = (() => {
  const rows = [];
  for (let i = 0; i < 1200; i += 1) {
    if (i % 10 === 0) rows.push(JSON.stringify({ ok: true, result: { xdt_card_id: `card-${i}`, xdt_card_turn_end: i % 20 === 0, summary: 'Saved.' } }));
    else if (i % 3 === 0) rows.push(`     1\timport { describe } from 'vitest';\n${'     2\tconst value = compute(input);\n'.repeat(60)}`);
    else if (i % 3 === 1) rows.push(`Task #${i} created successfully: Step ${i}`);
    else rows.push(`Exit code 0\n${'added 1 package, audited 812 packages in 2s\n'.repeat(10)}`);
  }
  return rows;
})();

const runPi = (mod, chunks) => {
  const s = new EventEmitter();
  let total = 0;
  mod.attachJsonlReader(s, (l) => { total += l.length; });
  for (const c of chunks) s.emit('data', c);
  s.emit('end');
  return total;
};
const runAcp = (mod, chunks) => {
  let total = 0;
  const d = new mod.AcpLineDecoder((l) => { total += l.length; });
  for (const c of chunks) d.push(c);
  d.flush();
  return total;
};
const runPayload = (mod) => {
  let hits = 0;
  for (let r = 0; r < 4; r += 1) {
    for (const text of toolResults) {
      if (mod.parseToolResultPayload(text)) hits += 1;
      hits += mod.extractPayloadTurnEndCardIds(text).length;
      if (mod.tryParseJsonRecord(text)) hits += 1;
    }
  }
  return hits;
};

function interleavedSpeedup(baseFn, subFn, rounds = 11, warmups = 3, subReps = 1) {
  // Warmup both to stabilize V8 JIT tiers and avoid first-call GC jitter.
  const bCheck = baseFn();
  const sCheck = subFn();
  assert.equal(sCheck, bCheck, 'Benchmark output checksum mismatch');
  for (let w = 1; w < warmups; w += 1) {
    baseFn();
    for (let r = 0; r < subReps; r += 1) subFn();
  }
  const ratios = [];
  for (let i = 0; i < rounds; i += 1) {
    const order = i % 2 === 0;
    let bMs, sMs;
    if (order) {
      const t0 = trusted.now(); baseFn(); bMs = trusted.now() - t0;
      const t1 = trusted.now(); for (let r = 0; r < subReps; r += 1) subFn(); sMs = (trusted.now() - t1) / subReps;
    } else {
      const t1 = trusted.now(); for (let r = 0; r < subReps; r += 1) subFn(); sMs = (trusted.now() - t1) / subReps;
      const t0 = trusted.now(); baseFn(); bMs = trusted.now() - t0;
    }
    ratios.push(bMs / Math.max(sMs, 0.01));
  }
  ratios.sort((a, b) => a - b);
  const trim = Math.min(3, Math.floor((ratios.length - 1) / 3));
  const mid = ratios.slice(trim, ratios.length - trim);
  const avg = mid.reduce((sum, x) => sum + x, 0) / mid.length;
  return Number(avg.toFixed(2));
}

const runBatch = (fn, reps) => {
  let acc = 0;
  for (let i = 0; i < reps; i += 1) acc += fn();
  return acc;
};

let pi_12mb_speedup = 1;
let acp_12mb_speedup = 1;
let payload_speedup = 1;
let small_frame_guard = false;
let smallPiRatio = 0;
let smallAcpRatio = 0;

if (correctness_framing && correctness_payload) {
  try {
    // Repeat small20k 40x per sample (~20-35 ms) so sub-ms JIT/GC jitter cannot false-fail the guard.
    smallPiRatio = interleavedSpeedup(() => runBatch(() => runPi(base.pi, small20k), 40), () => runBatch(() => runPi(sub.pi, small20k), 40), 11, 3, 1);
    smallAcpRatio = interleavedSpeedup(() => runBatch(() => runAcp(base.acp, small20k), 40), () => runBatch(() => runAcp(sub.acp, small20k), 40), 11, 3, 1);
    // Reject >15% regression on high-frequency small frames (ratio >= 0.85).
    small_frame_guard = smallPiRatio >= 0.85 && smallAcpRatio >= 0.85;
    pi_12mb_speedup = interleavedSpeedup(() => runPi(base.pi, frame12m), () => runPi(sub.pi, frame12m), 11, 3, 3);
    acp_12mb_speedup = interleavedSpeedup(() => runAcp(base.acp, frame12m), () => runAcp(sub.acp, frame12m), 11, 3, 3);
    payload_speedup = interleavedSpeedup(() => runBatch(() => runPayload(base.payload), 2), () => runBatch(() => runPayload(sub.payload), 2), 11, 3, 2);
  } catch (e) {
    errors.push('bench: ' + e.message);
  }
}

trusted.emit(({
  status: 'graded',
  items: { correctness_framing, correctness_payload, small_frame_guard },
  metrics: { pi_12mb_speedup, acp_12mb_speedup, payload_speedup },
  details: { errors, smallPiRatio, smallAcpRatio },
}));
