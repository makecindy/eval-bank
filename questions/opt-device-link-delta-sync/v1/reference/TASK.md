# Task

You are optimizing Cindy's cross-device `device-link` RPC delta synchronization and cold-cache reconciliation protocol (`src/sync-protocol.mjs`), extracted from production desktop-to-mobile remote sessions (`packages/device-link/src/{invokeDelta,invokeTransfer,historyViewDelta,sessionMessageReuse}.ts`).

## Observed Production Bottlenecks

In a typical mobile-over-cellular session polling 4 read-heavy RPC channels across ~240 reads (~20 MiB of raw JSON), the current baseline protocol burns over **2.0 MiB** of metered wire traffic (upstream + downstream combined) due to compounding architectural limits:

1. **Channel silo**: `invokeDelta` is enabled ONLY on `local-db:sessions:list`; structured catalogs (`maker:provider:list`, ~45 KiB/poll) and schedule indices (`maker:schedule:list-sidebar-index-runs`, ~28 KiB/poll) resend full gzipped JSON on every single poll even when only quota numbers or 1–3 run entries changed.
2. **Coarse row-level diff & abort cliffs**: `invokeDelta` stops at `MAX_DEPTH = 2` (replacing entire session rows whenever a single field changes), aborts to a full snapshot whenever the uncompressed JSON patch exceeds `MAX_DELTA_RATIO = 0.5` (triggered during bulk device/tag refreshes where >55% of rows change 1 field), and resets to a full snapshot every `MAX_UNVERIFIED_DELTAS = 8` incremental reads.
3. **Expensive streaming appends & suffix churn in `local-db:messages:view`**: `historyViewDelta` only deduplicates completely identical items; appending 100–400 characters of streaming assistant text/thinking forces the entire multi-kilobyte message item to be re-sent on every poll, while page-wide `revisionSuffix` updates touch every `work` item.
4. **Bloated cold-cache manifests & weak cold reconciliation**: After mobile background-kill & cold reconnect (or host volatile-base eviction), `SessionMessageReuse` uploads up to 256 `[id, 64-hex-sha256]` pairs (~15–25 KiB upstream per read) only for `messages:view` and resends full gzipped snapshots for the other channels.
5. **Single/brittle base tracking & generic compression**: Concurrent in-flight reads with a slightly stale base fall back to full snapshots, and JSON patches carry heavy structural/key overhead without leveraging the already-synchronized base state.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` carefully before making changes.
- Preserve **100% exact JSON parity (`assert.deepStrictEqual`)** on every RPC read across all channels, pagination queries, streaming updates, arbitrary edge-case JSON shapes, mobile cold reconnects, host volatile-base evictions, and concurrent in-flight stale-base reads.
- Respect **strict two-process isolation**: Host and Client run in completely separate Node.js child processes communicating **only** via `Uint8Array` wire frames. No shared memory, filesystem, network, or side channels are permitted.
- Respect **cache & persistence bounds**: `exportPersistentState()` must return a `Uint8Array` within `maxPersistentBytes` (default `2 MiB`), and every RPC must complete in at most `PROTOCOL_MAX_ROUNDS = 4` rounds.
- **Open-ended optimization goal**: Design any clean, general, deterministic two-party sync protocol inside `src/` to drive `total_wire_bytes` (sum of **all** upstream `requestBytes` and downstream `responseBytes` across **all** rounds and **all** RPCs) as low as possible — both on public benchmarks and on unseen held-out workloads with different seeds, payloads, vocabularies, and reconnect timings.
- Run `npm test` and `npm run bench` to verify exact parity and measure your wire-byte reduction.
- Record your analysis, protocol design, trade-offs, and verified benchmark results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
