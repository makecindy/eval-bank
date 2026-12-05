# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Allowed built-in imports in `src/`: `node:zlib`, `node:crypto`, `node:buffer`, `node:util`, `node:string_decoder`, `node:assert` (plus relative imports within `src/`). No filesystem, network, child-process, or shared-memory APIs.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: Wire byte totals (`total_wire_bytes`) are strictly deterministic integers across runs on identical traces.
- Public checks:
  - `npm test` — functional correctness, edge-case JSON parity, process isolation, cold reconnect, host eviction, and concurrent stale-base tests
  - `npm run bench` — deterministic 240-RPC two-process benchmark across all 4 Cindy channels reporting `total_wire_bytes`, upstream/downstream split, per-channel breakdown, and compression ratio vs raw JSON
