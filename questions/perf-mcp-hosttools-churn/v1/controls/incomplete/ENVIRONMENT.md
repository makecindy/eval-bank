# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Platform: Cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Heap measurement: `npm run bench` runs Node with `--expose-gc` so heap allocation per call (`KB/call`) is measured cleanly via `process.memoryUsage().heapUsed` deltas.
- Public checks:
  - `npm test` — functional and concurrency-isolation smoke tests
  - `npm run bench` — representative 300-call schema rebuild count, 200-call heap allocation per call, and throughput benchmark
