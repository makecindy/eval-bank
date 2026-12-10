# Task

You are optimizing Cindy's cross-device `device-link` RPC sync protocol (`src/sync-protocol.mjs`), extracted from the desktop-to-mobile remote session path (`packages/device-link/src/{invokeDelta,invokeTransfer,historyViewDelta,sessionMessageReuse}.ts`). When a user follows a task from the phone, every read below crosses a metered, often cellular, link; fewer bytes mean faster pages and less data used.

## What the real workload looks like

`corpus/public-trace.json.br` is a recorded phone session, not a generated one. It was captured by running Cindy's own transfer-baseline scenario (real `DeviceLinkClient`, real relay, real Desktop `local-db:*` handlers on a migrated SQLite database, real phone history-view controller and recovery core) with the host database filled from 13 real, de-identified Cindy tasks in which Claude Code, Codex and a plugin engine worked on open-source code. Live turns stream real prose and real tool calls with their real results.

It holds 162 reads (~3.4 MB of complete JSON) on 10 channels, in the order the host received them:

- `local-db:messages:view` (56 reads, most of the bytes): the history page the phone renders, re-read after every streamed step of a live turn, after reconnects, and as read-ahead for the five most recent tasks.
- `local-db:messages:work-details`, `local-db:sessions:list`, `local-db:sessions:get` and several small status reads (`maker:list-active`, `maker:input:get-projection`, `maker:goal:get-status`, `maker:get-pending-interactions`, `local-db:messages:view-intent`, `sidebar-settings:get-project-aliases`).
- Lifecycle events: a new host and phone process between scenario runs (`cold_reconnect`), a new phone process on the same host (`client_restart`), and reads that were in flight together (`concurrent_rpc`).

The baseline in `src/` follows today's product strategy at the payload level: it only diffs `local-db:sessions:list` (depth 2), only reuses whole identical history items, gzips everything else independently, and keeps no history across process restarts. On the public recording it sends 1,022,246 B. For reference, the product itself put 1,081,479 B on the WebSocket for the same reads, a number that also includes its message envelopes and transport framing, which this question does not count.

For orientation: compressing each connection's reads in order with Brotli-11, with full shared history inside the connection and nothing kept across restarts, takes 178,329 B on the public recording; compressing the entire recording across restarts with persistent shared history (Brotli-11) takes 73,519 B on the public recording. Using persisted state and structural delta reconciliation across restarts can approach that floor.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` carefully before making changes.
- Preserve **100% exact JSON parity (`assert.deepStrictEqual`)** on every read, including reads after restarts and concurrent reads built on a stale base.
- Respect **strict two-process isolation**: Host and Client run in separate Node.js child processes and communicate **only** through `Uint8Array` wire frames.
- Respect **cache & persistence bounds**: `exportPersistentState()` must return at most `maxPersistentBytes` (default `2 MiB`), and every RPC must finish within `PROTOCOL_MAX_ROUNDS = 4` rounds.
- **Open-ended goal**: drive `total_wire_bytes` (all upstream and downstream bytes of all rounds of all RPCs) as low as possible on an **unseen held-out recording** made the same way from 13 different real tasks, de-identified with a different key.
- Run `npm test` and `npm run bench` to verify parity and measure your reduction.
- Record your analysis, protocol design, trade-offs and verified results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、语料与加载器、运行环境和题面。
