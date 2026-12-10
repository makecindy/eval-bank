import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PrFollowWatch, computeDeferredBackoffMs } from '../src/pr-follow-watch.mjs';
import { PrStatusService, prStatusKey } from '../src/pr-status-service.mjs';
import { createSharedRateLimitStore, parseSharedRateLimitPayload } from '../src/shared-rate-limit.mjs';

function makeClock(start = 1_760_000_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

test('PrStatusService fetches statuses, penetrates cache on refresh:true, and short-circuits 401', async () => {
  const clock = makeClock();
  let calls = 0;
  let restCalls = 0;
  let title = 'Initial title';
  const gateway = {
    async graphqlSingle(q) {
      calls += 1;
      if (q.prNumber === 401) {
        const err = new Error('Unauthorized');
        err.status = 401;
        throw err;
      }
      return {
        remote: {
          state: 'merged',
          merged: true,
          merged_at: new Date(clock.now() - 10_000).toISOString(),
          head_sha: `sha-${calls}`,
          title,
          checks: 'success',
        },
      };
    },
    async restGetPr() {
      restCalls += 1;
      throw new Error('should not call REST on 401');
    },
  };

  const svc = new PrStatusService({ gateway, now: clock.now });
  const q = { owner: 'acme', repo: 'core', prNumber: 1 };
  const [first] = await svc.getStatuses([q]);
  assert.equal(first.ok, true);
  assert.equal(first.status, 'merged');

  title = 'Updated after refresh';
  const [refreshed] = await svc.getStatuses([q], { refresh: true });
  assert.equal(refreshed.ok, true);
  assert.equal(refreshed.title, 'Updated after refresh');

  const authResults = await svc.getStatuses([
    { owner: 'acme', repo: 'core', prNumber: 401 },
    { owner: 'acme', repo: 'core', prNumber: 2 },
  ]);
  assert.equal(authResults[0].ok, false);
  assert.equal(authResults[0].reason, 'gh-not-logged-in');
  assert.equal(authResults[1].ok, false);
  assert.equal(authResults[1].reason, 'gh-not-logged-in');
  assert.equal(restCalls, 0);
});

test('SharedRateLimitStore persists atomically, supports legacy until, and clears on account switch', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rl-smoke-'));
  try {
    const now = 1_760_000_000_000;
    const store = createSharedRateLimitStore({ stateDir: dir });
    await store.record({
      bucket: 'graphql',
      remaining: 0,
      limit: 5000,
      resetAt: now + 300_000,
      until: now + 300_000,
      immediate: true,
      now,
    });
    await store.flush();

    const files = await fs.readdir(dir);
    assert.deepEqual(files, ['.rate-limit.json']);
    const raw = JSON.parse(await fs.readFile(path.join(dir, '.rate-limit.json'), 'utf8'));
    assert.equal(raw.until, now + 300_000);
    assert.equal(raw.buckets.graphql.remaining, 0);

    const legacy = parseSharedRateLimitPayload({ until: now + 120_000 }, now);
    assert.equal(legacy.buckets.graphql.until, now + 120_000);

    store.clearOnAccountSwitch(now + 1000);
    assert.equal(store.isRateLimited('graphql', now + 1000), false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('PrFollowWatch observes changes and computes bounded exponential backoff', async () => {
  assert.equal(computeDeferredBackoffMs(1), 60_000);
  assert.equal(computeDeferredBackoffMs(2), 120_000);
  assert.equal(computeDeferredBackoffMs(5), 15 * 60_000);

  const clock = makeClock();
  const q = { owner: 'acme', repo: 'core', prNumber: 7 };
  const ran = [];
  const watch = new PrFollowWatch({
    now: clock.now,
    listSchedules: () => [
      { id: 's1', prKey: prStatusKey(q), prQuery: q, targetSessionId: 'sess-1', createdAt: clock.now() - 10_000, active: true, expired: false },
    ],
    runSchedule: async (s) => {
      ran.push(s.id);
      return { deferred: false };
    },
  });

  const o1 = watch.observe(q, { ok: true, status: 'open', headSha: 'a', checks: 'pending', unresolvedCount: 0, reviewDecision: null, updatedAt: '1' });
  assert.equal(o1.changed, false);
  const o2 = watch.observe(q, { ok: true, status: 'open', headSha: 'b', checks: 'pending', unresolvedCount: 0, reviewDecision: null, updatedAt: '2' });
  assert.equal(o2.changed, true);
  await watch.triggerPr(q, o2);
  assert.deepEqual(ran, ['s1']);
});
