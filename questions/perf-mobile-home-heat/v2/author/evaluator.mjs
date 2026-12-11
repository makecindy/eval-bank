import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir, baseDir] = process.argv.slice(2);
const load = async (dir) => {
  const [home, cache, schedule, activity] = await Promise.all([
    import(pathToFileURL(path.join(dir, 'mobile-home.mjs')).href),
    import(pathToFileURL(path.join(dir, 'remote-resource-cache.mjs')).href),
    import(pathToFileURL(path.join(dir, 'schedule-index.mjs')).href),
    import(pathToFileURL(path.join(dir, 'foreground-task-activity.mjs')).href),
  ]);
  return { home, cache, schedule, activity };
};

const base = await load(baseDir);

trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: {
    correctness_home: false,
    correctness_cache: false,
    correctness_schedule: false,
    correctness_activity: false,
  },
  metrics: {
    home_sort_speedup_basic: 1.5,
    home_sort_speedup_frontier: 9,
    storage_writes: 45,
    schedule_rpc_calls: 75,
    widget_writes: 36,
  },
  details: { submissionCrash: reason },
}));

const sub = await load(subDir);

function createVirtualClock(startMs = 5_000_000) {
  let time = startMs;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => time,
    pendingCount: () => timers.size,
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: time + Math.max(0, delay), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async flushMicrotasks() {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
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
        await this.flushMicrotasks();
      }
      time = target;
      await this.flushMicrotasks();
    },
  };
}

function buildHomeWorkload() {
  const devices = [
    { deviceId: 'dev-mac-1', name: 'Studio Mac', state: 'online', canOpen: true },
    { deviceId: 'dev-mac-2', name: 'Travel Air', state: 'online', canOpen: true },
    { deviceId: 'dev-linux', name: 'Build Box', state: 'online', canOpen: true },
    { deviceId: 'dev-win', name: 'Gaming PC', state: 'offline', canOpen: false },
    { deviceId: 'dev-dup-1', name: 'Shared Lab', state: 'online', canOpen: true },
    { deviceId: 'dev-dup-2', name: 'Shared Lab', state: 'offline', canOpen: false },
  ];
  const sessions = [];
  const pendingInteractionIndex = new Map();
  const scheduleIndex = new Map();
  const messagePreviewIndex = new Map();

  for (let i = 0; i < 600; i += 1) {
    const dev = devices[i % 4];
    const ts = new Date(Date.UTC(2026, 10, 1, 0, 0, 0) + ((i * 104729) % 2_000_000) * 1000).toISOString();
    const isWin = dev.deviceId === 'dev-win';
    const workingDir = i % 7 === 0
      ? null
      : isWin
        ? (i % 2 === 0 ? `C:\\Work\\Proj-${i % 10}\\` : `c:/work/proj-${i % 10}`)
        : `/Users/dev/repos/project-${i % 16}`;
    sessions.push({
      id: `sess-${i}`,
      title: i % 15 === 0 ? `[Schedule] Nightly Check ${i}` : `Feature Task #${i}`,
      status: i % 29 === 0 ? 'deleted' : i % 6 === 0 ? 'archived' : 'active',
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: ts,
      lastActivityAt: ts,
      workingDir,
      workspaceKind: i % 7 === 0 ? 'dialogue' : 'project',
      source: i % 15 === 0 ? 'scheduler' : 'user',
      pinnedAt: i < 5 ? ts : null,
      deviceLinkDeviceId: dev.deviceId,
      deviceLinkDeviceName: dev.name,
      canonicalDeviceId: dev.deviceId,
      preview: `Preview text for task ${i}`,
      model: i % 2 === 0 ? 'claude-sonnet' : 'gpt-5',
      agentKind: i % 2 === 0 ? 'cc' : 'codex',
    });
    if (i % 17 === 0) pendingInteractionIndex.set(`sess-${i}`, 1 + (i % 3));
    if (i % 15 === 0) scheduleIndex.set(`sess-${i}`, { scheduleId: `sc-${i}`, scheduleName: `Cron ${i}` });
    if (i % 11 === 0) messagePreviewIndex.set(`sess-${i}`, `Live delta ${i}`);
  }

  return { devices, sessions, pendingInteractionIndex, scheduleIndex, messagePreviewIndex };
}

function checkHomeCorrectness() {
  const edgeDevices = [
    { deviceId: 'dev-mac', name: 'Studio Mac', state: 'online', canOpen: true },
    { deviceId: 'dev-dup-a', name: 'Dup Machine', state: 'online', canOpen: true },
    { deviceId: 'dev-dup-b', name: 'Dup Machine', state: 'online', canOpen: true },
    { deviceId: 'dev-ambig', name: 'Ambig Stale', state: 'online', canOpen: true },
    { deviceId: 'dev-unknown', name: 'unknown', state: 'online', canOpen: true },
    { deviceId: 'dev-no', name: 'No', state: 'online', canOpen: true },
  ];
  const edgeSessions = [
    // Unique stale match -> claimed to dev-mac while preserving deviceLinkDeviceId
    {
      id: 's1', title: 'Claimed stale', status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T10:00:00.000Z',
      workingDir: '/repo/a/', deviceLinkDeviceId: 'stale-mac-old', deviceLinkDeviceName: 'Studio Mac',
    },
    // Duplicate current name -> must NOT claim
    {
      id: 's2', title: 'Dup current name', status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T11:00:00.000Z',
      workingDir: '/repo/b', deviceLinkDeviceId: 'stale-dup', deviceLinkDeviceName: 'Dup Machine',
    },
    // Ambiguous stale names (2 distinct stale IDs with same name) -> must NOT claim
    {
      id: 's3', title: 'Ambig 1', status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T09:00:00.000Z',
      workingDir: '/repo/c', deviceLinkDeviceId: 'stale-ambig-1', deviceLinkDeviceName: 'Ambig Stale',
    },
    {
      id: 's4', title: 'Ambig 2', status: 'archived',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T15:00:00.000Z',
      workingDir: '/repo/c', deviceLinkDeviceId: 'stale-ambig-2', deviceLinkDeviceName: 'Ambig Stale',
    },
    // Placeholder names ('unknown' / 'NO') -> must NOT claim
    {
      id: 's5', title: 'Placeholder unknown', status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T08:00:00.000Z',
      workingDir: null, workspaceKind: 'dialogue', deviceLinkDeviceId: 'stale-u', deviceLinkDeviceName: 'UNKNOWN',
    },
    {
      id: 's6', title: 'Placeholder no', status: 'active',
      createdAt: '2026-12-01T00:00:00.000Z', lastActivityAt: '2026-12-04T07:00:00.000Z',
      workingDir: 'C:\\Project\\Sub\\', deviceLinkDeviceId: 'stale-n', deviceLinkDeviceName: 'no',
      pinnedAt: '2026-12-04T07:00:00.000Z',
    },
    // Non-ISO fallback activity timestamp + deleted session
    {
      id: 's7', title: 'Non-ISO time', status: 'active',
      createdAt: '2026-12-02 12:30:00', workingDir: 'c:/project/sub',
      deviceLinkDeviceId: 'dev-mac', deviceLinkDeviceName: 'Studio Mac',
    },
    {
      id: 's8', title: 'Deleted task', status: 'deleted',
      createdAt: '2026-12-05T00:00:00.000Z', workingDir: '/repo/a',
      deviceLinkDeviceId: 'dev-mac', deviceLinkDeviceName: 'Studio Mac',
    },
  ];
  const pending = new Map([['s1', 2], ['s4', 1]]);
  const sched = new Map([['s2', { scheduleId: 'sc-2', scheduleName: 'Hourly Sync' }]]);
  const previews = new Map([['s7', 'special search token alpha']]);

  const scenarios = [
    { statusFilter: 'all', selectedDeviceId: null, searchQuery: '', inboxMode: false },
    { statusFilter: 'active', selectedDeviceId: 'dev-mac', searchQuery: '', inboxMode: false },
    { statusFilter: 'archived', selectedDeviceId: null, searchQuery: '', inboxMode: false },
    { statusFilter: 'waiting', selectedDeviceId: null, searchQuery: '', inboxMode: true },
    { statusFilter: 'automation', selectedDeviceId: null, searchQuery: '', inboxMode: false },
    { statusFilter: 'all', selectedDeviceId: 'nonexistent-device', searchQuery: 'alpha', inboxMode: false },
    { statusFilter: 'all', selectedDeviceId: null, searchQuery: 'waiting', inboxMode: false },
  ];
  for (const sc of scenarios) {
    const input = {
      devices: edgeDevices,
      sessions: edgeSessions,
      pendingInteractionIndex: pending,
      scheduleIndex: sched,
      messagePreviewIndex: previews,
      ...sc,
    };
    const expected = base.home.buildMobileHomePresentation(input);
    const actual = sub.home.buildMobileHomePresentation(input);
    assert.deepEqual(actual, expected, `Home presentation mismatch for ${JSON.stringify(sc)}`);
  }
  // Ensure physicalDeviceId wasn't mutated on claimed stale session.
  const allRes = sub.home.buildMobileHomePresentation({ devices: edgeDevices, sessions: edgeSessions, statusFilter: 'all' });
  const s1 = allRes.items.find((i) => i.id === 's1');
  assert.equal(s1.deviceId, 'dev-mac');
  assert.equal(s1.physicalDeviceId, 'stale-mac-old');
  assert.equal(s1.session.deviceLinkDeviceId, 'stale-mac-old');

  // Verify exact parity on the full 600-session dataset.
  const big = buildHomeWorkload();
  assert.deepEqual(
    sub.home.buildMobileHomePresentation({ ...big, statusFilter: 'all' }),
    base.home.buildMobileHomePresentation({ ...big, statusFilter: 'all' }),
    '600-session parity mismatch',
  );
}

async function checkCacheCorrectness() {
  const disk = new Map();
  let setItemCount = 0;
  let failNextSet = false;
  let gateRelease = null;
  let gateArmed = false;
  let gateEnteredResolve = null;
  let gateEntered = null;
  const armGate = () => {
    gateArmed = true;
    gateRelease = null;
    gateEntered = new Promise((resolve) => { gateEnteredResolve = resolve; });
  };
  const waitForGateEntry = () => Promise.race([
    gateEntered,
    new Promise((resolve) => setTimeout(resolve, 40)),
  ]);
  const releaseGate = () => {
    if (typeof gateRelease === 'function') {
      const fn = gateRelease;
      gateRelease = null;
      fn();
    }
    gateArmed = false;
  };
  const storage = {
    async getItem(k) { return disk.get(k) ?? null; },
    async setItem(k, v) {
      setItemCount += 1;
      if (failNextSet) {
        failNextSet = false;
        throw new Error('disk full');
      }
      disk.set(k, v);
      if (gateArmed) {
        gateArmed = false;
        await new Promise((resolve) => {
          gateRelease = resolve;
          gateEnteredResolve?.();
        });
      }
    },
    async removeItem(k) { disk.delete(k); },
    async getAllKeys() { return [...disk.keys()]; },
  };
  const cache = sub.cache.createRemoteResourceCache({ storage });
  let emissions = 0;
  const unsub = cache.subscribeRemoteResourceCache(() => { emissions += 1; });

  const makeItems = (replyAt, avatarSize = 0) => [{
    host: { deviceId: 'dev-a', name: 'Mac A' },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: 'writer' },
      display: {
        title: 'Writer',
        preview: `msg-${replyAt}`,
        lastReplyAt: replyAt,
        ...(avatarSize > 0 ? { avatar: 'A'.repeat(avatarSize) } : {}),
      },
    },
  }];

  // 1. Seed + silent no-op verification.
  await cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(100));
  const writesAfterSeed = setItemCount;
  const emitsAfterSeed = emissions;
  await cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(100));
  assert.equal(setItemCount, writesAfterSeed, 'Unchanged update must not write to storage');
  assert.equal(emissions, emitsAfterSeed, 'Unchanged update must stay silent');

  // 2. Concurrent mutations preserve submission order and latest state.
  armGate();
  const p1 = cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(200));
  await waitForGateEntry();
  const p2 = cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(300));
  const p3 = cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(450));
  const p4 = cache.markRemoteResourceRead('alice', 'dev-a', 'writer', 450, '42');
  const p5 = cache.markRemoteResourceRead('alice', 'dev-a', 'writer', 300, '9'); // older must not regress
  const p6 = cache.cacheRemoteResourceHome('alice', [{ id: 'teammates', title: 'Team', resourceKind: 'bot', targets: [{ deviceId: 'dev-a', name: 'Mac A' }] }]);
  releaseGate();
  await Promise.all([p1, p2, p3, p4, p5, p6]);

  const snap = await cache.readRemoteResourceSnapshot('alice');
  assert.equal(snap.items.teammates[0].item.display.lastReplyAt, 450);
  assert.equal(snap.home.length, 1);
  assert.equal(cache.isRemoteResourceUnread('alice', 'dev-a', 'writer', 450), false);
  assert.equal(cache.isRemoteResourceUnread('alice', 'dev-a', 'writer', 451), true);
  assert.equal(snap.readSequences[sub.cache.remoteResourceReadKey('dev-a', 'writer')], '42');
  // Disk must contain the latest state too.
  const persisted = JSON.parse(disk.get(sub.cache.CACHE_STORAGE_PREFIX + 'alice'));
  assert.equal(persisted.items.teammates[0].item.display.lastReplyAt, 450);
  assert.equal(persisted.home.length, 1);

  // 3. Failed disk write marks unsaved and retries on next unchanged update.
  failNextSet = true;
  await cache.markRemoteResourceRead('alice', 'dev-a', 'writer', 500, '50');
  const writesAfterFail = setItemCount;
  await cache.markRemoteResourceRead('alice', 'dev-a', 'writer', 500, '50');
  assert.equal(setItemCount, writesAfterFail + 1, 'Unsaved snapshot must retry disk write even when unchanged');

  // 4. Disk budget <= MAX_DISK_CHARS.
  await cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(600, 300 * 1024));
  const rawDisk = disk.get(sub.cache.CACHE_STORAGE_PREFIX + 'alice');
  assert.ok(rawDisk.length <= sub.cache.MAX_DISK_CHARS, 'Persisted snapshot exceeded MAX_DISK_CHARS');
  assert.doesNotThrow(() => JSON.parse(rawDisk));

  // 5. Epoch cancellation on clearRemoteResourceCache during in-flight write.
  armGate();
  const staleInFlight = cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(700));
  await waitForGateEntry();
  const staleQueued = cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(800));
  const clearPromise = cache.clearRemoteResourceCache();
  releaseGate();
  await Promise.all([staleInFlight, staleQueued, clearPromise]);
  assert.equal(disk.has(sub.cache.CACHE_STORAGE_PREFIX + 'alice'), false, 'Stale write resurrected disk key after clear');
  const afterClear = await cache.readRemoteResourceSnapshot('alice');
  assert.deepEqual(afterClear.items, {}, 'Stale write resurrected memory after clear');
  unsub();
}

async function checkScheduleCorrectness() {
  const clock = createVirtualClock();
  const store = sub.schedule.createScheduleIndexStore({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  let calls = 0;
  let version = 1;
  const makeInvoke = (tag) => async (_dev, ch) => {
    calls += 1;
    if (ch === 'maker:schedule:list') {
      return [{ id: 's1', name: `Job-${tag}-${version}`, status: 'active', targetSessionId: 't1' }];
    }
    return { runs: [{ id: `r-${version}`, scheduleId: 's1', startedAt: clock.now(), status: 'completed', unread: true }] };
  };

  // 1. First load is ALWAYS immediate (no timer wait).
  const first = await store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('init'));
  assert.equal(first.get('t1')?.scheduleName, 'Job-init-1');
  assert.equal(calls, 2);
  assert.equal(store.hasCurrentScheduleIndexRecord('dev-1'), true);
  assert.equal(store.sessionMayHaveScheduleRuns('dev-1', 't1'), true);
  assert.equal(store.sessionMayHaveScheduleRuns('dev-1', 'other-task'), false);

  // 2. TTL cache hit within 30s does not invoke RPCs.
  await clock.advanceBy(5_000);
  const cached = await store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('cached'));
  assert.equal(cached.get('t1')?.scheduleName, 'Job-init-1');
  assert.equal(calls, 2);

  // 3. Manual refresh (invalidateScheduleIndexForDevice) MUST bypass any coalesce window and fire immediately!
  version = 2;
  await clock.advanceBy(200);
  store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't2', scheduleListChanged: false });
  store.invalidateScheduleIndexForDevice('dev-1');
  let manualDone = false;
  const manualP = store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('manual')).then((m) => {
    manualDone = true;
    return m;
  });
  await clock.flushMicrotasks();
  assert.equal(manualDone, true, 'Manual refresh must fire immediately without waiting for coalesce window');
  assert.equal((await manualP).get('t1')?.scheduleName, 'Job-manual-2');
  assert.equal(calls, 4);

  // 4. Link recovery MUST bypass coalesce window and fire immediately!
  version = 3;
  await clock.advanceBy(150);
  store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't1', scheduleListChanged: false });
  store.invalidateScheduleIndexesAfterLinkRecovery('dev-1');
  let recoveryDone = false;
  const recoveryP = store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('recovery')).then((m) => {
    recoveryDone = true;
    return m;
  });
  await clock.flushMicrotasks();
  assert.equal(recoveryDone, true, 'Link recovery refresh must fire immediately');
  assert.equal((await recoveryP).get('t1')?.scheduleName, 'Job-recovery-3');
  assert.equal(calls, 6);

  // 5. Event burst resolves every caller with fresh version-4 data (never stale pre-event data).
  version = 4;
  await clock.advanceBy(200);
  store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't1', scheduleListChanged: false });
  const b1 = store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('first-invoker'));
  await clock.advanceBy(200);
  store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't1', scheduleListChanged: false });
  const b2 = store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('latest-invoker'));
  await clock.advanceBy(sub.schedule.SCHEDULE_INDEX_EVENT_COALESCE_MS + 50);
  const [r1, r2] = await Promise.all([b1, b2]);
  assert.ok(
    r1.get('t1')?.scheduleName === 'Job-first-invoker-4' || r1.get('t1')?.scheduleName === 'Job-latest-invoker-4',
    `Unexpected first burst result: ${r1.get('t1')?.scheduleName}`,
  );
  assert.equal(r2.get('t1')?.scheduleName, 'Job-latest-invoker-4');

  // 6. canStart=false fails cleanly; clearSessionScheduleIndexCache cancels pending timers cleanly.
  store.invalidateScheduleIndexForDevice('dev-1');
  await assert.rejects(
    () => store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('inactive'), () => false),
    /inactive/i,
  );
  await clock.advanceBy(100);
  store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't1', scheduleListChanged: false });
  let settledAfterClear = false;
  const pendingP = store.loadDeviceSessionScheduleIndex('dev-1', makeInvoke('cancelled'));
  pendingP.then(() => { settledAfterClear = true; }, () => { settledAfterClear = true; });
  store.clearSessionScheduleIndexCache();
  await clock.flushMicrotasks();
  assert.equal(
    settledAfterClear,
    true,
    'clearSessionScheduleIndexCache must settle pending coalesced load promises',
  );
  assert.equal(clock.pendingCount(), 0, 'clearSessionScheduleIndexCache must clear pending timers');
}

async function checkActivityCorrectness() {
  const clock = createVirtualClock();
  const written = [];
  const subIds = new Map([['mac-a', 1], ['mac-b', 1]]);
  const snapshots = new Map([
    ['mac-a', { schemaVersion: 1, revision: 1, waitingCount: 0, unreadCount: 0, runningCount: 1, selected: { sessionId: 'sa', title: 'Build A', status: 'running' } }],
    ['mac-b', { schemaVersion: 1, revision: 1, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null }],
  ]);
  const source = {
    async readDeviceList() {
      return {
        devices: [
          { deviceId: 'mac-a', online: true, remoteControlEnabled: true, platform: 'darwin' },
          { deviceId: 'mac-b', online: true, remoteControlEnabled: true, platform: 'linux' },
        ],
      };
    },
    async subscribe() {},
    async unsubscribe() {},
    async invoke(device) { return snapshots.get(device); },
    getPresenceAvailability() { return true; },
    getSubscriptionIdentity(device) { return subIds.get(device) ?? null; },
  };

  const ctrl = sub.activity.startForegroundTaskActivity(source, {
    active: () => true,
    labels: { attention: 'Attention', completed: 'Completed', error: 'Error', running: 'Running' },
    staleDetail: 'Stale',
    url: (d, s) => `cindy://${d}/${s}`,
    write: (state, observedAt) => written.push({ state, observedAt, at: clock.now() }),
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await ctrl.ready;
  assert.equal(written.length, 1, 'Initial snapshot must publish immediately');
  assert.equal(written[0].state?.status, 'running');

  // Out-of-order stale revision ignored.
  await clock.advanceBy(100);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 1, waitingCount: 1, unreadCount: 0, runningCount: 0,
    selected: { sessionId: 'sa', title: 'Stale', status: 'attention' },
  }, clock.now() - 500);
  assert.equal(written.length, 1);

  // Urgent transition: running -> attention MUST write immediately even within 2.5s window.
  await clock.advanceBy(200);
  const tAttention = clock.now();
  sub.activity.receiveHostTaskActivity('mac-b', {
    schemaVersion: 1, revision: 2, waitingCount: 1, unreadCount: 0, runningCount: 0,
    selected: { sessionId: 'sb', title: 'Approve deploy', status: 'attention', companion: { hue: 'teal', glyph: 'C', glyphIsInitial: true } },
  }, tAttention);
  assert.equal(written.at(-1)?.state?.status, 'attention', 'Attention transition must publish immediately');
  assert.equal(written.at(-1)?.at, tAttention);
  assert.deepEqual(written.at(-1)?.state?.companion, { hue: 'teal', glyph: 'C', glyphIsInitial: true });

  // Urgent transition: attention -> attention (count change) MUST also write immediately.
  await clock.advanceBy(150);
  const tAttention2 = clock.now();
  sub.activity.receiveHostTaskActivity('mac-b', {
    schemaVersion: 1, revision: 3, waitingCount: 2, unreadCount: 0, runningCount: 0,
    selected: { sessionId: 'sb', title: 'Approve 2 items', status: 'attention' },
  }, tAttention2);
  assert.equal(written.at(-1)?.state?.attentionCount, 2);
  assert.equal(written.at(-1)?.at, tAttention2);

  // Urgent status change: attention -> running MUST write immediately.
  await clock.advanceBy(150);
  const tBackToRunning = clock.now();
  sub.activity.receiveHostTaskActivity('mac-b', {
    schemaVersion: 1, revision: 4, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null,
  }, tBackToRunning);
  assert.equal(written.at(-1)?.state?.status, 'running');
  assert.equal(written.at(-1)?.at, tBackToRunning);

  // Rapid running -> running updates MUST eventually flush the LATEST title after coalesce window.
  await clock.advanceBy(200);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 2, waitingCount: 0, unreadCount: 0, runningCount: 1,
    selected: { sessionId: 'sa', title: 'Step 2', status: 'running' },
  }, clock.now());
  await clock.advanceBy(200);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 3, waitingCount: 0, unreadCount: 0, runningCount: 1,
    selected: { sessionId: 'sa', title: 'Step 3 final', status: 'running' },
  }, clock.now());
  await clock.advanceBy(sub.activity.FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS + 100);
  assert.equal(written.at(-1)?.state?.title, 'Step 3 final', 'Trailing write must flush latest running state');

  // Revert back to previous state cancels pending write.
  const countBeforeRevert = written.length;
  await clock.advanceBy(200);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 4, waitingCount: 0, unreadCount: 0, runningCount: 2,
    selected: { sessionId: 'sa', title: 'Transient spike', status: 'running' },
  }, clock.now());
  await clock.advanceBy(100);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 5, waitingCount: 0, unreadCount: 0, runningCount: 1,
    selected: { sessionId: 'sa', title: 'Step 3 final', status: 'running' },
  }, clock.now());
  await clock.advanceBy(sub.activity.FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS + 100);
  // Either baseline wrote both (countBeforeRevert+2) or optimized cancelled timer (countBeforeRevert).
  // Both end up with title === 'Step 3 final' and no dangling timers!
  assert.equal(written.at(-1)?.state?.title, 'Step 3 final');
  assert.equal(clock.pendingCount(), 0);

  // Urgent ending (state -> null) MUST publish immediately!
  await clock.advanceBy(100);
  const tEnd = clock.now();
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 6, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null,
  }, tEnd);
  assert.equal(written.at(-1)?.state, null, 'Ending must publish immediately');
  assert.equal(written.at(-1)?.at, tEnd);

  // dispose() cancels pending timers and stops further writes.
  const countBeforeDispose = written.length;
  await clock.advanceBy(100);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 7, waitingCount: 0, unreadCount: 0, runningCount: 1,
    selected: { sessionId: 'sa', title: 'Restart', status: 'running' },
  }, clock.now());
  await clock.advanceBy(100);
  sub.activity.receiveHostTaskActivity('mac-a', {
    schemaVersion: 1, revision: 8, waitingCount: 0, unreadCount: 0, runningCount: 1,
    selected: { sessionId: 'sa', title: 'Should not write after dispose', status: 'running' },
  }, clock.now());
  ctrl.dispose();
  const countAtDispose = written.length;
  assert.ok(countAtDispose >= countBeforeDispose + 1);
  await clock.advanceBy(sub.activity.FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS + 100);
  assert.equal(written.length, countAtDispose, 'No writes may occur after dispose');
  assert.equal(clock.pendingCount(), 0, 'dispose must clear pending coalesce timers');
}

// Deterministic metric workloads
async function measureStorageWrites(cacheMod) {
  const disk = new Map();
  let setItemCalls = 0;
  let gateRelease = null;
  let gateArmed = false;
  let gateEnteredResolve = null;
  let gateEntered = null;
  const armGate = () => {
    gateArmed = true;
    gateRelease = null;
    gateEntered = new Promise((resolve) => { gateEnteredResolve = resolve; });
  };
  const waitForGateEntry = () => Promise.race([
    gateEntered,
    new Promise((resolve) => setTimeout(resolve, 40)),
  ]);
  const releaseGate = () => {
    if (typeof gateRelease === 'function') {
      const fn = gateRelease;
      gateRelease = null;
      fn();
    }
    gateArmed = false;
  };
  const storage = {
    async getItem(k) { return disk.get(k) ?? null; },
    async setItem(k, v) {
      setItemCalls += 1;
      disk.set(k, v);
      if (gateArmed) {
        gateArmed = false;
        await new Promise((resolve) => {
          gateRelease = resolve;
          gateEnteredResolve?.();
        });
      }
    },
    async removeItem(k) { disk.delete(k); },
    async getAllKeys() { return [...disk.keys()]; },
  };
  const cache = cacheMod.createRemoteResourceCache({ storage });
  const makeItems = (ver) => Array.from({ length: 40 }, (_, i) => ({
    host: { deviceId: `dev-${i % 4}`, name: `Host ${i % 4}` },
    item: {
      ref: { collectionId: 'teammates', kind: 'bot', id: `bot-${i}` },
      display: { title: `Bot ${i}`, preview: 'x'.repeat(300), lastReplyAt: ver + i },
    },
  }));
  await cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(100));
  setItemCalls = 0;

  // Wave 1: 30 concurrent mutations while first setItem is in-flight
  armGate();
  const w1 = [cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(200))];
  await waitForGateEntry();
  for (let i = 1; i <= 29; i += 1) {
    w1.push(cache.markRemoteResourceRead('alice', `dev-${i % 4}`, `bot-${i}`, 300 + i));
  }
  releaseGate();
  await Promise.all(w1);

  // 5 silent no-ops
  for (let i = 0; i < 5; i += 1) {
    await cache.markRemoteResourceRead('alice', 'dev-1', 'bot-1', 301);
  }

  // Wave 2: 20 concurrent mutations while first setItem is in-flight
  armGate();
  const w2 = [cache.cacheRemoteResourceItems('alice', 'teammates', makeItems(400))];
  await waitForGateEntry();
  for (let i = 1; i <= 19; i += 1) {
    w2.push(cache.markRemoteResourceRead('alice', `dev-${i % 4}`, `bot-${i}`, 500 + i));
  }
  releaseGate();
  await Promise.all(w2);

  // Verify final persisted value to ensure mutations weren't dropped.
  const persisted = JSON.parse(disk.get(cacheMod.CACHE_STORAGE_PREFIX + 'alice'));
  assert.equal(persisted.read[cacheMod.remoteResourceReadKey('dev-3', 'bot-19')], 519);
  return setItemCalls;
}

async function measureScheduleRpcCalls(schedMod) {
  const clock = createVirtualClock();
  const store = schedMod.createScheduleIndexStore({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  let rpcCalls = 0;
  let seq = 0;
  const invoke = async (dev, ch) => {
    rpcCalls += 1;
    if (ch === 'maker:schedule:list') {
      return [{ id: `s-${dev}`, name: `Sync ${dev} #${seq}`, status: 'active', targetSessionId: `t-${dev}` }];
    }
    return { runs: [] };
  };
  // Initial loads for 2 devices (4 RPCs)
  await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  await store.loadDeviceSessionScheduleIndex('dev-2', invoke);

  // Burst 1: 15 rapid live events per device over 1.35s
  const waiters1 = [];
  for (let i = 1; i <= 15; i += 1) {
    seq = i;
    await clock.advanceBy(90);
    store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't-dev-1', scheduleListChanged: false });
    store.noteScheduleEventInIndexCache('dev-2', { invalidate: true, sessionId: 't-dev-2', scheduleListChanged: false });
    waiters1.push(store.loadDeviceSessionScheduleIndex('dev-1', invoke));
    waiters1.push(store.loadDeviceSessionScheduleIndex('dev-2', invoke));
  }
  await clock.advanceBy(schedMod.SCHEDULE_INDEX_EVENT_COALESCE_MS + 200);
  await Promise.all(waiters1);

  // Burst 2: 10 rapid live events on dev-1 over 0.9s
  const waiters2 = [];
  for (let i = 16; i <= 25; i += 1) {
    seq = i;
    await clock.advanceBy(90);
    store.noteScheduleEventInIndexCache('dev-1', { invalidate: true, sessionId: 't-dev-1', scheduleListChanged: false });
    waiters2.push(store.loadDeviceSessionScheduleIndex('dev-1', invoke));
  }
  await clock.advanceBy(schedMod.SCHEDULE_INDEX_EVENT_COALESCE_MS + 200);
  await Promise.all(waiters2);

  // 1 manual refresh on dev-1 (2 RPCs)
  seq = 26;
  store.invalidateScheduleIndexForDevice('dev-1');
  const finalMap = await store.loadDeviceSessionScheduleIndex('dev-1', invoke);
  assert.equal(finalMap.get('t-dev-1')?.scheduleName, 'Sync dev-1 #26');
  return rpcCalls;
}

async function measureWidgetWrites(actMod) {
  const clock = createVirtualClock();
  let writes = 0;
  let lastState = undefined;
  const source = {
    async readDeviceList() {
      return {
        devices: [
          { deviceId: 'mac-1', online: true, remoteControlEnabled: true, platform: 'darwin' },
          { deviceId: 'mac-2', online: true, remoteControlEnabled: true, platform: 'linux' },
        ],
      };
    },
    async subscribe() {},
    async unsubscribe() {},
    async invoke(device) {
      if (device === 'mac-1') {
        return { schemaVersion: 1, revision: 1, waitingCount: 0, unreadCount: 0, runningCount: 1, selected: { sessionId: 's1', title: 'Init', status: 'running' } };
      }
      return { schemaVersion: 1, revision: 1, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null };
    },
    getPresenceAvailability() { return true; },
    getSubscriptionIdentity() { return 1; },
  };
  const ctrl = actMod.startForegroundTaskActivity(source, {
    active: () => true,
    labels: { attention: 'Attention', completed: 'Done', error: 'Error', running: 'Running' },
    staleDetail: 'Stale',
    url: (d, s) => `cindy://${d}/${s}`,
    write: (state) => { writes += 1; lastState = state; },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });
  await ctrl.ready;

  let rev = 2;
  // 24 rapid running -> running updates spaced 200ms apart (4.8s total)
  for (let i = 0; i < 24; i += 1) {
    await clock.advanceBy(200);
    actMod.receiveHostTaskActivity('mac-1', {
      schemaVersion: 1, revision: rev++, waitingCount: 0, unreadCount: 0, runningCount: 1 + (i % 3),
      selected: { sessionId: 's1', title: `Running step ${i}`, status: 'running' },
    }, clock.now());
  }
  await clock.advanceBy(400);
  // Urgent transition: attention
  actMod.receiveHostTaskActivity('mac-2', {
    schemaVersion: 1, revision: 2, waitingCount: 1, unreadCount: 0, runningCount: 0,
    selected: { sessionId: 's2', title: 'Need approval', status: 'attention' },
  }, clock.now());
  assert.equal(lastState?.status, 'attention');

  // Urgent transition back to running
  await clock.advanceBy(200);
  actMod.receiveHostTaskActivity('mac-2', {
    schemaVersion: 1, revision: 3, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null,
  }, clock.now());
  assert.equal(lastState?.status, 'running');

  // 12 more rapid running -> running updates (2.4s)
  for (let i = 0; i < 12; i += 1) {
    await clock.advanceBy(200);
    actMod.receiveHostTaskActivity('mac-1', {
      schemaVersion: 1, revision: rev++, waitingCount: 0, unreadCount: 0, runningCount: 1,
      selected: { sessionId: 's1', title: `Phase 2 step ${i}`, status: 'running' },
    }, clock.now());
  }
  await clock.advanceBy(actMod.FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS + 100);
  assert.equal(lastState?.title, 'Phase 2 step 11');

  // Urgent ending (null)
  await clock.advanceBy(200);
  actMod.receiveHostTaskActivity('mac-1', {
    schemaVersion: 1, revision: rev++, waitingCount: 0, unreadCount: 0, runningCount: 0, selected: null,
  }, clock.now());
  assert.equal(lastState, null);
  ctrl.dispose();
  return writes;
}

function runHomeWorkload(homeMod, data) {
  let checksum = 0;
  for (let r = 0; r < 30; r += 1) {
    const res = homeMod.buildMobileHomePresentation({
      devices: data.devices,
      sessions: data.sessions,
      pendingInteractionIndex: data.pendingInteractionIndex,
      scheduleIndex: data.scheduleIndex,
      messagePreviewIndex: data.messagePreviewIndex,
      statusFilter: r % 3 === 0 ? 'all' : 'active',
    });
    checksum += res.items.length + res.projects.length + res.overview.waiting;
  }
  return checksum;
}

function interleavedSpeedup(baseFn, subFn, rounds = 11, warmups = 3) {
  const bCheck = baseFn();
  const sCheck = subFn();
  assert.equal(sCheck, bCheck, 'Home benchmark output checksum mismatch');
  for (let w = 1; w < warmups; w += 1) {
    baseFn();
    subFn();
  }
  const ratios = [];
  for (let i = 0; i < rounds; i += 1) {
    const order = i % 2 === 0;
    let bMs, sMs;
    if (order) {
      const t0 = trusted.now(); baseFn(); bMs = trusted.now() - t0;
      const t1 = trusted.now(); subFn(); sMs = trusted.now() - t1;
    } else {
      const t1 = trusted.now(); subFn(); sMs = trusted.now() - t1;
      const t0 = trusted.now(); baseFn(); bMs = trusted.now() - t0;
    }
    ratios.push(bMs / Math.max(sMs, 0.01));
  }
  ratios.sort((a, b) => a - b);
  const trimmed = ratios.length >= 7 ? ratios.slice(2, ratios.length - 2) : ratios;
  const mean = trimmed.reduce((a, b) => a + b, 0) / trimmed.length;
  return Number(mean.toFixed(2));
}

let correctness_home = false;
let correctness_cache = false;
let correctness_schedule = false;
let correctness_activity = false;
const errors = [];

try { checkHomeCorrectness(); correctness_home = true; } catch (e) { errors.push('home: ' + e.message); }
try { await checkCacheCorrectness(); correctness_cache = true; } catch (e) { errors.push('cache: ' + e.message); }
try { await checkScheduleCorrectness(); correctness_schedule = true; } catch (e) { errors.push('schedule: ' + e.message); }
try { await checkActivityCorrectness(); correctness_activity = true; } catch (e) { errors.push('activity: ' + e.message); }

let home_sort_speedup = 1;
let storage_writes = 50;
let schedule_rpc_calls = 86;
let widget_writes = 40;

if (correctness_home) {
  try {
    const homeData = buildHomeWorkload();
    home_sort_speedup = interleavedSpeedup(
      () => runHomeWorkload(base.home, homeData),
      () => runHomeWorkload(sub.home, homeData),
      11,
      3,
    );
  } catch (e) {
    correctness_home = false;
    errors.push('bench_home: ' + e.message);
  }
}
if (correctness_cache) {
  try {
    storage_writes = await measureStorageWrites(sub.cache);
  } catch (e) {
    correctness_cache = false;
    errors.push('bench_cache: ' + e.message);
  }
}
if (correctness_schedule) {
  try {
    schedule_rpc_calls = await measureScheduleRpcCalls(sub.schedule);
  } catch (e) {
    correctness_schedule = false;
    errors.push('bench_schedule: ' + e.message);
  }
}
if (correctness_activity) {
  try {
    widget_writes = await measureWidgetWrites(sub.activity);
  } catch (e) {
    correctness_activity = false;
    errors.push('bench_activity: ' + e.message);
  }
}

trusted.emit(({
  status: 'graded',
  items: {
    correctness_home,
    correctness_cache,
    correctness_schedule,
    correctness_activity,
  },
  metrics: {
    home_sort_speedup_basic: home_sort_speedup,
    home_sort_speedup_frontier: home_sort_speedup,
    storage_writes,
    schedule_rpc_calls,
    widget_writes,
  },
  details: { errors },
}));
