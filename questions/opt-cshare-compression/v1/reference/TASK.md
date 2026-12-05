# Task

You are optimizing Cindy's `.cshare` session-archive lossless compression codec (`src/cshare-codec.mjs` and helper modules under `src/`), extracted from Cindy's desktop session-share export pipeline (`sessionShareExport.ts` and `xdtshareFormat.pure.ts`).

## Observed Production Symptoms

Cindy exports AI coding sessions—including single-agent sessions, Claude fork chains, media attachments, and Orca multi-worker team archives—into `.cshare` files using per-entry raw DEFLATE (level 6) with no cross-file solid compression, no content deduplication, and no structural preprocessing. As a result, realistic 10–14 MiB session exports still occupy multiple megabytes when shared or migrated across devices, despite containing massive structural and semantic redundancy across:
- Pretty-printed JSON metadata (`manifest.json`, `session.json`, `media-map.json`)
- Database `messages.jsonl` and native vendor transcripts (`transcripts/claude/*.jsonl`, `transcripts/codex/rollout.jsonl`)
- Structured JSONL telemetry, timestamps, IDs, and numeric usage counters
- Fork chains (`fork-0.jsonl`, `fork-1.jsonl`, `fork-2.jsonl`) and Orca worker subdirectories (`orca/workers/0..3/`)
- Evolving file snapshots and duplicated binary media attachments (`media/*.png`)

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve the required public API in `src/cshare-codec.mjs`:
  - `XDTSHARE_MAGIC` (`'XDTSHARE'`)
  - `XDTSHARE_PLAIN_HEADER_LENGTH` (`12`)
  - `encodeArchive(bundle)` → `Uint8Array`
  - `decodeArchive(bytes)` → `{ headerVersion: 1, entries: Array<{ path: string, content: Uint8Array }> }`
- Preserve the exact 12-byte outer `XDTSHARE` plain header (`"XDTSHARE"` ASCII 8B + `headerVersion=1` u8 + `cipher=0` u8 + 2 zero reserved bytes). Everything from byte 12 onward is your open-ended lossless container and compression format.
- Guarantee **100% bit-exact lossless round-trip** (`headerVersion`, entry count, exact entry order, exact UTF-8 paths, and byte-exact contents) across all valid `.cshare` bundles and arbitrary binary/edge-case payloads.
- Guarantee **stateless, deterministic** encoding and decoding: `decodeArchive(bytes)` must reconstruct every entry in a fresh isolated Node.js process given only the encoded archive bytes.
- **Open-ended optimization goal**: Minimize total encoded `archive_bytes` on the **unseen held-out evaluation suite** (which uses different seeds, project domains, file names, code identifiers, vocabulary, UUID spaces, timestamps, and media—hardcoded dictionaries will not generalize), while staying within Node.js built-ins (zero external npm packages) and the held-out runtime limits (`encode <= 12s`, `decode <= 5s`).
- Run `npm test` and `npm run bench` to verify correctness and compare public corpus sizes before and after your changes.
- Record your analysis, format design, trade-offs, and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、语料生成器、运行环境和题面。
