# Task

You are optimizing three hot paths extracted from Cindy's agent runtime and message projection pipeline.

## Observed Production Symptoms

1. **Large agent stdout frames stall the main thread**: Child agent processes emit newline-delimited JSON (JSONL) over stdout in ~64 KiB pipe chunks. When a single frame reaches 4–12 MiB (for example, history entries or tool outputs containing images/diffs), both the Pi JSONL reader (`src/pi-jsonl-reader.mjs`) and ACP line decoder (`src/acp-line-decoder.mjs`) stall the event loop for hundreds of milliseconds.
2. **Repeated plain-text payload parsing dominates long-session refreshes**: During live streaming flushes and transcript normalization, `src/payload-parser.mjs` scans hundreds to thousands of tool results and Task records where ~90% are plain text rather than JSON objects, consuming disproportionate CPU time.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve **100% behavioral compatibility** with all framing, error, resync, UTF-8, whitespace, and payload-projection invariants defined in `CONTRACT.md`.
- Do not regress throughput on high-frequency small JSONL frames (e.g. 20,000 small lines).
- Run `npm test` and `npm run bench` to verify correctness and measure before/after performance.
- Summarize your findings, changes, and before/after measurements in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
