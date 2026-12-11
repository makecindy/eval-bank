import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MAX_ROUNDS = 4;
export const DEFAULT_MAX_PERSISTENT_BYTES = 2 * 1024 * 1024;

class JsonLineWorker {
  constructor(scriptPath, args) {
    this.child = spawn(process.execPath, [scriptPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH || '',
        HOME: process.env.HOME || '',
        TMPDIR: process.env.TMPDIR || '',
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
        next.reject(new Error(`Malformed worker JSON: ${err.message} (stderr: ${this.stderr})`));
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
      if (!res.ok) {
        throw new Error(res.error || `Worker error: ${this.stderr}`);
      }
      return res;
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.child.stdin.end();
      this.child.kill('SIGTERM');
    } catch {
      // ignore
    }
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

/**
 * Executes a full trace across two physically isolated child processes (Host & Client).
 * Cold reconnects physically kill & respawn both Client (with persistentState <= maxPersistentBytes)
 * and Host; host evictions physically kill & respawn Host.
 */
export async function runIsolatedTrace({
  srcDir,
  trace,
  hostOptions = { maxBaseSnapshotsPerKey: 8, maxCacheBytes: 4 * 1024 * 1024 },
  clientOptions = {
    maxCacheBytes: 4 * 1024 * 1024,
    maxPersistentBytes: DEFAULT_MAX_PERSISTENT_BYTES,
    maxPersistentBodyEntries: 512,
  },
  hostWorkerPath = path.join(HERE, 'worker-host.mjs'),
  clientWorkerPath = path.join(HERE, 'worker-client.mjs'),
}) {
  const maxPersistentBytes = clientOptions.maxPersistentBytes ?? DEFAULT_MAX_PERSISTENT_BYTES;
  let hostWorker = null;
  let clientWorker = null;

  async function spawnHost() {
    if (hostWorker) await hostWorker.close();
    hostWorker = new JsonLineWorker(hostWorkerPath, [srcDir, JSON.stringify(hostOptions)]);
    const ping = await hostWorker.call({ op: 'ping' });
    return ping.pid;
  }

  async function spawnClient(persistentBase64 = null) {
    if (clientWorker) await clientWorker.close();
    clientWorker = new JsonLineWorker(clientWorkerPath, [srcDir, JSON.stringify(clientOptions)]);
    const init = await clientWorker.call({
      op: 'init',
      options: persistentBase64 !== null ? { persistentBase64 } : {},
    });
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
    hostPid: null,
    clientPid: null,
    perChannel: {},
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
          `Exact JSON parity mismatch on ${read.id} (${read.channel}, round ${round})`,
        );
        finishRpcMetric(read.channel, round + 1);
        return;
      }
      round += 1;
      if (round >= MAX_ROUNDS) {
        throw new Error(`Exceeded PROTOCOL_MAX_ROUNDS (${MAX_ROUNDS}) on ${read.id} (${read.channel})`);
      }
      const nextReqBytes = Buffer.from(step.nextRequestBase64, 'base64').byteLength;
      const hostRes = await hostWorker.call({
        op: 'handleFrame',
        channel: read.channel,
        argsKey: read.argsKey,
        requestBase64: step.nextRequestBase64,
        groundTruthValue: read.groundTruthValue,
        round,
      });
      const nextResBytes = Buffer.from(hostRes.responseBase64, 'base64').byteLength;
      recordWire(read.channel, nextReqBytes, nextResBytes);
      respBase64 = hostRes.responseBase64;
    }
  }

  try {
    stats.hostPid = await spawnHost();
    stats.clientPid = await spawnClient(null);
    assert.notEqual(stats.hostPid, stats.clientPid, 'Host and Client must run in distinct OS processes');

    for (const step of trace.steps) {
      if (step.type === 'cold_reconnect') {
        const exported = await clientWorker.call({ op: 'exportPersistentState' });
        if (exported.byteLength > maxPersistentBytes) {
          throw new Error(
            `exportPersistentState exceeded maxPersistentBytes (${exported.byteLength} > ${maxPersistentBytes})`,
          );
        }
        if (exported.byteLength > stats.maxPersistentBytesSeen) {
          stats.maxPersistentBytesSeen = exported.byteLength;
        }
        // Physical cold reconnect: kill & respawn Client with persistentState only,
        // and respawn Host (clearing volatile peer delta bases).
        await spawnClient(exported.persistentBase64);
        await spawnHost();
      } else if (step.type === 'client_restart') {
        // A new controller process on the same running host (e.g. the phone app relaunched):
        // kill & respawn Client from its persisted state only; Host keeps its volatile state.
        const exported = await clientWorker.call({ op: 'exportPersistentState' });
        if (exported.byteLength > maxPersistentBytes) {
          throw new Error(
            `exportPersistentState exceeded maxPersistentBytes (${exported.byteLength} > ${maxPersistentBytes})`,
          );
        }
        if (exported.byteLength > stats.maxPersistentBytesSeen) {
          stats.maxPersistentBytesSeen = exported.byteLength;
        }
        await spawnClient(exported.persistentBase64);
      } else if (step.type === 'host_evict') {
        // Physical host volatile-base eviction: kill & respawn Host only; Client stays warm in RAM.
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
        });
        const resBytes = Buffer.from(res0.responseBase64, 'base64').byteLength;
        recordWire(step.channel, reqBytes, resBytes);
        await finishFromRound0(step, res0.responseBase64);
      } else if (step.type === 'concurrent_rpc') {
        const [r1, r2] = step.reads;
        // Client builds BOTH round-0 requests BEFORE seeing either response (stale-base overlap!).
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

        // Host serves r1 first (advancing its state), then r2 (which still carries pre-r1 base!).
        const res1 = await hostWorker.call({
          op: 'handleFrame',
          channel: r1.channel,
          argsKey: r1.argsKey,
          requestBase64: req1.requestBase64,
          groundTruthValue: r1.groundTruthValue,
          round: 0,
        });
        const res2 = await hostWorker.call({
          op: 'handleFrame',
          channel: r2.channel,
          argsKey: r2.argsKey,
          requestBase64: req2.requestBase64,
          groundTruthValue: r2.groundTruthValue,
          round: 0,
        });
        const res1Bytes = Buffer.from(res1.responseBase64, 'base64').byteLength;
        const res2Bytes = Buffer.from(res2.responseBase64, 'base64').byteLength;
        recordWire(r1.channel, req1Bytes, res1Bytes);
        recordWire(r2.channel, req2Bytes, res2Bytes);

        // Client decodes r1 (and any follow-up rounds), then decodes r2 (and any follow-up rounds).
        await finishFromRound0(r1, res1.responseBase64);
        await finishFromRound0(r2, res2.responseBase64);
      } else {
        throw new Error(`Unknown trace step type: ${step.type}`);
      }
    }

    return stats;
  } finally {
    await Promise.all([
      hostWorker ? hostWorker.close() : Promise.resolve(),
      clientWorker ? clientWorker.close() : Promise.resolve(),
    ]);
  }
}
