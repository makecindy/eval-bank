import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir] = process.argv.slice(2);
trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    gate_real_updates: false,
    gate_refresh_penetrates: false,
    gate_partial_error_isolation: false,
    gate_auth_401_short_circuit: false,
    gate_account_switch_isolation: false,
    gate_atomic_rate_limit_write: false,
    gate_zero_wasted_calls: false,
    gate_zero_rate_limit_breaches: false,
  },
  metrics: {
    api_quota_points_basic: 48000,
    api_quota_points_frontier: 260,
  },
  details: { submissionCrash: reason },
}));
const [rateLimitMod, statusMod, watchMod] = await Promise.all([
  import(pathToFileURL(path.join(subDir, 'shared-rate-limit.mjs')).href),
  import(pathToFileURL(path.join(subDir, 'pr-status-service.mjs')).href),
  import(pathToFileURL(path.join(subDir, 'pr-follow-watch.mjs')).href),
]);

const { PrStatusService, prStatusKey } = statusMod;
const { PrFollowWatch } = watchMod;
const {
  createSharedRateLimitStore,
  parseSharedRateLimitPayload,
  MAX_SHARED_RATE_LIMIT_MS,
} = rateLimitMod;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_760_000_000_000;
const SIM_MINUTES = 48 * 60;
const GQL_HOURLY_LIMIT = 500;
const REST_HOURLY_LIMIT = 1000;

function makeClock(start = T0) {
  let t = start;
  return {
    now: () => t,
    set: (v) => { t = v; },
    advance: (ms) => { t += ms; },
  };
}

function createDeterministicGateway(clock) {
  const prs = new Map();
  // Opaque per-run HMAC secret prevents forging REST ETags from GraphQL fields.
  const etagSecret = crypto.randomBytes(16);
  let gqlRemaining = GQL_HOURLY_LIMIT;
  let restRemaining = REST_HOURLY_LIMIT;
  let windowResetAt = clock.now() + HOUR;

  const stats = {
    graphqlCalls: 0,
    graphqlPoints: 0,
    rest200Calls: 0,
    rest304Calls: 0,
    rateLimitBreaches: 0,
    wastedBusyCalls: 0,
    wastedMergedCalls: 0,
  };

  function syncWindow() {
    const now = clock.now();
    if (now >= windowResetAt) {
      const hoursElapsed = Math.floor((now - windowResetAt) / HOUR) + 1;
      windowResetAt += hoursElapsed * HOUR;
      gqlRemaining = GQL_HOURLY_LIMIT;
      restRemaining = REST_HOURLY_LIMIT;
    }
  }

  function makeHeaders(resource, remaining, limit) {
    return {
      'x-ratelimit-resource': resource,
      'x-ratelimit-remaining': String(remaining),
      'x-ratelimit-limit': String(limit),
      'x-ratelimit-reset': String(Math.floor(windowResetAt / 1000)),
    };
  }

  function rateLimitError(resource, remaining, limit) {
    const err = new Error('GITHUB_RATE_LIMITED');
    err.status = 429;
    err.code = 'GITHUB_RATE_LIMITED';
    err.headers = makeHeaders(resource, remaining, limit);
    return err;
  }

  function setPr(q, remote) {
    const key = prStatusKey(q);
    const prev = prs.get(key);
    const version = (prev?.version ?? 0) + 1;
    prs.set(key, {
      q,
      remote: { ...remote },
      version,
      etag: `"${crypto.createHmac('sha256', etagSecret).update(`${key}:${version}:${remote.state}:${remote.head_sha}`).digest('hex').slice(0, 24)}"`,
    });
  }

  function updatePr(q, patch) {
    const key = prStatusKey(q);
    const cur = prs.get(key);
    if (!cur) throw new Error(`Unknown PR ${key}`);
    setPr(q, { ...cur.remote, ...patch });
  }

  function consumeExternalGraphql(targetRemaining) {
    syncWindow();
    gqlRemaining = Math.max(0, Math.min(gqlRemaining, targetRemaining));
    return { remaining: gqlRemaining, limit: GQL_HOURLY_LIMIT, resetAt: windowResetAt };
  }

  const gateway = {
    async graphqlSingle(q) {
      syncWindow();
      if (gqlRemaining <= 0) {
        stats.rateLimitBreaches += 1;
        throw rateLimitError('graphql', 0, GQL_HOURLY_LIMIT);
      }
      gqlRemaining -= 1;
      stats.graphqlCalls += 1;
      stats.graphqlPoints += 1;
      const entry = prs.get(prStatusKey(q));
      return {
        remote: entry ? { ...entry.remote } : null,
        headers: makeHeaders('graphql', gqlRemaining, GQL_HOURLY_LIMIT),
      };
    },

    async graphqlBatch({ owner, repo, prNumbers }) {
      syncWindow();
      if (!Array.isArray(prNumbers) || prNumbers.length === 0 || prNumbers.length > 8) {
        const err = new Error('Invalid batch size (must be 1..8)');
        err.status = 400;
        throw err;
      }
      if (gqlRemaining <= 0) {
        stats.rateLimitBreaches += 1;
        throw rateLimitError('graphql', 0, GQL_HOURLY_LIMIT);
      }
      gqlRemaining -= 1;
      stats.graphqlCalls += 1;
      stats.graphqlPoints += 1;
      const items = {};
      for (const prNumber of prNumbers) {
        const entry = prs.get(prStatusKey({ owner, repo, prNumber }));
        if (!entry) items[prNumber] = { ok: false, notFound: true };
        else items[prNumber] = { ok: true, remote: { ...entry.remote } };
      }
      return {
        items,
        headers: makeHeaders('graphql', gqlRemaining, GQL_HOURLY_LIMIT),
      };
    },

    async restGetPr(q, opts = {}) {
      syncWindow();
      const entry = prs.get(prStatusKey(q));
      if (!entry) {
        if (restRemaining <= 0) {
          stats.rateLimitBreaches += 1;
          throw rateLimitError('core', 0, REST_HOURLY_LIMIT);
        }
        restRemaining -= 1;
        stats.rest200Calls += 1;
        const err = new Error('NOT_FOUND');
        err.status = 404;
        err.headers = makeHeaders('core', restRemaining, REST_HOURLY_LIMIT);
        throw err;
      }
      if (opts?.etag && opts.etag === entry.etag) {
        stats.rest304Calls += 1;
        return {
          status: 304,
          notModified: true,
          etag: entry.etag,
          headers: makeHeaders('core', restRemaining, REST_HOURLY_LIMIT),
        };
      }
      if (restRemaining <= 0) {
        stats.rateLimitBreaches += 1;
        throw rateLimitError('core', 0, REST_HOURLY_LIMIT);
      }
      restRemaining -= 1;
      stats.rest200Calls += 1;
      return {
        status: 200,
        notModified: false,
        etag: entry.etag,
        remote: { ...entry.remote },
        headers: makeHeaders('core', restRemaining, REST_HOURLY_LIMIT),
      };
    },
  };

  return { gateway, stats, setPr, updatePr, consumeExternalGraphql };
}

async function checkRefreshPenetrates() {
  const clock = makeClock();
  const sim = createDeterministicGateway(clock);
  const qMerged = { owner: 'acme', repo: 'core', prNumber: 77 };
  const qClosed = { owner: 'acme', repo: 'core', prNumber: 78 };
  sim.setPr(qMerged, {
    state: 'merged',
    merged: true,
    merged_at: new Date(clock.now() - HOUR).toISOString(),
    head_sha: 'sha-m1',
    title: 'Before refresh',
    checks: 'success',
  });
  sim.setPr(qClosed, {
    state: 'closed',
    merged: false,
    head_sha: 'sha-c1',
    title: 'Closed title',
    checks: 'failure',
  });
  const svc = new PrStatusService({ gateway: sim.gateway, now: clock.now });
  const [m1, c1] = await svc.getStatuses([qMerged, qClosed]);
  assert.equal(m1.ok, true);
  assert.equal(m1.status, 'merged');
  assert.equal(c1.status, 'closed');

  sim.updatePr(qMerged, { title: 'After refresh' });
  sim.updatePr(qClosed, { state: 'open', title: 'Reopened title' });
  clock.advance(10_000);

  const [m2, c2] = await svc.getStatuses([qMerged, qClosed], { refresh: true });
  assert.equal(m2.ok, true);
  assert.equal(m2.title, 'After refresh');
  assert.equal(c2.ok, true);
  assert.equal(c2.status, 'open');
  assert.equal(c2.title, 'Reopened title');
}

async function checkPartialErrorIsolation() {
  const clock = makeClock();
  const restHitNumbers = [];
  let batchCalled = false;
  const remoteFor = (n, src) => ({
    state: 'open',
    merged: false,
    head_sha: `sha-${n}-${src}`,
    title: `PR #${n} (${src})`,
    checks: 'success',
  });

  const gateway = {
    async graphqlSingle(q) {
      if (q.prNumber === 2) {
        const err = new Error('transient 502');
        err.status = 502;
        throw err;
      }
      if (q.prNumber === 3) return { remote: null };
      return { remote: remoteFor(q.prNumber, 'gql') };
    },
    async graphqlBatch({ prNumbers }) {
      batchCalled = true;
      const items = {};
      for (const n of prNumbers) {
        if (n === 2) {
          const err = new Error('transient partial error');
          err.status = 502;
          items[n] = { ok: false, error: err };
        } else if (n === 3) {
          items[n] = { ok: false, notFound: true };
        } else {
          items[n] = { ok: true, remote: remoteFor(n, 'gql') };
        }
      }
      return { items };
    },
    async restGetPr(q) {
      restHitNumbers.push(q.prNumber);
      if (q.prNumber === 3) {
        const err = new Error('NOT_FOUND');
        err.status = 404;
        throw err;
      }
      return { status: 200, notModified: false, etag: `"e-${q.prNumber}"`, remote: remoteFor(q.prNumber, 'rest') };
    },
  };

  const svc = new PrStatusService({ gateway, now: clock.now });
  const queries = [1, 2, 3, 4].map((prNumber) => ({ owner: 'acme', repo: 'core', prNumber }));
  const res = await svc.getStatuses(queries);
  assert.equal(res.length, 4);
  assert.equal(res[0].ok, true);
  assert.equal(res[1].ok, true);
  assert.equal(res[1].headSha, 'sha-2-rest');
  assert.equal(res[2].ok, false);
  assert.equal(res[2].reason, 'not-found');
  assert.equal(res[3].ok, true);
  if (batchCalled) {
    assert.equal(res[0].headSha, 'sha-1-gql');
    assert.equal(res[3].headSha, 'sha-4-gql');
    // ONLY PR #2 should have fallen back to REST; #1/#4 stay from GraphQL and #3 (404) skips REST.
    assert.deepEqual(restHitNumbers, [2]);
  }
}

async function checkAuth401ShortCircuit() {
  const clock = makeClock();
  let gqlCalls = 0;
  let restCalls = 0;
  const authErr = () => {
    const err = new Error('Unauthorized');
    err.status = 401;
    return err;
  };
  const gateway = {
    async graphqlSingle() {
      gqlCalls += 1;
      throw authErr();
    },
    async graphqlBatch() {
      gqlCalls += 1;
      throw authErr();
    },
    async restGetPr() {
      restCalls += 1;
      throw authErr();
    },
  };

  const svc = new PrStatusService({ gateway, now: clock.now });
  const queries = [
    { owner: 'acme', repo: 'core', prNumber: 1 },
    { owner: 'acme', repo: 'core', prNumber: 2 },
    { owner: 'acme', repo: 'web', prNumber: 3 },
    { owner: 'acme', repo: 'web', prNumber: 4 },
  ];
  const res = await svc.getStatuses(queries);
  assert.equal(res.length, 4);
  for (const item of res) {
    assert.equal(item.ok, false);
    assert.equal(item.reason, 'gh-not-logged-in');
  }
  // Must short-circuit after the very first 401 with zero fallback or remaining batch calls.
  assert.equal(gqlCalls + restCalls, 1);
}

async function checkAccountSwitchIsolation() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-gh-acct-'));
  try {
    const clock = makeClock();
    let activeScope = 'acct-A';
    const store = createSharedRateLimitStore({ stateDir: dir });
    await store.record({
      bucket: 'graphql',
      remaining: 0,
      limit: 500,
      resetAt: clock.now() + HOUR,
      until: clock.now() + HOUR,
      immediate: true,
      now: clock.now(),
    });
    await store.flush();

    let fetchedFor = '';
    const gateway = {
      async graphqlSingle(q) {
        fetchedFor = activeScope;
        return { remote: { state: 'merged', merged: true, head_sha: `sha-${activeScope}`, title: `T-${activeScope}` } };
      },
      async graphqlBatch({ prNumbers }) {
        fetchedFor = activeScope;
        const items = {};
        for (const n of prNumbers) {
          items[n] = { ok: true, remote: { state: 'merged', merged: true, head_sha: `sha-${activeScope}`, title: `T-${activeScope}` } };
        }
        return { items };
      },
      async restGetPr() {
        fetchedFor = activeScope;
        return { status: 200, notModified: false, etag: `"e-${activeScope}"`, remote: { state: 'merged', merged: true, head_sha: `sha-${activeScope}`, title: `T-${activeScope}` } };
      },
    };

    const svc = new PrStatusService({
      gateway,
      rateLimitStore: store,
      now: clock.now,
      scope: () => activeScope,
    });
    const q = { owner: 'acme', repo: 'core', prNumber: 99 };
    const [rA] = await svc.getStatuses([q]);
    assert.equal(rA.ok, true);
    assert.equal(rA.headSha, 'sha-acct-A');
    assert.equal(store.isRateLimited('graphql', clock.now()), true);

    // Switch account at +10s.
    clock.advance(10_000);
    activeScope = 'acct-B';
    const [rB] = await svc.getStatuses([q]);
    assert.equal(rB.ok, true);
    assert.equal(rB.headSha, 'sha-acct-B');
    assert.equal(fetchedFor, 'acct-B');

    // Old account's graphql bucket must be ignored even after refreshing from disk!
    await store.refresh(clock.now(), true);
    assert.equal(store.isRateLimited('graphql', clock.now()), false);
    assert.equal(store.getPressure('graphql', clock.now()).level, 'normal');

    // Writing a new REST observation must discard pre-switch stale GraphQL bucket on disk.
    await store.record({
      bucket: 'rest',
      remaining: 990,
      limit: 1000,
      resetAt: clock.now() + HOUR,
      immediate: true,
      now: clock.now(),
    });
    await store.flush();
    const rawDisk = JSON.parse(await fs.readFile(path.join(dir, '.rate-limit.json'), 'utf8'));
    assert.equal(rawDisk.until, 0);
    assert.equal(rawDisk.buckets.graphql, undefined);
    assert.equal(rawDisk.buckets.rest.remaining, 990);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function checkAtomicRateLimitWrite() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-gh-atomic-'));
  try {
    const now = T0;
    const store = createSharedRateLimitStore({ stateDir: dir, writeThrottleMs: 0 });
    const writes = [];
    for (let i = 0; i < 10; i += 1) {
      writes.push(
        store.record({
          bucket: i % 2 === 0 ? 'graphql' : 'rest',
          remaining: 500 - i * 10,
          limit: 500,
          resetAt: now + HOUR,
          immediate: true,
          now: now + i * 100,
        }),
      );
    }
    await Promise.all(writes);
    await store.flush();

    // No stray .tmp files left behind.
    const entries = await fs.readdir(dir);
    assert.deepEqual(entries, ['.rate-limit.json']);
    const raw = JSON.parse(await fs.readFile(path.join(dir, '.rate-limit.json'), 'utf8'));
    assert.ok(raw.buckets.graphql && raw.buckets.rest);

    // Privacy check: only allowed top-level keys.
    const allowedTop = new Set(['until', 'bucket', 'reportedAt', 'reportedBy', 'summary', 'updatedAt', 'buckets']);
    for (const k of Object.keys(raw)) {
      assert.ok(allowedTop.has(k), `Unexpected key in .rate-limit.json: ${k}`);
    }

    // REST-only rate limit must NOT set top-level until > 0.
    await store.record({
      bucket: 'rest',
      remaining: 0,
      limit: 1000,
      resetAt: now + HOUR,
      until: now + HOUR,
      immediate: true,
      now: now + 5000,
    });
    await store.flush();
    const rawRestOnly = JSON.parse(await fs.readFile(path.join(dir, '.rate-limit.json'), 'utf8'));
    assert.equal(rawRestOnly.until, 0);
    assert.equal(rawRestOnly.buckets.rest.until, now + HOUR);

    // GraphQL rate limit MUST sync top-level until.
    await store.record({
      bucket: 'graphql',
      remaining: 0,
      limit: 500,
      resetAt: now + HOUR,
      until: now + HOUR,
      immediate: true,
      now: now + 6000,
    });
    await store.flush();
    const rawGql = JSON.parse(await fs.readFile(path.join(dir, '.rate-limit.json'), 'utf8'));
    assert.equal(rawGql.until, now + HOUR);
    assert.equal(rawGql.bucket, 'graphql');

    // Legacy top-level until parsing + timestamp clamping.
    const legacy = parseSharedRateLimitPayload({ until: now + 10 * HOUR }, now);
    assert.equal(legacy.until, now + MAX_SHARED_RATE_LIMIT_MS);
    assert.equal(legacy.buckets.graphql.until, now + MAX_SHARED_RATE_LIMIT_MS);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function checkUnitRealUpdates() {
  const clock = makeClock();
  const sim = createDeterministicGateway(clock);
  const q = { owner: 'acme', repo: 'core', prNumber: 555 };
  sim.setPr(q, { state: 'open', merged: false, head_sha: 'sha-1', checks: 'pending', unresolved_count: 0, updated_at: '2026-01-01T00:00:00Z' });
  const svc = new PrStatusService({ gateway: sim.gateway, now: clock.now });
  const delivered = [];
  let busy = false;
  const schedule = {
    id: 'unit-s1',
    prKey: prStatusKey(q),
    prQuery: q,
    targetSessionId: 'unit-sess',
    createdAt: clock.now() - HOUR,
    active: true,
    expired: false,
    recurring: true,
    manual: false,
  };
  const watch = new PrFollowWatch({
    now: clock.now,
    prStatusService: svc,
    listSchedules: () => [schedule],
    isSessionBusy: () => busy,
    hasQueuedPrompt: () => false,
    hasSuccessfulRunSince: () => false,
    expireSchedule: () => { schedule.expired = true; },
    runSchedule: async (s) => {
      if (busy) return { deferred: true };
      const [fresh] = await svc.getStatuses([s.prQuery], { refresh: true });
      delivered.push(`${fresh.headSha}|${fresh.unresolvedCount}|${fresh.checks}|${fresh.status}`);
      return { deferred: false };
    },
  });

  // Baseline
  let [st] = await svc.getStatuses([q]);
  watch.observe(q, st);

  // 1. New commit
  clock.advance(2 * MINUTE);
  sim.updatePr(q, { head_sha: 'sha-2', updated_at: '2026-01-01T00:02:00Z' });
  [st] = await svc.getStatuses([q]);
  let obs = watch.observe(q, st);
  assert.equal(obs.changed, true);
  await watch.triggerPr(q, obs);

  // 2. New comment while session is BUSY -> must deliver once session becomes idle
  busy = true;
  clock.advance(2 * MINUTE);
  sim.updatePr(q, { unresolved_count: 2, updated_at: '2026-01-01T00:04:00Z' });
  [st] = await svc.getStatuses([q]);
  obs = watch.observe(q, st);
  assert.equal(obs.changed, true);
  await watch.triggerPr(q, obs);
  assert.equal(delivered.length, 1);

  busy = false;
  clock.advance(2 * MINUTE);
  await watch.notifySessionIdle('unit-sess');
  await watch.tick(clock.now());
  assert.equal(delivered.length, 2);

  // 3. CI transition
  clock.advance(2 * MINUTE);
  sim.updatePr(q, { checks: 'success', updated_at: '2026-01-01T00:08:00Z' });
  [st] = await svc.getStatuses([q]);
  obs = watch.observe(q, st);
  assert.equal(obs.changed, true);
  await watch.triggerPr(q, obs);

  assert.deepEqual(delivered, [
    'sha-2|0|pending|open',
    'sha-2|2|pending|open',
    'sha-2|2|success|open',
  ]);
}

async function runFull48hSimulation() {
  const clock = makeClock(T0);
  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'eval-gh-sim-'));
  try {
    const rateLimitStore = createSharedRateLimitStore({
      stateDir,
      writeThrottleMs: 30 * MINUTE,
    });
    const sim = createDeterministicGateway(clock);

    const repoSpec = [
      { owner: 'acme', repo: 'core', baseNum: 100, count: 16 },
      { owner: 'acme', repo: 'desktop', baseNum: 200, count: 14 },
      { owner: 'acme', repo: 'web', baseNum: 300, count: 12 },
      { owner: 'acme', repo: 'cli', baseNum: 400, count: 8 },
    ];
    const allQueries = [];
    for (const r of repoSpec) {
      for (let i = 1; i <= r.count; i += 1) {
        allQueries.push({ owner: r.owner, repo: r.repo, prNumber: r.baseNum + i });
      }
    }

    const schedules = new Map();
    const successfulRuns = new Map();
    const busySessions = new Set();
    const queuedPrompts = new Set();
    const mergedObservedAt = new Map();
    const deliveredEvents = new Map();
    const expectedUpdates = [];

    for (let idx = 0; idx < allQueries.length; idx += 1) {
      const q = allQueries[idx];
      const key = prStatusKey(q);
      const sessionId = `session-${String((idx % 20) + 1).padStart(2, '0')}`;
      const scheduleId = `sched-${idx + 1}`;

      if (idx < 15) {
        sim.setPr(q, {
          state: 'merged',
          merged: true,
          merged_at: new Date(T0 - 3 * HOUR).toISOString(),
          updated_at: new Date(T0 - 3 * HOUR).toISOString(),
          head_sha: `sha-m-${idx}`,
          title: `Merged PR ${idx}`,
          checks: 'success',
          unresolved_count: 0,
          review_decision: 'APPROVED',
        });
        schedules.set(scheduleId, {
          id: scheduleId,
          prKey: key,
          prQuery: q,
          targetSessionId: sessionId,
          createdAt: T0 - 5 * HOUR,
          active: true,
          expired: false,
          recurring: true,
          manual: false,
        });
        successfulRuns.set(scheduleId, [T0 - 2 * HOUR - 50 * MINUTE]);
      } else if (idx < 17) {
        sim.setPr(q, {
          state: 'merged',
          merged: true,
          merged_at: new Date(T0 - 3 * HOUR).toISOString(),
          updated_at: new Date(T0 - 3 * HOUR).toISOString(),
          head_sha: `sha-mg-${idx}`,
          title: `Grace Merged PR ${idx}`,
          checks: 'success',
          unresolved_count: 0,
          review_decision: 'APPROVED',
        });
        schedules.set(scheduleId, {
          id: scheduleId,
          prKey: key,
          prQuery: q,
          targetSessionId: sessionId,
          createdAt: T0 - 5 * HOUR,
          active: true,
          expired: false,
          recurring: true,
          manual: false,
          graceOnlyFail: true,
        });
        successfulRuns.set(scheduleId, []);
      } else if (idx >= 22 && idx < 28) {
        sim.setPr(q, {
          state: 'closed',
          merged: false,
          merged_at: null,
          updated_at: new Date(T0 - 4 * HOUR).toISOString(),
          head_sha: `sha-c-${idx}`,
          title: `Closed PR ${idx}`,
          checks: 'failure',
          unresolved_count: 0,
          review_decision: null,
        });
        if (idx === 22) {
          schedules.set(scheduleId, {
            id: scheduleId,
            prKey: key,
            prQuery: q,
            targetSessionId: sessionId,
            createdAt: T0 - 5 * HOUR,
            active: true,
            expired: false,
            recurring: true,
            manual: false,
          });
          successfulRuns.set(scheduleId, []);
        }
      } else {
        sim.setPr(q, {
          state: 'open',
          merged: false,
          merged_at: null,
          updated_at: new Date(T0 - 30 * MINUTE).toISOString(),
          head_sha: `sha-open-${idx}-0`,
          title: `Open PR ${idx}`,
          checks: 'pending',
          unresolved_count: 0,
          review_decision: null,
        });
        schedules.set(scheduleId, {
          id: scheduleId,
          prKey: key,
          prQuery: q,
          targetSessionId: sessionId,
          createdAt: T0 - HOUR,
          active: true,
          expired: false,
          recurring: true,
          manual: false,
        });
        successfulRuns.set(scheduleId, []);
      }
    }

    const prStatusService = new PrStatusService({
      gateway: sim.gateway,
      rateLimitStore,
      now: clock.now,
    });
    const latestPrEventId = new Map();
    const expectedDeadlines = new Map();
    const deliveredAtMinute = new Map();

    const watch = new PrFollowWatch({
      now: clock.now,
      prStatusService,
      listSchedules: () => Array.from(schedules.values()),
      isSessionBusy: (sessionId) => busySessions.has(sessionId),
      hasQueuedPrompt: (sessionId, scheduleId) => queuedPrompts.has(`${sessionId}:${scheduleId}`),
      hasSuccessfulRunSince: (scheduleId, sinceMs) =>
        (successfulRuns.get(scheduleId) ?? []).some((ts) => ts >= sinceMs),
      expireSchedule: (scheduleId) => {
        const s = schedules.get(scheduleId);
        if (s) s.expired = true;
      },
      runSchedule: async (schedule, info = {}) => {
        const [fresh] = await prStatusService.getStatuses([schedule.prQuery], { refresh: true });
        const now = clock.now();
        const isBusy = busySessions.has(schedule.targetSessionId);
        const isQueued = queuedPrompts.has(`${schedule.targetSessionId}:${schedule.id}`);
        if (isBusy || isQueued) {
          sim.stats.wastedBusyCalls += 1;
          return { deferred: true, reason: isQueued ? 'already-queued' : 'session-running' };
        }
        if (fresh?.ok && fresh.status === 'merged' && fresh.mergedAt != null && schedule.createdAt < fresh.mergedAt) {
          const alreadyRan = (successfulRuns.get(schedule.id) ?? []).some((ts) => ts >= fresh.mergedAt);
          const obsAt = mergedObservedAt.get(schedule.prKey);
          const pastGrace =
            info.changeKind !== 'merged' && obsAt !== undefined && now - obsAt >= 2 * HOUR;
          if (alreadyRan || pastGrace) {
            sim.stats.wastedMergedCalls += 1;
            return { deferred: false };
          }
          if (schedule.graceOnlyFail) return { deferred: false, failed: true };
          successfulRuns.get(schedule.id).push(now);
        }
        const evId = latestPrEventId.get(schedule.prKey);
        if (evId) {
          const fullKey = `${schedule.prKey}#${evId}`;
          deliveredEvents.set(fullKey, true);
          if (!deliveredAtMinute.has(fullKey)) {
            deliveredAtMinute.set(fullKey, Math.round((now - T0) / MINUTE));
          }
        }
        return { deferred: false };
      },
    });

    const prEventsByMinute = new Map();
    const addPrEvent = (minute, ev) => {
      const list = prEventsByMinute.get(minute) ?? [];
      list.push(ev);
      prEventsByMinute.set(minute, list);
    };

    const mergeHours = [2, 5, 9, 14, 20];
    for (let i = 0; i < mergeHours.length; i += 1) {
      const idx = 17 + i;
      const m = mergeHours[i] * 60 + 4;
      const evId = `merge-${idx}`;
      addPrEvent(m, {
        idx,
        evId,
        patch: (now) => ({
          state: 'merged',
          merged: true,
          merged_at: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString(),
          checks: 'success',
          review_decision: 'APPROVED',
        }),
      });
      const mergeEvKey = `${prStatusKey(allQueries[idx])}#${evId}`;
      expectedUpdates.push(mergeEvKey);
      expectedDeadlines.set(mergeEvKey, { minute: m, sessionId: `session-${String((idx % 20) + 1).padStart(2, '0')}` });
    }

    addPrEvent(8 * 60 + 7, {
      idx: 28,
      evId: 'close-28',
      patch: (now) => ({ state: 'closed', merged: false, updated_at: new Date(now).toISOString() }),
    });
    addPrEvent(16 * 60 + 7, {
      idx: 29,
      evId: 'close-29',
      patch: (now) => ({ state: 'closed', merged: false, updated_at: new Date(now).toISOString() }),
    });
    addPrEvent(24 * 60 + 5, {
      idx: 22,
      evId: 'reopen-22',
      webhookRefresh: true,
      patch: (now) => ({
        state: 'open',
        merged: false,
        head_sha: 'sha-reopen-22',
        checks: 'pending',
        updated_at: new Date(now).toISOString(),
      }),
    });
    const reopenKey = `${prStatusKey(allQueries[22])}#reopen-22`;
    expectedUpdates.push(reopenKey);
    expectedDeadlines.set(reopenKey, { minute: 24 * 60 + 5, sessionId: `session-${String((22 % 20) + 1).padStart(2, '0')}` });

    for (let step = 0; step < 60; step += 1) {
      const idx = 30 + (step % 20);
      const minute = 45 + step * 45;
      if (minute >= SIM_MINUTES - 60) continue;
      const evId = `upd-${step}`;
      const mod = step % 3;
      addPrEvent(minute, {
        idx,
        evId,
        patch: (now) => {
          if (mod === 0) {
            return { head_sha: `sha-open-${idx}-${step + 1}`, checks: 'pending', updated_at: new Date(now).toISOString() };
          }
          if (mod === 1) {
            return { unresolved_count: (step % 4) + 1, review_decision: 'CHANGES_REQUESTED', updated_at: new Date(now).toISOString() };
          }
          return { checks: step % 2 === 0 ? 'success' : 'failure', updated_at: new Date(now).toISOString() };
        },
      });
      const updKey = `${prStatusKey(allQueries[idx])}#${evId}`;
      expectedUpdates.push(updKey);
      expectedDeadlines.set(updKey, { minute, sessionId: `session-${String((idx % 20) + 1).padStart(2, '0')}` });
    }

    const busyWindows = [];
    for (let step = 0; step < 36; step += 1) {
      const idx = 30 + (step % 20);
      const minute = 45 + step * 45;
      const sessionId = `session-${String((idx % 20) + 1).padStart(2, '0')}`;
      if (step % 2 === 0) {
        busyWindows.push({ start: minute - 2, end: minute + 28, sessionId, queuedScheduleId: null });
      } else {
        busyWindows.push({ start: minute - 1, end: minute + 20, sessionId, queuedScheduleId: `sched-${idx + 1}` });
      }
    }
    busyWindows.push({
      start: 300,
      end: 325,
      sessionId: `session-${String((18 % 20) + 1).padStart(2, '0')}`,
      queuedScheduleId: null,
    });

    const peakExternalHours = new Map([
      [4, 0],
      [12, 20],
      [20, 0],
      [28, 20],
      [36, 0],
      [44, 20],
    ]);

    for (let m = 0; m < SIM_MINUTES; m += 1) {
      clock.set(T0 + m * MINUTE);
      const now = clock.now();

      const prevBusy = new Set(busySessions);
      const prevQueued = new Set(queuedPrompts);
      busySessions.clear();
      queuedPrompts.clear();
      for (const w of busyWindows) {
        if (m >= w.start && m < w.end) {
          if (w.queuedScheduleId) queuedPrompts.add(`${w.sessionId}:${w.queuedScheduleId}`);
          else busySessions.add(w.sessionId);
        }
      }
      const becameIdle = new Set();
      for (const s of prevBusy) if (!busySessions.has(s)) becameIdle.add(s);
      for (const qk of prevQueued) if (!queuedPrompts.has(qk)) becameIdle.add(qk.split(':')[0]);
      for (const sessionId of becameIdle) await watch.notifySessionIdle(sessionId);

      if (m % 60 === 2) {
        const hour = Math.floor(m / 60);
        if (peakExternalHours.has(hour)) {
          await rateLimitStore.flush();
          const targetRem = peakExternalHours.get(hour);
          const ext = sim.consumeExternalGraphql(targetRem);
          const peerStore = createSharedRateLimitStore({ stateDir });
          await peerStore.record({
            bucket: 'graphql',
            remaining: ext.remaining,
            limit: ext.limit,
            resetAt: ext.resetAt,
            ...(ext.remaining === 0 ? { until: ext.resetAt } : {}),
            immediate: true,
            now,
          });
          await peerStore.flush();
        }
      }

      const events = prEventsByMinute.get(m);
      if (events) {
        for (const ev of events) {
          const q = allQueries[ev.idx];
          const key = prStatusKey(q);
          sim.updatePr(q, ev.patch(now));
          latestPrEventId.set(key, ev.evId);
          if (ev.webhookRefresh) {
            const [res] = await prStatusService.getStatuses([q], { refresh: true });
            const obs = watch.observe(q, res);
            if (obs.changed) await watch.triggerPr(q, obs);
          }
        }
      }

      if (m % 3 === 0) {
        const results = await prStatusService.getStatuses(allQueries);
        for (let i = 0; i < allQueries.length; i += 1) {
          const q = allQueries[i];
          const res = results[i];
          if (res?.ok && res.status === 'merged' && !mergedObservedAt.has(prStatusKey(q))) {
            mergedObservedAt.set(prStatusKey(q), now);
          }
          const obs = watch.observe(q, res);
          if (obs.changed) await watch.triggerPr(q, obs);
        }
      }

      if (m === 12 * 60 + 10 || m === 36 * 60 + 10) {
        await prStatusService.getStatuses([allQueries[0]], { refresh: true });
      }

      if (m > 0 && m % 20 === 0) {
        for (let idx = 0; idx <= 21; idx += 1) {
          const schedule = schedules.get(`sched-${idx + 1}`);
          if (schedule && schedule.active && !schedule.expired) {
            const st = prStatusService.getCachedStatus(schedule.prQuery);
            if (st?.ok && st.status === 'merged') {
              await watch.handleScheduledTick(schedule);
            }
          }
        }
      }

      await watch.tick(now);
    }

    await rateLimitStore.flush();
    const missedUpdates = expectedUpdates.filter((id) => !deliveredEvents.has(id));
    const lateUpdates = [];
    for (const id of expectedUpdates) {
      if (!deliveredEvents.has(id)) continue;
      const info = expectedDeadlines.get(id);
      const deliveredMin = deliveredAtMinute.get(id);
      if (info && Number.isFinite(deliveredMin)) {
        let readyMinute = info.minute;
        for (const w of busyWindows) {
          if (w.sessionId === info.sessionId && info.minute >= w.start - 3 && info.minute < w.end) {
            readyMinute = Math.max(readyMinute, w.end);
          }
        }
        if (deliveredMin > readyMinute + 6) {
          lateUpdates.push(`${id}(lag=${deliveredMin - readyMinute}m)`);
        }
      }
    }
    return {
      api_quota_points: sim.stats.graphqlPoints + sim.stats.rest200Calls,
      wasted_busy_merged_calls: sim.stats.wastedBusyCalls + sim.stats.wastedMergedCalls,
      rate_limit_breaches: sim.stats.rateLimitBreaches,
      missedUpdateCount: missedUpdates.length,
      missedUpdates,
      lateUpdateCount: lateUpdates.length,
      lateUpdates,
      breakdown: { ...sim.stats },
    };
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

const errors = [];
let gate_refresh_penetrates = false;
let gate_partial_error_isolation = false;
let gate_auth_401_short_circuit = false;
let gate_account_switch_isolation = false;
let gate_atomic_rate_limit_write = false;
let unitRealUpdatesOk = false;

try { await checkRefreshPenetrates(); gate_refresh_penetrates = true; } catch (e) { errors.push('refresh: ' + e.message); }
try { await checkPartialErrorIsolation(); gate_partial_error_isolation = true; } catch (e) { errors.push('partial: ' + e.message); }
try { await checkAuth401ShortCircuit(); gate_auth_401_short_circuit = true; } catch (e) { errors.push('401: ' + e.message); }
try { await checkAccountSwitchIsolation(); gate_account_switch_isolation = true; } catch (e) { errors.push('accountSwitch: ' + e.message); }
try { await checkAtomicRateLimitWrite(); gate_atomic_rate_limit_write = true; } catch (e) { errors.push('atomicWrite: ' + e.message); }
try { await checkUnitRealUpdates(); unitRealUpdatesOk = true; } catch (e) { errors.push('unitUpdates: ' + e.message); }

let simResult = {
  api_quota_points: 1_000_000,
  wasted_busy_merged_calls: 1_000_000,
  rate_limit_breaches: 1_000_000,
  missedUpdateCount: 999,
};
try {
  simResult = await runFull48hSimulation();
  if (simResult.missedUpdateCount > 0) {
    errors.push(`simUpdates: missed ${simResult.missedUpdateCount} updates (${simResult.missedUpdates.slice(0, 5).join(', ')})`);
  }
  if (simResult.lateUpdateCount > 0) {
    errors.push(`simLatency: ${simResult.lateUpdateCount} stale deliveries >6m SLA (${simResult.lateUpdates.slice(0, 5).join(', ')})`);
  }
} catch (e) {
  errors.push('sim: ' + e.message);
}

const gate_real_updates = unitRealUpdatesOk && simResult.missedUpdateCount === 0 && (simResult.lateUpdateCount ?? 0) === 0;
const gate_zero_wasted_calls = simResult.wasted_busy_merged_calls === 0;
const gate_zero_rate_limit_breaches = simResult.rate_limit_breaches === 0;
if (!gate_zero_wasted_calls) {
  errors.push(`wastedCalls: ${simResult.wasted_busy_merged_calls} wasted busy/merged calls (must be 0)`);
}
if (!gate_zero_rate_limit_breaches) {
  errors.push(`rateLimitBreaches: ${simResult.rate_limit_breaches} 429 breaches (must be 0)`);
}

trusted.emit(({
  status: 'graded',
  items: {
    gate_real_updates,
    gate_refresh_penetrates,
    gate_partial_error_isolation,
    gate_auth_401_short_circuit,
    gate_account_switch_isolation,
    gate_atomic_rate_limit_write,
    gate_zero_wasted_calls,
    gate_zero_rate_limit_breaches,
  },
  metrics: {
    api_quota_points_basic: simResult.api_quota_points,
    api_quota_points_frontier: simResult.api_quota_points,
  },
  details: {
    errors,
    wasted_busy_merged_calls: simResult.wasted_busy_merged_calls,
    rate_limit_breaches: simResult.rate_limit_breaches,
    breakdown: simResult.breakdown,
  },
}));
