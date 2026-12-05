# Environment

- Runtime: Pure Node.js (`>= 18`, ESM `.mjs`), zero external npm dependencies, offline.
- Official grading needs Node.js `>= 20`: the grader runs your code in a separate process under Node's permission model. On older Node the run is reported as an environment problem, not scored.
- Built-in Node.js modules (`node:zlib`, `node:crypto`, `node:buffer`, etc.) are allowed. `zlib.deflateRawSync`, `zlib.gzipSync` and `zlib.brotliCompressSync` are always available; do not assume `zlib.zstdCompressSync` exists without checking first.
- Platform: cross-platform (`environment: "any"` — macOS, Linux, Windows).
- Corpus and evaluation:
  - `npm run bench` measures the 13 public real exports in `corpus/public.json.br` (loaded by `lib/corpus.mjs`).
  - Official grading checks bit-exact lossless round-trips (public corpus, held-out corpus and adversarial edge cases), stateless decoding in an isolated child process, header handling, determinism and the time budget, then reports total `archive_bytes` over the **unseen held-out set of 13 real exports** from different tasks.
- Public checks:
  - `npm test` — header validation, adversarial edge cases and lossless round-trip of the public corpus
  - `npm run bench` — raw size, `archive_bytes`, compression ratio and encode/decode timings on the public corpus
