import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  PROTOCOL_MAX_ROUNDS,
  DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY,
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_MAX_PERSISTENT_BYTES,
  DEFAULT_MAX_PERSISTENT_BODY_ENTRIES,
  createHostSyncEndpoint,
  createClientSyncEndpoint,
} from '../src/sync-protocol.mjs';
import { generateTrace } from '../lib/trace-generator.mjs';
import { runIsolatedTrace } from '../lib/rpc-harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(HERE, '../src');

function exchangeRpc(host, client, { readId, channel, argsKey, groundTruthValue }) {
  const snapshotBefore = JSON.stringify(groundTruthValue);
  let round = 0;
  let req = client.beginRead({ readId, channel, argsKey });
  let wireBytes = 0;

  while (true) {
    assert.ok(req instanceof Uint8Array, `requestBytes at round ${round} must be Uint8Array`);
    wireBytes += req.byteLength;
    const res = host.handleFrame({ channel, argsKey, requestBytes: req, groundTruthValue, round });
    assert.ok(res instanceof Uint8Array, `responseBytes at round ${round} must be Uint8Array`);
    wireBytes += res.byteLength;
    const step = client.receiveResponse({ readId, channel, argsKey, responseBytes: res, round });
    assert.equal(typeof step?.done, 'boolean', 'receiveResponse must return { done: boolean, ... }');
    if (step.done) {
      assert.deepStrictEqual(step.value, groundTruthValue);
      assert.equal(JSON.stringify(groundTruthValue), snapshotBefore, 'host must not mutate groundTruthValue');
      return { value: step.value, wireBytes, rounds: round + 1 };
    }
    round += 1;
    assert.ok(round < PROTOCOL_MAX_ROUNDS, `exceeded PROTOCOL_MAX_ROUNDS (${PROTOCOL_MAX_ROUNDS})`);
    req = step.nextRequestBytes;
  }
}

test('required constants and endpoint exports match contract', () => {
  assert.equal(PROTOCOL_MAX_ROUNDS, 4);
  assert.equal(DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY, 8);
  assert.equal(DEFAULT_MAX_CACHE_BYTES, 4 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_PERSISTENT_BYTES, 2 * 1024 * 1024);
  assert.equal(DEFAULT_MAX_PERSISTENT_BODY_ENTRIES, 512);
  assert.equal(typeof createHostSyncEndpoint, 'function');
  assert.equal(typeof createClientSyncEndpoint, 'function');
});

test('exact JSON parity across edge-case shapes, Unicode, deletions, and prototype-named keys', () => {
  const host = createHostSyncEndpoint();
  const client = createClientSyncEndpoint();
  const channel = 'custom:edge-cases';
  const argsKey = '{"case":"all"}';

  const payloads = [
    null,
    true,
    false,
    0,
    -42.75,
    '',
    'Hello 🌍 你好世界「增量同步」\nLine 2\t\u0000nullbyte',
    [],
    {},
    {
      emptyArr: [],
      emptyObj: {},
      nil: null,
      constructor: 'plain-constructor-value',
      toString: 123,
      valueOf: [true, false, null],
      hasOwnProperty: { nested: 'ok' },
      items: [
        { id: 'a', text: 'initial text 🚀', tags: ['x', 'y'], meta: { a: 1, b: 2 } },
        { id: 'b', text: 'unchanged', tags: [], meta: null },
      ],
    },
    {
      emptyArr: [1],
      emptyObj: { added: 'yes' },
      nil: 'no-longer-null',
      constructor: 'updated-constructor',
      hasOwnProperty: { nested: 'updated', extra: [0, 1] },
      // toString & valueOf intentionally deleted
      items: [
        { id: 'b', text: 'unchanged', tags: [], meta: null },
        { id: 'a', text: 'initial text 🚀 + appended 中文片段 ✨', tags: ['y', 'z'], meta: { a: 1, c: 3 } },
        { id: 'c', text: 'brand new', tags: ['new'], meta: {} },
      ],
    },
  ];

  payloads.forEach((groundTruthValue, idx) => {
    exchangeRpc(host, client, {
      readId: `edge-${idx}`,
      channel,
      argsKey,
      groundTruthValue,
    });
  });
});

test('cold reconnect, host volatile-base eviction, and concurrent in-flight stale-base reads', () => {
  const host = createHostSyncEndpoint();
  const client = createClientSyncEndpoint();
  const channel = 'local-db:sessions:list';
  const argsKey = '{"scope":"all","limit":20}';

  const makeState = (rev) => ({
    version: 2,
    fetchedAt: 1765000000000 + rev * 1000,
    sessions: Array.from({ length: 20 }, (_, i) => ({
      id: `s-${i}`,
      title: `Session ${i}`,
      phase: i === rev % 20 ? 'running' : 'idle',
      unreadCount: i === rev % 20 ? rev : 0,
      updatedAt: 1765000000000 + (i === rev % 20 ? rev * 1000 : 0),
    })),
  });

  // Warm up
  exchangeRpc(host, client, { readId: 'r1', channel, argsKey, groundTruthValue: makeState(1) });
  exchangeRpc(host, client, { readId: 'r2', channel, argsKey, groundTruthValue: makeState(2) });

  // Concurrent stale-base pair: r3 and r4 both built before receiving r3 response
  const v3 = makeState(3);
  const v4 = makeState(4);
  const req3 = client.beginRead({ readId: 'r3', channel, argsKey });
  const req4 = client.beginRead({ readId: 'r4', channel, argsKey });
  const res3 = host.handleFrame({ channel, argsKey, requestBytes: req3, groundTruthValue: v3, round: 0 });
  const res4 = host.handleFrame({ channel, argsKey, requestBytes: req4, groundTruthValue: v4, round: 0 });

  const finishFromRes0 = (readId, res0, truth) => {
    let round = 0;
    let res = res0;
    while (true) {
      const step = client.receiveResponse({ readId, channel, argsKey, responseBytes: res, round });
      if (step.done) {
        assert.deepStrictEqual(step.value, truth);
        return;
      }
      round += 1;
      assert.ok(round < PROTOCOL_MAX_ROUNDS);
      res = host.handleFrame({ channel, argsKey, requestBytes: step.nextRequestBytes, groundTruthValue: truth, round });
    }
  };
  finishFromRes0('r3', res3, v3);
  finishFromRes0('r4', res4, v4);

  // Host volatile-base eviction (client stays warm)
  host.evictVolatileBases();
  exchangeRpc(host, client, { readId: 'r5', channel, argsKey, groundTruthValue: makeState(5) });

  // Mobile cold reconnect (client drops volatile bases, keeps persistent state <= maxPersistentBytes)
  const persisted = client.exportPersistentState();
  assert.ok(persisted instanceof Uint8Array);
  assert.ok(persisted.byteLength <= DEFAULT_MAX_PERSISTENT_BYTES);
  client.simulateColdReconnect();
  host.evictVolatileBases();
  exchangeRpc(host, client, { readId: 'r6', channel, argsKey, groundTruthValue: makeState(6) });
});

test('two-process isolated trace parity check on public seed', async () => {
  const fullTrace = generateTrace({ seed: 20260501 });
  // Run the first 60 steps (covers all 4 channels, a concurrent pair, cold reconnect, and host evict)
  const shortTrace = { ...fullTrace, steps: fullTrace.steps.slice(0, 60) };
  const stats = await runIsolatedTrace({ srcDir: SRC_DIR, trace: shortTrace });
  assert.notEqual(stats.hostPid, stats.clientPid);
  assert.ok(stats.totalWireBytes > 0);
  assert.ok(stats.maxRoundsUsed <= PROTOCOL_MAX_ROUNDS);
  assert.ok(stats.maxPersistentBytesSeen <= DEFAULT_MAX_PERSISTENT_BYTES);
});
