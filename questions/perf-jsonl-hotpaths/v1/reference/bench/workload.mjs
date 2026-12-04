import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';

import { AcpLineDecoder } from '../src/acp-line-decoder.mjs';
import { attachJsonlReader } from '../src/pi-jsonl-reader.mjs';
import {
  extractPayloadTurnEndCardIds,
  parseToolResultPayload,
  tryParseJsonRecord,
} from '../src/payload-parser.mjs';

const PIPE_CHUNK = 64 * 1024;
function chunked(payload, size) {
  const out = [];
  for (let offset = 0; offset < payload.length; offset += size) out.push(payload.subarray(offset, offset + size));
  return out;
}
function frame(chars) {
  return Buffer.from(`{"type":"response","data":"${'QUJD'.repeat(Math.ceil(chars / 4)).slice(0, chars)}"}\n`, 'utf8');
}
function toolResults(count) {
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    if (i % 10 === 0) rows.push(JSON.stringify({ ok: true, result: { xdt_card_id: `card-${i}`, xdt_card_turn_end: i % 20 === 0 } }));
    else if (i % 3 === 0) rows.push(`     1\timport { describe } from 'vitest';\n${'     2\tconst value = compute(input);\n'.repeat(60)}`);
    else if (i % 3 === 1) rows.push(`Task #${i} created successfully: Step ${i}`);
    else rows.push(`Exit code 0\n${'added 1 package, audited 812 packages in 2s\n'.repeat(10)}`);
  }
  return rows;
}

function measure(fn, runs = 3) {
  fn();
  const times = [];
  for (let i = 0; i < runs; i += 1) {
    const t0 = performance.now();
    fn();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)];
}

const chunks12m = chunked(frame(12 * 1024 * 1024), PIPE_CHUNK);
const payloads = toolResults(1200);

const piMs = measure(() => {
  const s = new EventEmitter();
  let total = 0;
  attachJsonlReader(s, (l) => { total += l.length; });
  for (const c of chunks12m) s.emit('data', c);
  s.emit('end');
  return total;
});

const acpMs = measure(() => {
  let total = 0;
  const d = new AcpLineDecoder((l) => { total += l.length; });
  for (const c of chunks12m) d.push(c);
  d.flush();
  return total;
});

const payloadMs = measure(() => {
  let hits = 0;
  for (let round = 0; round < 4; round += 1) {
    for (const text of payloads) {
      if (parseToolResultPayload(text)) hits += 1;
      hits += extractPayloadTurnEndCardIds(text).length;
      if (tryParseJsonRecord(text)) hits += 1;
    }
  }
  return hits;
});

console.log(JSON.stringify({ pi12MiB_ms: Number(piMs.toFixed(2)), acp12MiB_ms: Number(acpMs.toFixed(2)), payload_ms: Number(payloadMs.toFixed(2)) }, null, 2));
