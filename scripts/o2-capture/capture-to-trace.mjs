#!/usr/bin/env node
/**
 * Convert a realCapture.bench.ts capture into an opt-device-link-delta-sync trace.
 *
 * Usage:
 *   node scripts/o2-capture/capture-to-trace.mjs <capture-dir> <trace-name> <out.json.br>
 *
 * Steps keep the host's arrival order: capture.jsonl is written as handlers return, so each
 * run's reads are put back in `seq` order (assigned when the request arrived). Product protocol
 * options are removed from the request arguments (`historyDelta`, `messageBodies`): they belong
 * to today's sync protocol, which is exactly what the question replaces. Lifecycle events follow
 * what happened in the capture:
 *  - each scenario run starts on a new host and a new controller → `cold_reconnect`
 *  - a new controller process on the same host (connect_cold / v3_connect / v4_connect)
 *    → `client_restart` (the client restarts from its persisted state; the host keeps running)
 *  - two reads in flight at once (second arrived before the first returned) → `concurrent_rpc`
 * Network drops and phone background/foreground keep both processes, so they add no event;
 * the reads they trigger are in the trace.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const [dir, name, out] = process.argv.slice(2);
if (!out) throw new Error('usage: capture-to-trace.mjs <capture-dir> <trace-name> <out.json.br>');

const lines = fs.readFileSync(path.join(dir, 'capture.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const wire = JSON.parse(fs.readFileSync(path.join(dir, 'product-wire.json'), 'utf8'));
const RESTART_STAGES = new Set(['connect_cold', 'v3_connect', 'v4_connect']);

function logicalArgs(channel, args) {
  if (channel !== 'local-db:messages:view' || !args[1] || typeof args[1] !== 'object') return args;
  const { historyDelta: _h, messageBodies: _m, ...rest } = args[1];
  return [args[0], rest, ...args.slice(2)];
}

// Group reads per run, remembering which stages ran (from the product wire rows) so a
// controller restart between two reads is visible even when the restart stage read nothing.
const runs = [];
let current = [];
for (const line of lines) {
  if (line.marker === 'run-end') { runs.push({ name: line.run, reads: current.sort((a, b) => a.seq - b.seq) }); current = []; continue; }
  current.push(line);
}
const stageOrder = wire.runs.map((run) => [...new Set(run.rows.map((row) => row.stage))]);

const steps = [];
const meta = { name, totalRpcs: 0, channelCounts: {}, rawJsonBytes: 0, coldReconnectCount: 0, clientRestartCount: 0, concurrentPairCount: 0 };
let id = 0;
const read = (rec) => {
  const groundTruthValue = rec.result;
  meta.totalRpcs += 1;
  meta.channelCounts[rec.channel] = (meta.channelCounts[rec.channel] ?? 0) + 1;
  meta.rawJsonBytes += Buffer.byteLength(JSON.stringify(groundTruthValue));
  return { id: `r${String(++id).padStart(4, '0')}`, channel: rec.channel, argsKey: JSON.stringify(logicalArgs(rec.channel, rec.args)), groundTruthValue };
};

runs.forEach((run, runIndex) => {
  if (runIndex > 0) { steps.push({ type: 'cold_reconnect', label: `new-host-and-controller-${run.name}` }); meta.coldReconnectCount += 1; }
  const order = stageOrder[runIndex] ?? [];
  let lastStage = null;
  for (let i = 0; i < run.reads.length; i++) {
    const rec = run.reads[i];
    if (lastStage !== null && rec.stage !== lastStage) {
      const between = order.slice(order.indexOf(lastStage) + 1, order.indexOf(rec.stage) + 1);
      const restart = between.find((stage) => RESTART_STAGES.has(stage));
      if (restart) { steps.push({ type: 'client_restart', label: restart }); meta.clientRestartCount += 1; }
    }
    lastStage = rec.stage;
    const next = run.reads[i + 1];
    if (next && next.stage === rec.stage && next.t0 < rec.t1) {
      steps.push({ type: 'concurrent_rpc', reads: [read(rec), read(next)] });
      meta.concurrentPairCount += 1;
      i += 1;
      lastStage = next.stage;
    } else steps.push({ type: 'rpc', ...read(rec) });
  }
});

// What today's Cindy sends for the same reads: invoke requests and their results on the
// controller socket (WebSocket frames, after the product's transfer codec and permessage-deflate).
let productRpcWireBytes = 0;
for (const run of wire.runs) for (const row of run.rows) if (row.kind === 'invoke' || row.kind === 'result') productRpcWireBytes += row.wireBytes;
meta.productRpcWireBytes = productRpcWireBytes;
meta.sourceCommit = wire.commit;

const json = Buffer.from(JSON.stringify({ name, meta, steps }), 'utf8');
const packed = zlib.brotliCompressSync(json, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 } });
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, packed);
console.log(JSON.stringify({ ...meta, steps: steps.length, fileBytes: packed.length, sha256: crypto.createHash('sha256').update(packed).digest('hex') }));
