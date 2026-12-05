# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Official grading needs Node.js `>= 20`: the grader runs your code in a separate process under Node's permission model. On older Node the run is reported as an environment problem, not scored.
- Allowed built-in imports in `src/`: `node:zlib`, `node:crypto`, `node:buffer`, `node:util`, `node:string_decoder`, `node:assert` (plus relative imports within `src/`). No filesystem, network, child-process, or shared-memory APIs.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Determinism: Wire byte totals (`total_wire_bytes`) are strictly deterministic integers across runs on identical traces.
- Public checks:
  - `npm test` — functional correctness, edge-case JSON parity, process isolation, cold reconnect, host eviction, and concurrent stale-base tests
  - `npm run bench` — deterministic two-process replay of the public real recording (162 reads, 10 channels) reporting `total_wire_bytes`, upstream/downstream split, per-channel breakdown, reduction vs raw JSON and the product's own measured wire bytes for the same reads
- Data: `corpus/public-trace.json.br` (brotli-compressed JSON, loaded by `lib/trace-loader.mjs`). The held-out recording used for the score is not shipped.
