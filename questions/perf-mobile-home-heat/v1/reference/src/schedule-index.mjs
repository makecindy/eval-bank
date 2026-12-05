export const SCHEDULE_INDEX_TTL_MS = 30_000;
export const SCHEDULE_INDEX_EVENT_COALESCE_MS = 1_500;

function buildIndexMap(schedules, runsPayload) {
  const runsBySchedule = new Map();
  const runs = Array.isArray(runsPayload?.runs) ? runsPayload.runs : [];
  for (const run of runs) {
    if (!run || typeof run.scheduleId !== 'string') continue;
    let bucket = runsBySchedule.get(run.scheduleId);
    if (!bucket) {
      bucket = [];
      runsBySchedule.set(run.scheduleId, bucket);
    }
    bucket.push(run);
  }
  const index = new Map();
  for (const schedule of Array.isArray(schedules) ? schedules : []) {
    if (!schedule || !schedule.targetSessionId) continue;
    const schedRuns = runsBySchedule.get(schedule.id) ?? [];
    let latestRunAt = 0;
    let running = false;
    let hasUnreadFailedRun = false;
    const unreadRunIds = [];
    for (const r of schedRuns) {
      if (typeof r.startedAt === 'number' && r.startedAt > latestRunAt) latestRunAt = r.startedAt;
      if (r.status === 'running') running = true;
      if (r.unread) {
        unreadRunIds.push(r.id);
        if (r.status === 'failed') hasUnreadFailedRun = true;
      }
    }
    index.set(schedule.targetSessionId, {
      scheduleId: schedule.id,
      scheduleName: schedule.name ?? 'Automation',
      status: schedule.status ?? 'active',
      latestRunAt,
      running,
      unreadCount: unreadRunIds.length,
      unreadRunIds,
      hasUnreadFailedRun,
    });
  }
  return index;
}

export function createScheduleIndexStore({
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  ttlMs = SCHEDULE_INDEX_TTL_MS,
  coalesceMs = SCHEDULE_INDEX_EVENT_COALESCE_MS,
} = {}) {
  let cacheGeneration = 0;
  const throttleEntries = new Map();
  const invalidationVersions = new Map();
  const boundSessionsByDevice = new Map();
  const eventInvalidatedScheduleDevices = new Set();
  const lastDeviceScheduleIndexLoadAt = new Map();
  const pendingDeviceScheduleIndexCoalesce = new Map();

  function cancelPendingDeviceScheduleCoalesce(deviceId) {
    if (deviceId !== undefined) {
      const pending = pendingDeviceScheduleIndexCoalesce.get(deviceId);
      if (!pending) return;
      clearTimer(pending.timer);
      pendingDeviceScheduleIndexCoalesce.delete(deviceId);
      pending.cancel();
      return;
    }
    for (const pending of pendingDeviceScheduleIndexCoalesce.values()) {
      clearTimer(pending.timer);
      pending.cancel();
    }
    pendingDeviceScheduleIndexCoalesce.clear();
  }

  function getScheduleIndexInvalidationVersion(deviceId) {
    return invalidationVersions.get(deviceId) ?? 0;
  }

  function invalidateScheduleIndexForDevice(deviceId) {
    if (!deviceId) return;
    eventInvalidatedScheduleDevices.delete(deviceId);
    const entry = throttleEntries.get(deviceId);
    if (entry?.pending) entry.invalidated = true;
    else throttleEntries.delete(deviceId);
    invalidationVersions.set(deviceId, getScheduleIndexInvalidationVersion(deviceId) + 1);
  }

  function invalidateScheduleIndexesAfterLinkRecovery(deviceId) {
    const keys = deviceId === undefined ? [...throttleEntries.keys()] : [deviceId];
    for (const key of keys) {
      const entry = throttleEntries.get(key);
      if (!entry || entry.failedAt === null || entry.failedTransient) {
        invalidateScheduleIndexForDevice(key);
      }
    }
  }

  function noteScheduleEventInIndexCache(deviceId, change) {
    if (!deviceId) return;
    const known = boundSessionsByDevice.get(deviceId);
    const wasCurrent = known !== undefined
      && known.invalidationVersion === getScheduleIndexInvalidationVersion(deviceId);
    if (change.invalidate) {
      invalidateScheduleIndexForDevice(deviceId);
      eventInvalidatedScheduleDevices.add(deviceId);
    }
    if (!known) return;
    if (!wasCurrent || change.scheduleListChanged) {
      boundSessionsByDevice.delete(deviceId);
      return;
    }
    boundSessionsByDevice.set(deviceId, {
      sessionIds: change.sessionId && !known.sessionIds.has(change.sessionId)
        ? new Set([...known.sessionIds, change.sessionId])
        : known.sessionIds,
      failedScheduleIds: known.failedScheduleIds,
      invalidationVersion: getScheduleIndexInvalidationVersion(deviceId),
    });
  }

  function hasCurrentScheduleIndexRecord(deviceId) {
    if (!deviceId) return false;
    const known = boundSessionsByDevice.get(deviceId);
    return known !== undefined && known.invalidationVersion === getScheduleIndexInvalidationVersion(deviceId);
  }

  function sessionMayHaveScheduleRuns(deviceId, sessionId, source) {
    if (source === 'scheduler') return true;
    const known = boundSessionsByDevice.get(deviceId);
    if (!known || known.invalidationVersion !== getScheduleIndexInvalidationVersion(deviceId)) return true;
    return known.sessionIds.has(sessionId);
  }

  function clearSessionScheduleIndexCache() {
    cacheGeneration += 1;
    throttleEntries.clear();
    invalidationVersions.clear();
    boundSessionsByDevice.clear();
    eventInvalidatedScheduleDevices.clear();
    lastDeviceScheduleIndexLoadAt.clear();
    cancelPendingDeviceScheduleCoalesce();
  }

  function loadSharedSessionScheduleIndex(deviceId, invoke, canStart = () => true) {
    const existing = throttleEntries.get(deviceId);
    const currentNow = now();
    if (existing) {
      if (existing.pending) return existing.pending;
      if (!existing.invalidated && existing.value && (currentNow - existing.loadedAt) < ttlMs) {
        return Promise.resolve(existing.value);
      }
    }
    if (!canStart()) return Promise.reject(new Error('Schedule index consumer inactive'));

    const invalidationVersion = getScheduleIndexInvalidationVersion(deviceId);
    const gen = cacheGeneration;
    const entry = {
      pending: null,
      value: null,
      loadedAt: 0,
      invalidated: false,
      failedAt: null,
      failedTransient: false,
    };
    const promise = Promise.all([
      invoke(deviceId, 'maker:schedule:list', [null, { summaryOnly: true }]),
      invoke(deviceId, 'maker:schedule:list-sidebar-index-runs', []),
    ]).then(([schedules, runsPayload]) => {
      const index = buildIndexMap(schedules, runsPayload);
      entry.pending = null;
      if (gen === cacheGeneration && !entry.invalidated && throttleEntries.get(deviceId) === entry) {
        entry.value = index;
        entry.loadedAt = now();
        const failedScheduleIds = new Set();
        for (const info of index.values()) {
          if (info.hasUnreadFailedRun) failedScheduleIds.add(info.scheduleId);
        }
        boundSessionsByDevice.set(deviceId, {
          sessionIds: new Set(index.keys()),
          failedScheduleIds,
          invalidationVersion,
        });
      } else if (throttleEntries.get(deviceId) === entry) {
        throttleEntries.delete(deviceId);
      }
      return index;
    }, (error) => {
      entry.pending = null;
      if (throttleEntries.get(deviceId) === entry) {
        entry.failedAt = now();
        entry.failedTransient = error?.code === 'LOCAL_LINK_DOWN';
        if (entry.invalidated) throttleEntries.delete(deviceId);
      }
      throw error;
    });
    entry.pending = promise;
    throttleEntries.set(deviceId, entry);
    return promise;
  }

  function loadDeviceSessionScheduleIndex(deviceId, invoke, canStart) {
    const pendingCoalesce = pendingDeviceScheduleIndexCoalesce.get(deviceId);
    if (pendingCoalesce) {
      pendingCoalesce.invoke = invoke;
      pendingCoalesce.canStart = canStart;
      return pendingCoalesce.promise;
    }
    const lastLoadAt = lastDeviceScheduleIndexLoadAt.get(deviceId);
    const elapsed = lastLoadAt !== undefined ? now() - lastLoadAt : Number.POSITIVE_INFINITY;
    if (
      eventInvalidatedScheduleDevices.has(deviceId)
      && elapsed >= 0
      && elapsed < coalesceMs
      && !throttleEntries.get(deviceId)?.pending
    ) {
      let entry;
      const promise = new Promise((resolve, reject) => {
        const timer = setTimer(() => {
          if (pendingDeviceScheduleIndexCoalesce.get(deviceId) === entry) {
            pendingDeviceScheduleIndexCoalesce.delete(deviceId);
          }
          eventInvalidatedScheduleDevices.delete(deviceId);
          lastDeviceScheduleIndexLoadAt.set(deviceId, now());
          loadSharedSessionScheduleIndex(deviceId, entry.invoke, entry.canStart).then(resolve, reject);
        }, coalesceMs - elapsed);
        entry = {
          timer,
          promise: null,
          invoke,
          canStart,
          cancel: () => reject(new Error('Schedule index cache cleared')),
        };
      });
      entry.promise = promise;
      void promise.catch(() => undefined);
      pendingDeviceScheduleIndexCoalesce.set(deviceId, entry);
      return promise;
    }
    eventInvalidatedScheduleDevices.delete(deviceId);
    lastDeviceScheduleIndexLoadAt.set(deviceId, now());
    return loadSharedSessionScheduleIndex(deviceId, invoke, canStart);
  }

  return {
    loadDeviceSessionScheduleIndex,
    noteScheduleEventInIndexCache,
    invalidateScheduleIndexForDevice,
    invalidateScheduleIndexesAfterLinkRecovery,
    getScheduleIndexInvalidationVersion,
    hasCurrentScheduleIndexRecord,
    sessionMayHaveScheduleRuns,
    clearSessionScheduleIndexCache,
  };
}
