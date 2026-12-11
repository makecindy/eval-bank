import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMobileHomePresentation } from '../src/mobile-home.mjs';
import { createRemoteResourceCache } from '../src/remote-resource-cache.mjs';
import { createScheduleIndexStore } from '../src/schedule-index.mjs';
import {
  TASK_ACTIVITY_SNAPSHOT,
  receiveHostTaskActivity,
  startForegroundTaskActivity,
} from '../src/foreground-task-activity.mjs';

function createVirtualClock(startMs = 1_000_000) {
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

function createMemoryStorage() {
  const map = new Map();
  return {
    map,
    writes: 0,
    async getItem(k) { return map.get(k) ?? null; },
    async setItem(k, v) { this.writes += 1; map.set(k, v); },
    async removeItem(k) { map.delete(k); },
    async getAllKeys() { return [...map.keys()]; },
  };
}

test('buildMobileHomePresentation canonicalizes stale devices and sorts active before archived', () => {
  const devices = [
    { deviceId: 'dev-mac', name: 'Studio Mac', state: 'online', canOpen: true },
    { deviceId: 'dev-linux', name: 'Build Box', state: 'online', canOpen: true },
  ];
  const sessions = [
    {
      id: 's-arch',
      title: 'Old Task',
      status: 'archived',
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-04T10:00:00.000Z',
      workingDir: '/repo/a',
      deviceLinkDeviceId: 'dev-mac',
      deviceLinkDeviceName: 'Studio Mac',
    },
    {
      id: 's-stale',
      title: 'Relinked Task',
      status: 'active',
      createdAt: '2026-12-01T10:00:00.000Z',
      lastActivityAt: '2026-12-04T12:00:00.000Z',
      workingDir: '/repo/a',
      deviceLinkDeviceId: 'dev-old-mac',
      deviceLinkDeviceName: 'Studio Mac',
    },
  ];
  const res = buildMobileHomePresentation({ devices, sessions, statusFilter: 'all' });
  assert.deepEqual(res.items.map((i) => i.id), ['s-stale', 's-arch']);
  assert.equal(res.items[0].deviceId, 'dev-mac');
  assert.equal(res.items[0].physicalDeviceId, 'dev-old-mac');
  assert.equal(res.projects.length, 1);
  assert.equal(res.projects[0].sessionCount, 2);
});

test('remoteResourceCache persists mutations and stays silent on no-ops', async () => {
  const storage = createMemoryStorage();
  const cache = createRemoteResourceCache({ storage });
  const row = (replyAt) => [{
    host: { deviceId: 'dev-1', name: 'Mac' },
    item: { ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' }, display: { title: 'Writer', lastReplyAt: replyAt } },
  }];
  await cache.cacheRemoteResourceItems('alice', 'teammates', row(100));
  const writesAfterSeed = storage.writes;
  const revAfterSeed = cache.remoteResourceCacheRevision();
  await cache.cacheRemoteResourceItems('alice', 'teammates', row(100));
  assert.equal(storage.writes, writesAfterSeed);
  assert.equal(cache.remoteResourceCacheRevision(), revAfterSeed);
  await cache.markRemoteResourceRead('alice', 'dev-1', 'writer', 200);
  assert.equal(cache.isRemoteResourceUnread('alice', 'dev-1', 'writer', 150), false);
  assert.equal(cache.isRemoteResourceUnread('alice', 'dev-1', 'writer', 250), true);
});

test('scheduleIndex caches within TTL and reloads after invalidation', async () => {
  const clock = createVirtualClock();
  const store = createScheduleIndexStore({ now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  let calls = 0;
  const invoke = async (_dev, channel) => {
    calls += 1;
    if (channel === 'maker:schedule:list') return [{ id: 'sc-1', name: 'Nightly', status: 'active', targetSessionId: 'task-1' }];
    return { runs: [{ id: 'r-1', scheduleId: 'sc-1', startedAt: 500, status: 'completed', unread: true }] };
  };
  const first = await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  assert.equal(first.get('task-1')?.scheduleName, 'Nightly');
  assert.equal(calls, 2);
  await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  assert.equal(calls, 2);
  store.invalidateScheduleIndexForDevice('dev-1');
  await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  assert.equal(calls, 4);
});

test('foregroundTaskActivity publishes initial snapshot and urgent endings immediately', async () => {
  const clock = createVirtualClock();
  const written = [];
  const source = {
    async readDeviceList() {
      return { devices: [{ deviceId: 'mac-1', online: true, remoteControlEnabled: true, platform: 'darwin' }] };
    },
    async subscribe() {},
    async unsubscribe() {},
    async invoke(_dev, channel) {
      assert.equal(channel, TASK_ACTIVITY_SNAPSHOT);
      return {
        schemaVersion: 1,
        revision: 1,
        waitingCount: 0,
        unreadCount: 0,
        runningCount: 1,
        selected: { sessionId: 's1', title: 'Building app', status: 'running' },
      };
    },
    getPresenceAvailability() { return true; },
    getSubscriptionIdentity() { return 1; },
  };
  const controller = startForegroundTaskActivity(source, {
    active: () => true,
    labels: { attention: 'Needs input', completed: 'Done', error: 'Error', running: 'Running' },
    staleDetail: 'Stale',
    url: (d, s) => `cindy://${d}/${s}`,
    write: (state, observedAt) => written.push({ state, observedAt }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await controller.ready;
  assert.equal(written.length, 1);
  assert.equal(written[0].state?.status, 'running');
  await clock.advanceBy(200);
  receiveHostTaskActivity('mac-1', {
    schemaVersion: 1,
    revision: 2,
    waitingCount: 0,
    unreadCount: 0,
    runningCount: 0,
    selected: null,
  }, clock.now());
  assert.equal(written.at(-1)?.state, null);
  controller.dispose();
});
