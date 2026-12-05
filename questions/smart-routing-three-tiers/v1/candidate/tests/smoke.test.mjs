import test from 'node:test';
import assert from 'node:assert/strict';

import { pickModelGroupCandidate } from '../src/pick.mjs';
import { applyRouteWeightStep } from '../src/scheduler.mjs';
import { redactProviderCatalogForTunnel } from '../src/remote-catalog.mjs';

const NOW = Date.UTC(2026, 11, 3, 10, 0, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const week = (usedPercent, resetHours) => ({
  usedPercent,
  resetAtMs: NOW + resetHours * HOUR,
  windowMs: 7 * DAY,
});

const fact = (windows, extra = {}) => ({
  available: true,
  modelName: 'Model',
  sourceName: 'Source',
  windows,
  ...extra,
});

// True when any key or string value in `value` names `host`, either as the
// hostname of a parseable URL or as a bare host token such as "host:443".
const mentionsHost = (value, host) => {
  const strings = [];
  const walk = (v) => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        strings.push(k);
        walk(x);
      }
    }
  };
  walk(value);
  return strings.some((s) => {
    try {
      if (new URL(s).hostname === host) return true;
    } catch {}
    return (s.toLowerCase().match(/[a-z0-9-]+(?:\.[a-z0-9-]+)+/g) ?? []).some((t) => t === host);
  });
};

test('supports deterministic order, rotate, cheapest, and weighted strategies', () => {
  const candidates = [
    { agentKind: 'codex', providerId: 'a', model: 'm1', weight: 3 },
    { agentKind: 'codex', providerId: 'b', model: 'm1', weight: 1 },
  ];
  const facts = [fact(null, { price: 15 }), fact(null, { price: 5 })];

  const ordered = pickModelGroupCandidate({ id: 'r1', name: 'R1', strategy: 'order', candidates }, facts, { now: NOW });
  assert.equal(ordered.index, 0);

  const cheapest = pickModelGroupCandidate({ id: 'r2', name: 'R2', strategy: 'cheapest', candidates }, facts, { now: NOW });
  assert.equal(cheapest.index, 1);
  assert.equal(cheapest.trace[1].why, 'cheapest');

  let counters = new Map();
  const picks = [];
  for (let i = 0; i < 4; i += 1) {
    const res = pickModelGroupCandidate({ id: 'r3', name: 'R3', strategy: 'weighted', candidates }, facts, { now: NOW, weightCounters: counters });
    picks.push(res.index);
    counters = applyRouteWeightStep(counters, res.weightStep);
  }
  assert.deepEqual(picks, [0, 0, 1, 0]);
});

test('auto strategy sprints expiring surplus subscriptions and skips exhausted sources', () => {
  const route = {
    id: 'r-auto',
    name: 'Auto',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'codex', providerId: 'sub-a', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'sub-b', model: 'gpt-6' },
      { agentKind: 'codex', providerId: 'sub-c', model: 'gpt-6' },
    ],
  };
  const res = pickModelGroupCandidate(
    route,
    [
      fact([week(100, 12)]),
      fact([week(20, 6 * 24)]),
      fact([week(40, 18)]), // urgency = 60 / (18/168*100) = 5.6 >= 2.0
    ],
    { now: NOW },
  );
  assert.equal(res.index, 2);
  assert.equal(res.trace[0].state, 'skipped');
  assert.equal(res.trace[0].why, 'limited');
  assert.equal(res.trace[2].why, 'expiring');
});

test('redactProviderCatalogForTunnel strips upstream URLs while preserving display wireProtocol', () => {
  const redacted = redactProviderCatalogForTunnel({
    providers: [
      {
        id: 'kimi',
        name: 'Kimi',
        connected: true,
        auth: { method: 'apiKey' },
        routing: {
          pi: { upstream: 'https://api.kimi.com/coding/v1', wireProtocol: 'openai-chat' },
        },
      },
    ],
  }, { sameAccountController: true });
  assert.equal(mentionsHost(redacted, 'api.kimi.com'), false);
  assert.deepEqual(redacted.providers[0].kimiCodingUsageAgents, ['pi']);
  assert.equal(redacted.providers[0].routing.pi.wireProtocol, 'openai-chat');
});
