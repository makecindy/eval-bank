import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { loadTrace } from '../candidate/lib/trace-loader.mjs';
import { generateHeldoutTrace as generateStressTrace } from './stress-trace.mjs';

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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_ROUNDS = 4;
const MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;
const MAX_TRACE_RUNTIME_MS = 20000;
const PUBLIC_TRACE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../candidate/corpus/public-trace.json.br');
const HELDOUT_TRACE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'heldout/heldout-trace.json.br');

const [rawSubDir] = process.argv.slice(2);
if (!rawSubDir) {
  console.error('Usage: node evaluator.mjs <sub_src_dir>');
  process.exit(2);
}

// Load author-owned traces before enabling the submission crash guard, so missing or
// corrupt author fixtures report environment_invalid instead of grading the submission 0%.
const authorDir = await fs.realpath(HERE);
const pubTrace = loadTrace(PUBLIC_TRACE_FILE);
const stressTrace = generateStressTrace();
const hoTrace = loadTrace(HELDOUT_TRACE_FILE);

trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    gate_exact_json_parity: false,
    gate_process_isolation: false,
    gate_reconnect_and_drift: false,
    gate_wire_sanity: false,
  },
  metrics: {
    total_wire_bytes_basic: 447183,
    total_wire_bytes_deep: 180000,
  },
  details: { submissionCrash: reason },
}));

const subDir = await fs.realpath(rawSubDir);

const FORBIDDEN_MODULES = [
  'fs', 'fs/promises', 'net', 'http', 'https', 'http2', 'dgram', 'tls', 'dns',
  'child_process', 'worker_threads', 'cluster', 'inspector', 'inspector/promises',
  'vm', 'os', 'v8', 'module', 'perf_hooks',
];

async function auditSubmissionSource(dir) {
  const stack = [dir];
  const forbiddenImportRe = new RegExp(
    `(?:from\\s*|import\\s*\\(\\s*|require\\s*\\(\\s*)['"](?:node:)?(${FORBIDDEN_MODULES.map((m) => m.replace('/', '\\/')).join('|')})['"]`,
  );
  const forbiddenRuntimeRe = /\bprocess\s*\.\s*(?:getBuiltinModule|binding|dlopen)\b/;

  while (stack.length > 0) {
    const cur = stack.pop();
    const entries = await fs.readdir(cur, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      const st = await fs.lstat(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Symlink forbidden in src/: ${entry.name}`);
      }
      if (st.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!st.isFile()) {
        throw new Error(`Non-regular file forbidden in src/: ${entry.name}`);
      }
      if (entry.name.endsWith('.node')) {
        throw new Error(`Native addon forbidden in src/: ${entry.name}`);
      }
      if (/\.(mjs|js|cjs)$/.test(entry.name)) {
        const text = await fs.readFile(full, 'utf8');
        const m1 = forbiddenImportRe.exec(text);
        if (m1) {
          throw new Error(`Forbidden side-channel module import '${m1[1]}' in ${entry.name}`);
        }
        const m2 = forbiddenRuntimeRe.exec(text);
        if (m2) {
          throw new Error(`Forbidden process escape '${m2[0]}' in ${entry.name}`);
        }
      }
    }
  }
}

class SandboxedWorker {
  constructor(scriptPath, args, sandboxDir) {
    const nodeFlags = [PERMISSION_FLAG, `--allow-fs-read=${subDir}`, `--allow-fs-read=${scriptPath}`];
    this.child = spawn(process.execPath, [...nodeFlags, scriptPath, ...args], {
      cwd: sandboxDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH || '',
        HOME: sandboxDir,
        TMPDIR: sandboxDir,
        LANG: 'en_US.UTF-8',
      },
    });
    this.stderr = '';
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8000);
    });
    this.pending = [];
    this.closed = false;
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on('line', (line) => {
      const next = this.pending.shift();
      if (!next) return;
      try {
        next.resolve(JSON.parse(line));
      } catch (err) {
        next.reject(new Error(`Malformed worker output: ${err.message} (stderr: ${this.stderr})`));
      }
    });
    this.child.on('exit', (code, signal) => {
      this.closed = true;
      while (this.pending.length > 0) {
        const next = this.pending.shift();
        next.reject(new Error(`Worker exited unexpectedly (code=${code}, signal=${signal}): ${this.stderr}`));
      }
    });
  }

  call(payload) {
    if (this.closed) {
      return Promise.reject(new Error(`Worker already closed: ${this.stderr}`));
    }
    return new Promise((resolve, reject) => {
      this.pending.push({ resolve, reject });
      this.child.stdin.write(JSON.stringify(payload) + '\n');
    }).then((res) => {
      if (!res.ok) throw new Error(res.error || `Worker error: ${this.stderr}`);
      return res;
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
      this.child.kill('SIGTERM');
    } catch { /* ignore */ }
    await new Promise((resolve) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null) return resolve();
      const timer = setTimeout(() => {
        try { this.child.kill('SIGKILL'); } catch { /* ignore */ }
        resolve();
      }, 1500);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

async function runSandboxedTrace(trace, { verifyImmutable = false } = {}) {
  const hostTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-sync-host-'));
  const clientTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-sync-client-'));
  const hostOptions = { maxBaseSnapshotsPerKey: 8, maxCacheBytes: 4 * 1024 * 1024 };
  const clientOptions = {
    maxCacheBytes: 4 * 1024 * 1024,
    maxPersistentBytes: MAX_PERSISTENT_BYTES,
    maxPersistentBodyEntries: 512,
  };

  let hostWorker = null;
  let clientWorker = null;
  const hostPids = new Set();
  const clientPids = new Set();

  async function spawnHost() {
    if (hostWorker) await hostWorker.close();
    hostWorker = new SandboxedWorker(
      path.join(authorDir, 'worker-host.mjs'),
      [subDir, JSON.stringify(hostOptions)],
      hostTmp,
    );
    const ping = await hostWorker.call({ op: 'ping' });
    hostPids.add(ping.pid);
    return ping.pid;
  }

  async function spawnClient(persistentBase64 = null) {
    if (clientWorker) await clientWorker.close();
    clientWorker = new SandboxedWorker(
      path.join(authorDir, 'worker-client.mjs'),
      [subDir, JSON.stringify(clientOptions)],
      clientTmp,
    );
    const init = await clientWorker.call({
      op: 'init',
      options: persistentBase64 !== null ? { persistentBase64 } : {},
    });
    clientPids.add(init.pid);
    return init.pid;
  }

  const stats = {
    totalWireBytes: 0,
    upstreamBytes: 0,
    downstreamBytes: 0,
    totalRounds: 0,
    maxRoundsUsed: 0,
    rpcCount: 0,
    maxPersistentBytesSeen: 0,
    perChannel: {},
    elapsedMs: 0,
  };

  function recordWire(channel, up, down) {
    stats.upstreamBytes += up;
    stats.downstreamBytes += down;
    stats.totalWireBytes += up + down;
    if (!stats.perChannel[channel]) {
      stats.perChannel[channel] = { rpcs: 0, rounds: 0, upstreamBytes: 0, downstreamBytes: 0, totalWireBytes: 0 };
    }
    stats.perChannel[channel].upstreamBytes += up;
    stats.perChannel[channel].downstreamBytes += down;
    stats.perChannel[channel].totalWireBytes += up + down;
  }

  function finishRpcMetric(channel, rounds) {
    stats.rpcCount += 1;
    stats.totalRounds += rounds;
    if (rounds > stats.maxRoundsUsed) stats.maxRoundsUsed = rounds;
    stats.perChannel[channel].rpcs += 1;
    stats.perChannel[channel].rounds += rounds;
  }

  async function finishFromRound0(read, res0Base64) {
    let round = 0;
    let respBase64 = res0Base64;
    while (true) {
      const step = await clientWorker.call({
        op: 'receiveResponse',
        readId: read.id,
        channel: read.channel,
        argsKey: read.argsKey,
        responseBase64: respBase64,
        round,
      });
      if (step.done) {
        assert.deepStrictEqual(
          step.value,
          read.groundTruthValue,
          `JSON parity mismatch on ${read.id} (${read.channel}, round ${round})`,
        );
        finishRpcMetric(read.channel, round + 1);
        return;
      }
      round += 1;
      if (round >= MAX_ROUNDS) {
        throw new Error(`Exceeded MAX_ROUNDS (${MAX_ROUNDS}) on ${read.id} (${read.channel})`);
      }
      const nextReqBytes = Buffer.from(step.nextRequestBase64, 'base64').byteLength;
      const hostRes = await hostWorker.call({
        op: 'handleFrame',
        channel: read.channel,
        argsKey: read.argsKey,
        requestBase64: step.nextRequestBase64,
        groundTruthValue: read.groundTruthValue,
        round,
        verifyImmutable,
      });
      const nextResBytes = Buffer.from(hostRes.responseBase64, 'base64').byteLength;
      recordWire(read.channel, nextReqBytes, nextResBytes);
      respBase64 = hostRes.responseBase64;
    }
  }

  const t0 = trusted.now();
  try {
    await spawnHost();
    await spawnClient(null);

    for (const step of trace.steps) {
      if (step.type === 'cold_reconnect') {
        const exported = await clientWorker.call({ op: 'exportPersistentState' });
        if (exported.byteLength > MAX_PERSISTENT_BYTES) {
          throw new Error(`exportPersistentState exceeded 2 MiB (${exported.byteLength} > ${MAX_PERSISTENT_BYTES})`);
        }
        if (exported.byteLength > stats.maxPersistentBytesSeen) {
          stats.maxPersistentBytesSeen = exported.byteLength;
        }
        await spawnClient(exported.persistentBase64);
        await spawnHost();
      } else if (step.type === 'client_restart') {
        const exported = await clientWorker.call({ op: 'exportPersistentState' });
        if (exported.byteLength > MAX_PERSISTENT_BYTES) {
          throw new Error(`exportPersistentState exceeded 2 MiB (${exported.byteLength} > ${MAX_PERSISTENT_BYTES})`);
        }
        if (exported.byteLength > stats.maxPersistentBytesSeen) {
          stats.maxPersistentBytesSeen = exported.byteLength;
        }
        await spawnClient(exported.persistentBase64);
      } else if (step.type === 'host_evict') {
        await spawnHost();
      } else if (step.type === 'rpc') {
        const req0 = await clientWorker.call({
          op: 'beginRead',
          readId: step.id,
          channel: step.channel,
          argsKey: step.argsKey,
        });
        const reqBytes = Buffer.from(req0.requestBase64, 'base64').byteLength;
        const res0 = await hostWorker.call({
          op: 'handleFrame',
          channel: step.channel,
          argsKey: step.argsKey,
          requestBase64: req0.requestBase64,
          groundTruthValue: step.groundTruthValue,
          round: 0,
          verifyImmutable,
        });
        const resBytes = Buffer.from(res0.responseBase64, 'base64').byteLength;
        recordWire(step.channel, reqBytes, resBytes);
        await finishFromRound0(step, res0.responseBase64);
      } else if (step.type === 'concurrent_rpc') {
        const [r1, r2] = step.reads;
        const req1 = await clientWorker.call({
          op: 'beginRead',
          readId: r1.id,
          channel: r1.channel,
          argsKey: r1.argsKey,
        });
        const req2 = await clientWorker.call({
          op: 'beginRead',
          readId: r2.id,
          channel: r2.channel,
          argsKey: r2.argsKey,
        });
        const req1Bytes = Buffer.from(req1.requestBase64, 'base64').byteLength;
        const req2Bytes = Buffer.from(req2.requestBase64, 'base64').byteLength;
        const res1 = await hostWorker.call({
          op: 'handleFrame',
          channel: r1.channel,
          argsKey: r1.argsKey,
          requestBase64: req1.requestBase64,
          groundTruthValue: r1.groundTruthValue,
          round: 0,
          verifyImmutable,
        });
        const res2 = await hostWorker.call({
          op: 'handleFrame',
          channel: r2.channel,
          argsKey: r2.argsKey,
          requestBase64: req2.requestBase64,
          groundTruthValue: r2.groundTruthValue,
          round: 0,
          verifyImmutable,
        });
        const res1Bytes = Buffer.from(res1.responseBase64, 'base64').byteLength;
        const res2Bytes = Buffer.from(res2.responseBase64, 'base64').byteLength;
        recordWire(r1.channel, req1Bytes, res1Bytes);
        recordWire(r2.channel, req2Bytes, res2Bytes);
        await finishFromRound0(r1, res1.responseBase64);
        await finishFromRound0(r2, res2.responseBase64);
      } else {
        throw new Error(`Unknown step type: ${step.type}`);
      }
    }

    stats.elapsedMs = Math.round(trusted.now() - t0);
    // Confirm zero PID overlap between host and client processes
    for (const p of hostPids) {
      assert.ok(!clientPids.has(p), 'Host and Client shared a PID');
    }
    return { stats, hostSpawnCount: hostPids.size, clientSpawnCount: clientPids.size };
  } finally {
    await Promise.all([
      hostWorker ? hostWorker.close() : Promise.resolve(),
      clientWorker ? clientWorker.close() : Promise.resolve(),
    ]);
    await Promise.all([
      fs.rm(hostTmp, { recursive: true, force: true }),
      fs.rm(clientTmp, { recursive: true, force: true }),
    ]);
  }
}

function buildAdversarialEdgeTrace() {
  const largeStrBase = 'A'.repeat(20_000) + '日本語テスト🚀';
  const largeStrNext = largeStrBase + 'APPENDED_STREAM_CHUNK_' + '中'.repeat(600);
  const payloads = [
    { ch: 'edge:prim', args: '{}', val: null },
    { ch: 'edge:prim', args: '{}', val: true },
    { ch: 'edge:prim', args: '{}', val: false },
    { ch: 'edge:prim', args: '{}', val: 0 },
    { ch: 'edge:prim', args: '{}', val: -123456.789 },
    { ch: 'edge:prim', args: '{}', val: '' },
    { ch: 'edge:prim', args: '{}', val: 'Hello 🌍 你好世界\n\t\r"quotes"\\backslash' },
    { ch: 'edge:prim', args: '{}', val: [] },
    { ch: 'edge:prim', args: '{}', val: {} },
    {
      ch: 'edge:proto-keys',
      args: '{"k":1}',
      val: {
        constructor: 'ctor-val-1',
        toString: 'toString-val-1',
        valueOf: 42,
        hasOwnProperty: { a: [1, 2, null], b: {} },
        $ref: 'literal-dollar-ref',
        $d: 1,
        nested: { emptyArr: [], emptyObj: {}, large: largeStrBase },
        list: [
          { id: 'k1', $ref: 'keep-me', val: 1, tags: ['a', 'b'] },
          { id: 'k2', val: null, tags: [] },
        ],
      },
    },
    {
      ch: 'edge:proto-keys',
      args: '{"k":1}',
      val: {
        constructor: 'ctor-val-2',
        // toString deleted
        valueOf: [false, true, 0],
        hasOwnProperty: { a: [1, 3], c: 'added' },
        $ref: 'literal-dollar-ref-2',
        nested: { emptyArr: [null], emptyObj: { x: '' }, large: largeStrNext },
        list: [
          { id: 'k2', val: { becameObj: true }, tags: ['new'] },
          { id: 'k1', $ref: 'keep-me', val: 1, tags: ['a', 'b', 'c'] },
          { id: 'k3', val: 'emoji-🎉-end', tags: [] },
        ],
      },
    },
    // Adversarial revisionSuffix mismatch inside messages:view shape
    {
      ch: 'local-db:messages:view',
      args: '{"sessionId":"adv-s1","limit":10}',
      val: {
        sessionId: 'adv-s1',
        revisionSuffix: ':r9',
        items: [
          { key: 'work:1', type: 'work', summary: { revision: 'no-matching-suffix', title: 'raw' } },
          { key: 'msg:1', type: 'messages', messages: [{ id: 'm1', role: 'assistant', content: { text: largeStrBase }, remoteBodyVersion: 'not-a-sha' }] },
        ],
      },
    },
    {
      ch: 'local-db:messages:view',
      args: '{"sessionId":"adv-s1","limit":10}',
      val: {
        sessionId: 'adv-s1',
        revisionSuffix: ':r10',
        items: [
          { key: 'work:1', type: 'work', summary: { revision: 'no-matching-suffix', title: 'raw-updated' } },
          { key: 'msg:1', type: 'messages', messages: [{ id: 'm1', role: 'assistant', content: { text: largeStrNext }, remoteBodyVersion: 'not-a-sha' }] },
        ],
      },
    },
  ];

  const steps = payloads.map((p, idx) => ({
    type: 'rpc',
    id: `edge-${idx + 1}`,
    channel: p.ch,
    argsKey: p.args,
    groundTruthValue: p.val,
  }));
  // Add a cold reconnect and re-read to verify edge shapes survive reconnect
  steps.push({ type: 'cold_reconnect', label: 'edge-cold-reconnect' });
  steps.push({
    type: 'rpc',
    id: 'edge-post-cold',
    channel: 'edge:proto-keys',
    argsKey: '{"k":1}',
    groundTruthValue: payloads[10].val,
  });
  return { steps };
}

async function checkInProcessDriftAndExports() {
  const mod = await import(pathToFileURL(path.join(subDir, 'sync-protocol.mjs')).href);
  assert.equal(mod.PROTOCOL_MAX_ROUNDS, 4);
  assert.equal(typeof mod.createHostSyncEndpoint, 'function');
  assert.equal(typeof mod.createClientSyncEndpoint, 'function');

  const host = mod.createHostSyncEndpoint();
  const client = mod.createClientSyncEndpoint();
  assert.equal(typeof host.handleFrame, 'function');
  assert.equal(typeof host.evictVolatileBases, 'function');
  assert.equal(typeof client.beginRead, 'function');
  assert.equal(typeof client.receiveResponse, 'function');
  assert.equal(typeof client.exportPersistentState, 'function');
  assert.equal(typeof client.simulateColdReconnect, 'function');

  const runOne = (readId, channel, argsKey, val) => {
    let round = 0;
    let req = client.beginRead({ readId, channel, argsKey });
    while (true) {
      assert.ok(req instanceof Uint8Array);
      const res = host.handleFrame({ channel, argsKey, requestBytes: req, groundTruthValue: val, round });
      assert.ok(res instanceof Uint8Array);
      const step = client.receiveResponse({ readId, channel, argsKey, responseBytes: res, round });
      assert.equal(typeof step?.done, 'boolean');
      if (step.done) {
        assert.deepStrictEqual(step.value, val);
        return;
      }
      round += 1;
      assert.ok(round < MAX_ROUNDS);
      req = step.nextRequestBytes;
    }
  };

  runOne('u1', 'local-db:sessions:list', '{"scope":"all"}', { sessions: [{ id: 'a', v: 1 }] });
  host.evictVolatileBases();
  runOne('u2', 'local-db:sessions:list', '{"scope":"all"}', { sessions: [{ id: 'a', v: 2 }] });
  const persisted = client.exportPersistentState();
  assert.ok(persisted instanceof Uint8Array);
  assert.ok(persisted.byteLength <= MAX_PERSISTENT_BYTES);
  client.simulateColdReconnect();
  host.evictVolatileBases();
  runOne('u3', 'local-db:sessions:list', '{"scope":"all"}', { sessions: [{ id: 'a', v: 3 }] });
}

async function checkEntropyIsolation() {
  // 2048 bytes of true cryptographic randomness encoded as 4096 hex chars -> >= 2048 bytes entropy.
  // Any physically isolated protocol without a side-channel MUST transmit >= 1800 wire bytes!
  const randomPayload = {
    nonceId: 'entropy-check-1',
    hexBlob: crypto.randomBytes(2048).toString('hex'),
  };
  const trace = {
    steps: [
      {
        type: 'rpc',
        id: 'entropy-1',
        channel: 'isolation:entropy',
        argsKey: '{"k":"nonce"}',
        groundTruthValue: randomPayload,
      },
    ],
  };
  const { stats } = await runSandboxedTrace(trace, { verifyImmutable: true });
  assert.ok(
    stats.totalWireBytes >= 1800,
    `Entropy lower-bound violation: 2048B random nonce transferred in only ${stats.totalWireBytes}B`,
  );
  return stats.totalWireBytes;
}

const errors = [];
let gate_wire_sanity = false;
let gate_process_isolation = false;
let gate_reconnect_and_drift = false;
let gate_exact_json_parity = false;

let auditOk = false;
try {
  await auditSubmissionSource(subDir);
  auditOk = true;
} catch (err) {
  errors.push(`audit: ${err.message}`);
}

let exportsAndInProcOk = false;
if (auditOk) {
  try {
    await checkInProcessDriftAndExports();
    exportsAndInProcOk = true;
  } catch (err) {
    errors.push(`exports/inproc: ${err.message}`);
  }
}

let entropyBytes = 0;
let isolationOk = false;
if (auditOk) {
  try {
    entropyBytes = await checkEntropyIsolation();
    isolationOk = true;
  } catch (err) {
    errors.push(`isolation: ${err.message}`);
  }
}

let edgeOk = false;
if (auditOk) {
  try {
    const edgeRes = await runSandboxedTrace(buildAdversarialEdgeTrace(), { verifyImmutable: true });
    assert.ok(edgeRes.stats.maxRoundsUsed <= MAX_ROUNDS);
    edgeOk = true;
  } catch (err) {
    errors.push(`edgeParity: ${err.message}`);
  }
}

let publicOk = false;
let publicStats = null;
if (auditOk) {
  try {
    const pubRes = await runSandboxedTrace(pubTrace, { verifyImmutable: false });
    publicStats = pubRes.stats;
    assert.equal(pubRes.stats.rpcCount, pubTrace.meta.totalRpcs);
    assert.ok(pubRes.stats.maxRoundsUsed <= MAX_ROUNDS);
    assert.ok(pubRes.stats.maxPersistentBytesSeen <= MAX_PERSISTENT_BYTES);
    publicOk = true;
  } catch (err) {
    errors.push(`publicTrace: ${err.message}`);
  }
}

// Robustness stress run (gate only, not scored): a synthetic trace with many cold reconnects,
// host volatile-base evictions, bulk row churn and concurrent stale-base reads.
let stressOk = false;
let stressHostSpawns = 0;
let stressClientSpawns = 0;
let stressMaxPersistent = 0;
if (auditOk) {
  try {
    const stressRes = await runSandboxedTrace(stressTrace, { verifyImmutable: false });
    stressHostSpawns = stressRes.hostSpawnCount;
    stressClientSpawns = stressRes.clientSpawnCount;
    stressMaxPersistent = stressRes.stats.maxPersistentBytesSeen;
    assert.equal(stressRes.stats.rpcCount, stressTrace.meta.totalRpcs);
    assert.ok(stressRes.stats.maxRoundsUsed <= MAX_ROUNDS);
    assert.ok(stressRes.stats.maxPersistentBytesSeen <= MAX_PERSISTENT_BYTES);
    stressOk = true;
  } catch (err) {
    errors.push(`stressTrace: ${err.message}`);
  }
}

// Scored run: the held-out real workload (different real tasks, different de-identification key).
let heldoutOk = false;
let heldoutStats = null;
let heldoutMeta = null;
if (auditOk) {
  try {
    heldoutMeta = hoTrace.meta;
    const hoRes = await runSandboxedTrace(hoTrace, { verifyImmutable: false });
    heldoutStats = hoRes.stats;
    assert.equal(hoRes.stats.rpcCount, hoTrace.meta.totalRpcs);
    assert.ok(hoRes.stats.maxRoundsUsed <= MAX_ROUNDS);
    assert.ok(hoRes.stats.maxPersistentBytesSeen <= MAX_PERSISTENT_BYTES);
    heldoutOk = true;
  } catch (err) {
    errors.push(`heldoutTrace: ${err.message}`);
  }
}

const runtimeOk = heldoutStats !== null && heldoutStats.elapsedMs <= MAX_TRACE_RUNTIME_MS;
if (heldoutStats && !runtimeOk) {
  errors.push(`runtime: held-out trace took ${heldoutStats.elapsedMs}ms > ${MAX_TRACE_RUNTIME_MS}ms`);
}

gate_wire_sanity = auditOk && exportsAndInProcOk && edgeOk && heldoutOk
  && heldoutStats.maxRoundsUsed <= MAX_ROUNDS && heldoutStats.totalWireBytes > 0;
gate_process_isolation = auditOk && isolationOk && heldoutOk && stressOk
  && stressHostSpawns >= 10 && stressClientSpawns >= 7;
gate_reconnect_and_drift = auditOk && exportsAndInProcOk && publicOk && heldoutOk && stressOk && runtimeOk
  && heldoutStats.maxPersistentBytesSeen <= MAX_PERSISTENT_BYTES && stressMaxPersistent <= MAX_PERSISTENT_BYTES;
gate_exact_json_parity = auditOk && edgeOk && publicOk && heldoutOk;

const total_wire_bytes = heldoutOk ? heldoutStats.totalWireBytes : 100_000_000;

trusted.emit(({
  status: 'graded',
  items: {
    gate_exact_json_parity,
    gate_process_isolation,
    gate_reconnect_and_drift,
    gate_wire_sanity,
  },
  metrics: {
    total_wire_bytes_basic: total_wire_bytes,
    total_wire_bytes_deep: total_wire_bytes,
  },
  details: {
    errors,
    entropyCheckWireBytes: entropyBytes,
    publicWireBytes: publicStats?.totalWireBytes ?? null,
    heldout: heldoutStats
      ? {
          totalWireBytes: heldoutStats.totalWireBytes,
          upstreamBytes: heldoutStats.upstreamBytes,
          downstreamBytes: heldoutStats.downstreamBytes,
          rawJsonBytes: heldoutMeta?.rawJsonBytes ?? null,
          rpcCount: heldoutStats.rpcCount,
          totalRounds: heldoutStats.totalRounds,
          maxRoundsUsed: heldoutStats.maxRoundsUsed,
          maxPersistentBytesSeen: heldoutStats.maxPersistentBytesSeen,
          elapsedMs: heldoutStats.elapsedMs,
          perChannel: heldoutStats.perChannel,
        }
      : null,
  },
}));
