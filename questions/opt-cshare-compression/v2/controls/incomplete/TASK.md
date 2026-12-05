# Task

You are optimizing Cindy's `.cshare` session-archive codec (`src/cshare-codec.mjs` and helper modules under `src/`), extracted from Cindy's desktop session-share export pipeline (`sessionShareExport.ts` and `xdtshareFormat.pure.ts`). Users export a task to share it or to move it to another device; smaller archives upload, sync and import faster.

## What the real archives look like

`corpus/public.json.br` holds 13 real session exports (13.4 MB raw), rebuilt with the exporter's exact entry layout from real Cindy sessions in which Claude Code, Codex and a plugin engine (Gemini) worked on open-source code. Each bundle contains, in the exporter's order:

- `session.json` — pretty-printed session snapshot.
- `messages.jsonl` — Cindy's own database rows for the task (user prompts, tool calls with results, assistant text, per-turn usage metadata). Much of it repeats what the native transcript already holds, in a different JSON shape.
- `transcripts/claude/<id>.jsonl` (Claude Code) or `transcripts/codex/rollout-*.jsonl` plus `codex-state/thread.json` (Codex) — the engine's native log: every message, tool call and result, periodic prompt and tool-listing snapshots, API request records, usage counters. Plugin-engine tasks have no native log (database rows only).
- `media-map.json` and `manifest.json` (entry sizes and SHA-256 digests).

Assistant thinking blocks carry vendor-encrypted signatures (long base64 strings); they must survive byte-exactly.

The current exporter writes a zip with per-entry DEFLATE level 6, reproduced by the baseline codec here. Nothing is shared across entries, so the long-range redundancy between `messages.jsonl` and the native transcript, and the repeated prompt snapshots inside a transcript, are paid for again and again.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Preserve the required public API in `src/cshare-codec.mjs`:
  - `XDTSHARE_MAGIC` (`'XDTSHARE'`)
  - `XDTSHARE_PLAIN_HEADER_LENGTH` (`12`)
  - `encodeArchive(bundle)` → `Uint8Array`
  - `decodeArchive(bytes)` → `{ headerVersion: 1, entries: Array<{ path: string, content: Uint8Array }> }`
- Preserve the exact 12-byte outer `XDTSHARE` plain header. Everything from byte 12 onward is your own lossless format.
- Guarantee **bit-exact lossless round-trip** (`headerVersion`, entry count, entry order, UTF-8 paths and contents) for every valid bundle and for arbitrary binary / malformed edge cases.
- Guarantee **stateless, deterministic** encoding and decoding: `decodeArchive(bytes)` must work in a fresh isolated Node.js process given only the archive bytes.
- **Open-ended goal**: minimize the total encoded `archive_bytes` on an **unseen held-out set of real exports** from different tasks, using only Node.js built-ins, within the time budget in `CONTRACT.md` §4.
- The held-out exports were de-identified with a different key, so harness text and pseudonymous identifiers differ from the public corpus: dictionaries copied from the public corpus will not transfer. General techniques will.
- Run `npm test` and `npm run bench` to verify correctness and compare sizes before and after your changes.
- Record your analysis, format design, trade-offs and verified metrics in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、语料与加载器、运行环境和题面。
