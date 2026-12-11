import { performance } from 'node:perf_hooks';

import { buildMobileHomePresentation } from '../src/mobile-home.mjs';
import { createRemoteResourceCache } from '../src/remote-resource-cache.mjs';
import { SCHEDULE_INDEX_EVENT_COALESCE_MS, createScheduleIndexStore } from '../src/schedule-index.mjs';
import {
  FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS,
  receiveHostTaskActivity,
  startForegroundTaskActivity,
} from '../src/foreground-task-activity.mjs';

function createVirtualClock(startMs = 2_000_000) {
  let time = startMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: time + Math.max(0, delay), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advanceBy(ms) {
      const target = time + ms;
      while (true) {
        let earliestId = null;
        let earliest = null;
        for (const [id, entry] of timers) {
          if (entry.at <= target && (!earliest || entry.at < earliest.at)) {
            earliest = entry;
            earliestId = id;
          }
        }
        if (!earliest) break;
        timers.delete(earliestId);
        time = earliest.at;
        earliest.fn();
        await Promise.resolve();
      }
      time = target;
      await Promise.resolve();
    },
  };
}

// 1. Mobile Home presentation benchmark: 600 sessions x 30 refreshes
const devices = [
  { deviceId: 'dev-1', name: 'MacBook Pro', state: 'online', canOpen: true },
  { deviceId: 'dev-2', name: 'Mac Studio', state: 'online', canOpen: true },
  { deviceId: 'dev-3', name: 'Linux Workstation', state: 'online', canOpen: true },
  { deviceId: 'dev-4', name: 'Office Mini', state: 'offline', canOpen: false },
];
const sessions = [];
const pendingInteractionIndex = new Map();
for (let i = 0; i < 600; i += 1) {
  const dev = devices[i % devices.length];
  const ts = new Date(Date.UTC(2026, 11, 1, 0, 0, 0) + ((i * 7919) % 500_000) * 1000).toISOString();
  sessions.push({
    id: `sess-${i}`,
    title: `Task ${i} feature work`,
    status: i % 5 === 0 ? 'archived' : 'active',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: ts,
    lastActivityAt: ts,
    workingDir: i % 6 === 0 ? null : `/Users/dev/work/project-${i % 18}`,
    workspaceKind: i % 6 === 0 ? 'dialogue' : 'project',
    pinnedAt: i < 4 ? ts : null,
    deviceLinkDeviceId: dev.deviceId,
    deviceLinkDeviceName: dev.name,
    canonicalDeviceId: dev.deviceId,
    preview: `Latest message preview for session ${i}`,
  });
  if (i % 19 === 0) pendingInteractionIndex.set(`sess-${i}`, 1);
}

buildMobileHomePresentation({ devices, sessions, pendingInteractionIndex, statusFilter: 'all' });
const t0 = performance.now();
for (let r = 0; r < 30; r += 1) {
  buildMobileHomePresentation({
    devices,
    sessions,
    pendingInteractionIndex,
    statusFilter: r % 3 === 0 ? 'all' : 'active',
  });
}
const home30RefreshesMs = Number((performance.now() - t0).toFixed(2));

// 2. Remote resource cache burst writes
async function benchCache() {
  const disk = new Map();
  let setItemCalls = 0;
  let gateRelease = null;
  let gateArmed = false;
  const storage = {
    async getItem(k) { return disk.get(k) ?? null; },
    async setItem(k, v) {
      setItemCalls += 1;
      disk.set(k, v);
      if (gateArmed) {
        gateArmed = false;
        await new Promise((resolve) => { gateRelease = resolve; });
      }
    },
    async removeItem(k) { disk.delete(k); },
    async getAllKeys() { return [...disk.keys()]; },
  };
  const cache = createRemoteResourceCache({ storage });
  const makeItems = (ver) => Array.from({ length: 40 }, (_, i) => ({
    host: { deviceId: `dev-${i % 4}`, name: `Host ${i % 4}` },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: `bot-${i}` },
      display: { title: `Bot ${i}`, preview: 'p'.repeat(400), lastReplyAt: ver + i },
    },
  }));
  await cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(100));
  setItemCalls = 0;
  gateArmed = true;
  const burst = [cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(200))];
  await Promise.resolve();
  await Promise.resolve();
  for (let i = 1; i <= 29; i += 1) {
    burst.push(cache.markRemoteResourceRead('alice', `dev-${i % 4}`, `bot-${i}`, 300 + i));
  }
  gateRelease?.();
  await Promise.all(burst);
  return setItemCalls;
}

// 3. Schedule index burst RPC calls
async function benchSchedule() {
  const clock = createVirtualClock();
  const store = createScheduleIndexStore({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  let rpcCalls = 0;
  const invoke = async (_dev, ch) => {
    rpcCalls += 1;
    if (ch === 'maker:schedule:list') return [{ id: 's1', name: 'Sync', status: 'active', targetSessionId: 't1' }];
    return { runs: [] };
  };
  await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  const waiters = [];
  for (let i = 0; i < 15; i += 1) {
    await clock.advanceBy(80);
    store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't1', scheduleListChanged: false });
    waiters.push(store.loadDeviceSessionScheduleIndex('dev-1', invoke));
  }
  await clock.advanceBy(SCHEDULE_INDEX_EVENT_COALESCE_MS + 100);
  await Promise.all(waiters);
  return rpcCalls;
}

// 4. Foreground task activity widget writes
async function benchActivity() {
  const clock = createVirtualClock();
  let writes = 0;
  const source = {
    async readDeviceList() {
      return { devices: [{ deviceId: 'mac-1', online: true, remoteControlEnabled: true, platform: 'darwin' }] };
    },
    async subscribe() {},
    async unsubscribe() {},
    async invoke() {
      return {
        schemaVersion: 1,
        revision: 1,
        waitingCount: 0,
        unreadCount: 0,
        runningCount: 1,
        selected: { sessionId: 's1', title: 'Step 0', status: 'running' },
      };
    },
    getPresenceAvailability() { return true; },
    getSubscriptionIdentity() { return 1; },
  };
  const ctrl = startForegroundTaskActivity(source, {
    active: () => true,
    labels: { attention: 'Needs input', completed: 'Done', error: 'Error', running: 'Running' },
    staleDetail: 'Stale',
    url: (d, s) => `cindy://${d}/${s}`,
    write: () => { writes += 1; },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await ctrl.ready;
  for (let i = 2; i <= 25; i += 1) {
    await clock.advanceBy(200);
    receiveHostTaskActivity('mac-1', {
      schemaVersion: 1,
      revision: i,
      waitingCount: 0,
      unreadCount: 0,
      runningCount: 1,
      selected: { sessionId: 's1', title: `Step ${i}`, status: 'running' },
    }, clock.now());
  }
  await clock.advanceBy(FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS + 100);
  ctrl.dispose();
  return writes;
}

const storageWrites = await benchCache();
const scheduleRpcCalls = await benchSchedule();
const widgetWrites = await benchActivity();
console.log(JSON.stringify({ home30RefreshesMs, storageWrites, scheduleRpcCalls, widgetWrites }, null, 2));
