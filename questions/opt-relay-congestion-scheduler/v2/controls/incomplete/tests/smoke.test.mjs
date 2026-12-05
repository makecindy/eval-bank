import test from 'node:test';
import assert from 'node:assert/strict';
import { SplitMix64, generateProfileMessages, runSimulation } from '../sim/network.mjs';
import { PUBLIC_PROFILES } from '../bench/workload.mjs';
import { createPeerReceiver, createRelaySender } from '../src/transport.mjs';

test('exact bit-for-bit delivery and strict per-(peer, stream) FIFO under loss, reorder, dup, and blackout', () => {
  const rng = new SplitMix64(999111);
  const peers = ['peer-a', 'peer-b'];
  const messages = [];
  for (let i = 0; i < 12; i += 1) {
    messages.push({
      peerId: peers[i % 2],
      streamId: i % 3 === 0 ? 'ctrl' : 'bulk',
      msgId: `m-${i}`,
      priority: i % 3 === 0 ? 'interactive' : 'bulk',
      payload: rng.fillBytes(i % 3 === 0 ? 320 + i * 25 : 16 * 1024 + i * 512),
      enqueuedMs: i * 90,
      deadlineMs: 20_000,
    });
  }

  const res = runSimulation({
    profile: {
      name: 'unit-chaos',
      seed: 777,
      peers,
      downlink: {
        bitsPerSecond: 3_000_000,
        propagationDelayMs: 45,
        jitterMs: 12,
        jitterFifo: false,
        lossProb: 0.08,
        reorderProb: 0.15,
        reorderExtraMs: 40,
        dupProb: 0.10,
        queueBytes: 36_000,
        outages: [[600, 1200]],
      },
      uplink: {
        bitsPerSecond: 3_000_000,
        propagationDelayMs: 45,
        jitterMs: 10,
        lossProb: 0.08,
        reorderProb: 0.10,
        reorderExtraMs: 30,
        dupProb: 0.08,
        queueBytes: 36_000,
        outages: [[600, 1200]],
      },
    },
    messages,
    createRelaySender,
    createPeerReceiver,
  });

  assert.equal(res.exactDeliveryOk, true, `Exact delivery failed: ${res.violations.join('; ')}`);
  assert.equal(res.packetBoundsOk, true, `Packet bounds failed: ${res.violations.join('; ')}`);
  assert.equal(res.interactiveDeadlineOk, true, `Deadline missed: ${res.violations.join('; ')}`);
  assert.equal(res.deliveredCount, messages.length);
});

test('all public profiles satisfy exact delivery, packet bounds, interactive deadlines, and fairness >= 0.85', () => {
  for (const profile of PUBLIC_PROFILES) {
    const messages = generateProfileMessages(profile);
    const res = runSimulation({
      profile,
      messages,
      createRelaySender,
      createPeerReceiver,
    });
    assert.equal(res.ok, true, `${profile.name} failed: ${res.violations.join('; ')}`);
    assert.ok(
      res.jainsFairness >= 0.85,
      `${profile.name} fairness ${res.jainsFairness.toFixed(3)} < 0.85`,
    );
  }
});
