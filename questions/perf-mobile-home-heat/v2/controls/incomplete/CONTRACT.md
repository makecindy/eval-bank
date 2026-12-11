# Product & Runtime Contract

## 1. Mobile Home Presentation (`src/mobile-home.mjs`)

- Exports `MOBILE_HOME_ALL_DEVICES` (`'all'`), `buildDeviceIdentity`, `resolveCanonicalDeviceId`, `compareSessionsByStatusThenActivityDesc`, and `buildMobileHomePresentation`.
- Device identity canonicalization:
  - Known device IDs (trimmed non-empty `device.deviceId` from `devices`) remain unchanged.
  - Unknown (stale) session `deviceLinkDeviceId` values whose `deviceLinkDeviceName` uniquely matches exactly one current device (and has no conflicting stale device IDs sharing the same name) are claimed to that device's canonical `deviceId`.
  - Placeholder names (`'unknown'`, `'no'`, case-insensitive) never participate in name-based claiming.
  - Canonicalization sets `canonicalDeviceId` without ever mutating `deviceLinkDeviceId`.
- Filtering & sorting parity:
  - Filters by `selectedDeviceId` (normalized against available device filters), `statusFilter` (`'active' | 'archived' | 'waiting' | 'automation' | 'all'`), and case-insensitive `searchQuery`.
  - Sorts matched sessions by status rank (`active` < `archived` < others) and then descending by `lastActivityAt ?? userSendAt ?? updatedAt ?? createdAt`.
  - Output (`items`, `pinned`, `chats`, `projects`, `deviceFilters`, `overview`, `selectedDeviceId`) must match baseline semantics exactly for all inputs.

## 2. Remote Resource Cache (`src/remote-resource-cache.mjs`)

- Exports `CACHE_STORAGE_PREFIX` (`'cindy.remoteResources.v1.'`), `MAX_DISK_CHARS` (`256 * 1024`), `remoteResourceReadKey`, and `createRemoteResourceCache({ storage })`.
- Returned cache API: `readRemoteResourceSnapshot`, `cacheRemoteResourceHome`, `cacheRemoteResourceItems`, `markRemoteResourceRead`, `isRemoteResourceUnread`, `clearRemoteResourceCache`, `subscribeRemoteResourceCache`, `remoteResourceCacheRevision`.
- Concurrency & coalescing invariants:
  - Concurrent updates for the same `userId` must apply every mutation in submission order and never drop the latest mutation.
  - Queued mutations waiting behind an in-flight hydration or disk write should coalesce into a single trailing persist instead of issuing one `storage.setItem` per call.
  - Unchanged snapshots (when `unsaved` is not set for that `userId`) stay completely silent: no `storage.setItem` and no subscriber emission.
  - If `storage.setItem` rejects, that `userId` is marked unsaved so the next update retries disk persistence even if snapshot contents are unchanged.
  - `clearRemoteResourceCache()` advances the internal epoch, clears memory, emits, awaits in-flight writes, and deletes all `CACHE_STORAGE_PREFIX` keys; stale pre-clear writes must never resurrect data in memory or storage.
  - Persisted JSON is bounded to `MAX_DISK_CHARS`.

## 3. Device Schedule Index (`src/schedule-index.mjs`)

- Exports `SCHEDULE_INDEX_TTL_MS` (`30_000`), `SCHEDULE_INDEX_EVENT_COALESCE_MS` (`1_500`), and `createScheduleIndexStore({ now?, setTimer?, clearTimer?, ttlMs?, coalesceMs? })`.
- Returned store API: `loadDeviceSessionScheduleIndex`, `noteScheduleEventInIndexCache`, `invalidateScheduleIndexForDevice`, `invalidateScheduleIndexesAfterLinkRecovery`, `getScheduleIndexInvalidationVersion`, `hasCurrentScheduleIndexRecord`, `sessionMayHaveScheduleRuns`, `clearSessionScheduleIndexCache`.
- Freshness & coalescing invariants:
  - Uses injected `now`, `setTimer`, `clearTimer` exclusively (no un-injected global wall-clock/timer assumptions).
  - First load for a device is always immediate.
  - Within `ttlMs` without invalidation, cached results are returned without issuing RPCs; concurrent in-flight loads for the same device share one request.
  - Rapid live-event invalidations (`noteScheduleEventInIndexCache(deviceId, { invalidate: true, ... })` followed by `loadDeviceSessionScheduleIndex`) within `coalesceMs` (`1500ms`) of the previous load coalesce per device into a single trailing refresh, sharing one Promise across callers and using the latest `invoke` and `canStart`.
  - **Bypass boundaries**: direct manual refresh (`invalidateScheduleIndexForDevice(deviceId)`) and link recovery (`invalidateScheduleIndexesAfterLinkRecovery(deviceId?)`) clear the event-coalesce marker so the following load executes immediately without waiting for `coalesceMs`.
  - `clearSessionScheduleIndexCache()` cancels any pending coalesce timers, settles (rejects) any pending coalesced load promises, and resets all state.

## 4. Foreground Task Activity (`src/foreground-task-activity.mjs`)

- Exports `FOREGROUND_ACTIVITY_MIN_WRITE_INTERVAL_MS` (`2_500`), `TASK_ACTIVITY_SNAPSHOT`, `receiveHostTaskActivity`, and `startForegroundTaskActivity(source, options)`.
- `options` accepts `{ active, labels, staleDetail, url, write, now?, setTimer?, clearTimer?, minWriteIntervalMs? }`.
- Uses injected `now`, `setTimer`, `clearTimer` exclusively.
- Aggregates verified host reports across online desktop peers (`darwin`, `win32`, `linux`), ranking `attention` > `completed`/`error` > `running`, rejecting out-of-order older revisions, and suppressing identical serialized payloads.
- Trailing throttle & urgency invariants:
  - Rapid same-status non-urgent updates (e.g. `running -> running`) within `minWriteIntervalMs` (`2500ms`) of the last write coalesce onto one trailing write emitting the latest state.
  - Urgent transitions — initial write, ending (`state === null`), `attention`, and any status transition (`nextStatus !== lastWrittenStatus`) — cancel any pending coalesce timer and write **immediately**.
  - If the aggregated state returns to the previously written snapshot before a pending coalesce timer fires, the pending timer is cleared and no redundant write occurs.
  - `recheck()` clears any pending timer and resets `previous` / `lastWrittenStatus` before re-reading peers; `dispose()` clears any pending timer and unsubscribes.
