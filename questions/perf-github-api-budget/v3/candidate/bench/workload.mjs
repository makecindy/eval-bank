import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { PrFollowWatch } from '../src/pr-follow-watch.mjs';
import { PrStatusService, prStatusKey } from '../src/pr-status-service.mjs';
import { createSharedRateLimitStore } from '../src/shared-rate-limit.mjs';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

function isMainModule() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const T0 = 1_760_000_000_000;
const SIM_MINUTES = 48 * 60; // 48 hours
const GQL_HOURLY_LIMIT = 500;
const REST_HOURLY_LIMIT = 1000;

export function createDeterministicGateway(clock) {
  const prs = new Map();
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
        if (!entry) {
          items[prNumber] = { ok: false, notFound: true };
        } else {
          items[prNumber] = { ok: true, remote: { ...entry.remote } };
        }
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
        // Conditional GET 304 Not Modified costs 0 billable REST quota points.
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

export async function runSimulation() {
  let currentTime = T0;
  const clock = {
    now: () => currentTime,
    set: (t) => {
      currentTime = t;
    },
  };

  const stateDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-gh-budget-bench-'));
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

    // Partition 50 PRs:
    //  0..14 (15): pre-merged with completed post-merge run
    // 15..16 (2):  pre-merged with no post-merge run (tests 2h grace-window convergence)
    // 17..21 (5):  open at T0, merge during hours 2..20
    // 22..27 (6):  pre-closed (unmerged); #22 reopens at hour 24 via refresh:true
    // 28..29 (2):  open at T0, close at hours 8 & 16
    // 30..49 (20): active open PRs throughout 48h
    const schedules = new Map();
    const successfulRuns = new Map(); // scheduleId -> number[]
    const busySessions = new Set();
    const queuedPrompts = new Set(); // `${sessionId}:${scheduleId}`
    const mergedObservedAt = new Map(); // key -> ms
    const deliveredEvents = new Map(); // `${key}#${eventId}` -> true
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
          createdAt: T0 - 1 * HOUR,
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

    // Latest expected event marker per PR so we verify real updates are delivered.
    const latestPrEventId = new Map();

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
        // Runner preRunHook fetches fresh PR status from GitHub before checking session/merged state.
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
          if (schedule.graceOnlyFail) {
            // Simulate a failed post-merge run so grace-window expiry is exercised.
            return { deferred: false, failed: true };
          }
          successfulRuns.get(schedule.id).push(now);
        }
        const evId = latestPrEventId.get(schedule.prKey);
        if (evId) deliveredEvents.set(`${schedule.prKey}#${evId}`, true);
        return { deferred: false };
      },
    });

    // Build deterministic event timeline across 48 hours.
    const prEventsByMinute = new Map();
    const addPrEvent = (minute, ev) => {
      const list = prEventsByMinute.get(minute) ?? [];
      list.push(ev);
      prEventsByMinute.set(minute, list);
    };

    // 5 open PRs (17..21) merge at hours 2, 5, 9, 14, 20.
    const mergeHours = [2, 5, 9, 14, 20];
    for (let i = 0; i < mergeHours.length; i += 1) {
      const idx = 17 + i;
      const m = mergeHours[i] * 60 + 4;
      const evId = `merge-${idx}`;
      addPrEvent(m, {
        idx,
        evId,
        kind: 'merge',
        patch: (now) => ({
          state: 'merged',
          merged: true,
          merged_at: new Date(now).toISOString(),
          updated_at: new Date(now).toISOString(),
          checks: 'success',
          review_decision: 'APPROVED',
        }),
      });
      expectedUpdates.push(`${prStatusKey(allQueries[idx])}#${evId}`);
    }

    // 2 open PRs (28, 29) close at hours 8 and 16.
    addPrEvent(8 * 60 + 7, {
      idx: 28,
      evId: 'close-28',
      kind: 'close',
      patch: (now) => ({ state: 'closed', merged: false, updated_at: new Date(now).toISOString() }),
    });
    addPrEvent(16 * 60 + 7, {
      idx: 29,
      evId: 'close-29',
      kind: 'close',
      patch: (now) => ({ state: 'closed', merged: false, updated_at: new Date(now).toISOString() }),
    });

    // Closed PR #22 reopens at hour 24 via explicit webhook refresh.
    addPrEvent(24 * 60 + 5, {
      idx: 22,
      evId: 'reopen-22',
      kind: 'reopen-webhook',
      webhookRefresh: true,
      patch: (now) => ({
        state: 'open',
        merged: false,
        head_sha: 'sha-reopen-22',
        checks: 'pending',
        updated_at: new Date(now).toISOString(),
      }),
    });
    expectedUpdates.push(`${prStatusKey(allQueries[22])}#reopen-22`);

    // 60 real updates (commits, comments/reviews, CI checks) on the 20 active open PRs (30..49).
    for (let step = 0; step < 60; step += 1) {
      const idx = 30 + (step % 20);
      const minute = 45 + step * 45; // spaced every 45 minutes across 48h
      if (minute >= SIM_MINUTES - 60) continue;
      const evId = `upd-${step}`;
      const mod = step % 3;
      addPrEvent(minute, {
        idx,
        evId,
        kind: mod === 0 ? 'commit' : mod === 1 ? 'comment' : 'ci',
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
      expectedUpdates.push(`${prStatusKey(allQueries[idx])}#${evId}`);
    }

    // Busy session windows overlapping ~35 of those updates + merge #18 (at hour 5).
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
    // Also overlap merge of PR #18 (hour 5 = minute 304) with busy session.
    busyWindows.push({
      start: 300,
      end: 325,
      sessionId: `session-${String((18 % 20) + 1).padStart(2, '0')}`,
      queuedScheduleId: null,
    });

    const peakExternalHours = new Map([
      [4, 0],   // exhausted
      [12, 20], // critical (<= 50)
      [20, 0],  // exhausted
      [28, 20], // critical
      [36, 0],  // exhausted
      [44, 20], // critical
    ]);

    // Step through 48 hours minute by minute.
    for (let m = 0; m < SIM_MINUTES; m += 1) {
      clock.set(T0 + m * MINUTE);
      const now = clock.now();

      // 1. Update busy/queued session states and notify idle transitions.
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
      for (const qk of prevQueued) {
        if (!queuedPrompts.has(qk)) becameIdle.add(qk.split(':')[0]);
      }
      for (const sessionId of becameIdle) {
        await watch.notifySessionIdle(sessionId);
      }

      // 2. Simulate external sibling process writing shared .rate-limit.json during peak hours.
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

      // 3. Apply scheduled PR mutations.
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

      // 4. Periodic workspace PR status polling (every 3 minutes across all 50 PRs).
      if (m % 3 === 0) {
        const results = await prStatusService.getStatuses(allQueries);
        for (let i = 0; i < allQueries.length; i += 1) {
          const q = allQueries[i];
          const res = results[i];
          if (res?.ok && res.status === 'merged' && !mergedObservedAt.has(prStatusKey(q))) {
            mergedObservedAt.set(prStatusKey(q), now);
          }
          const obs = watch.observe(q, res);
          if (obs.changed) {
            await watch.triggerPr(q, obs);
          }
        }
      }

      // 5. Explicit user refresh on merged PRs at hours 12 and 36.
      if (m === 12 * 60 + 10 || m === 36 * 60 + 10) {
        await prStatusService.getStatuses([allQueries[0]], { refresh: true });
      }

      // 6. Recurring PR-follow cron ticks every 20 minutes on merged schedules (0..21).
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

      // 7. Drain due pending follow wakeups.
      await watch.tick(now);
    }

    await rateLimitStore.flush();
    const missedUpdates = expectedUpdates.filter((id) => !deliveredEvents.has(id));
    const api_quota_points = sim.stats.graphqlPoints + sim.stats.rest200Calls;
    const wasted_busy_merged_calls = sim.stats.wastedBusyCalls + sim.stats.wastedMergedCalls;
    const rate_limit_breaches = sim.stats.rateLimitBreaches;

    return {
      api_quota_points,
      wasted_busy_merged_calls,
      rate_limit_breaches,
      breakdown: { ...sim.stats },
      expectedUpdateCount: expectedUpdates.length,
      missedUpdateCount: missedUpdates.length,
      missedUpdates,
    };
  } finally {
    await fs.rm(stateDir, { recursive: true, force: true });
  }
}

if (isMainModule()) {
  const result = await runSimulation();
  console.log(JSON.stringify(result, null, 2));
}
