# Task

You are optimizing four performance hotspots extracted from Cindy's mobile Home screen and live-activity pipeline that caused sustained device overheating, high CPU usage, disk write amplification, and ActivityKit/WidgetKit wake storms.

## Observed Production Symptoms

1. **Mobile Home presentation churns CPU and GC on every refresh (`src/mobile-home.mjs`)**: `buildMobileHomePresentation` re-maps every session into device identity inputs, clones every session object even when `canonicalDeviceId` is already canonical, performs repeated `.filter()` / `O(D × N)` passes, and runs uncached locale/sort-key computations inside `O(N log N)` sorting.
2. **Concurrent remote-resource cache writes cause AsyncStorage write amplification (`src/remote-resource-cache.mjs`)**: `update()` chains every concurrent mutation into a serial `Promise` chain, causing each mutation in a burst to re-normalize, re-serialize up to 256 KiB, and invoke `storage.setItem` independently instead of coalescing queued mutations per `userId`.
3. **Live schedule event bursts penetrate the 30s schedule-index TTL (`src/schedule-index.mjs`)**: Every `maker:schedule:event` invalidates the per-device cache so rapid event bursts immediately trigger repeated full `maker:schedule:list` + `maker:schedule:list-sidebar-index-runs` RPC pairs, even when events arrive milliseconds apart.
4. **Foreground task activity wakes WidgetKit/ActivityKit on every `running -> running` tick (`src/foreground-task-activity.mjs`)**: Rapid same-status progress updates from multiple desktop hosts immediately flush native widget writes instead of trailing-throttling same-status bursts while preserving immediate delivery for urgent transitions.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral compatibility** with every ordering, canonicalization, concurrency, epoch cancellation, manual-refresh/link-recovery bypass, and urgent-transition invariant defined in `CONTRACT.md`.
- Run `npm test` and `npm run bench` to verify correctness and measure before/after performance.
- Summarize your findings, changes, and before/after measurements in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
