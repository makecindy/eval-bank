# Codec & Container Contract

This contract defines the required API, outer wire header, lossless correctness invariants, statelessness requirements, and execution bounds for the `.cshare` archive codec. Everything after byte 12 of the encoded output is completely open-ended as long as all invariants below hold.

## 1. Public Module Interface (`src/cshare-codec.mjs`)

Must export:
- `XDTSHARE_MAGIC = 'XDTSHARE'`
- `XDTSHARE_PLAIN_HEADER_LENGTH = 12`
- `encodeArchive(bundle)`:
  - Input: `{ headerVersion?: 1, entries: Array<{ path: string, content: Uint8Array }> }` (`content` may be any `Uint8Array` or `Buffer`, including views with a non-zero `byteOffset`).
  - Output: `Uint8Array` (or `Buffer`, which is a `Uint8Array` subclass) starting with the exact 12-byte `XDTSHARE` plain header.
  - Must not mutate the caller's `bundle`, `entries` array, or `entry.content` byte buffers.
  - Must be deterministic: encoding the same bundle twice must produce identical archive bytes.
- `decodeArchive(bytes)`:
  - Input: `Uint8Array` (or `Buffer`), including views with a non-zero `byteOffset`.
  - Output: `{ headerVersion: 1, entries: Array<{ path: string, content: Uint8Array }> }`.
  - Must reject malformed or unsupported outer headers (length < 12, invalid magic, `headerVersion !== 1`, `cipher !== 0`) by throwing an `Error`.

## 2. Outer `XDTSHARE` Plain Header (Fixed 12 Bytes)

| Offset | Length | Field | Required Value |
| --- | --- | --- | --- |
| `0` | `8` | `magic` | ASCII `"XDTSHARE"` (`58 44 54 53 48 41 52 45`) |
| `8` | `1` | `headerVersion` | `1` (`u8`) |
| `9` | `1` | `cipher` | `0` (`u8`, plaintext unencrypted archive) |
| `10` | `2` | `reserved` | `0x00, 0x00` |
| `12` | `...` | `payload` | Candidate-defined self-contained lossless archive format |

## 3. Bit-Exact Lossless Correctness Invariants

For every valid input bundle, `decodeArchive(encodeArchive(bundle))` MUST preserve:
1. `headerVersion === 1`
2. Exact entry count (`decoded.entries.length === bundle.entries.length`)
3. Exact entry order (`decoded.entries[i].path === bundle.entries[i].path`)
4. Exact bytes of every entry (`Buffer.compare(decoded.entries[i].content, bundle.entries[i].content) === 0`)

This MUST hold not only for realistic `.cshare` bundles, but also for arbitrary and adversarial inputs:
- Empty archives (`entries: []`)
- Zero-byte files (`content.byteLength === 0`, including `.json`, `.jsonl`, `.png`)
- Arbitrary binary payloads containing all 256 byte values (`0x00..0xFF`), including binary files named `.json` or `.jsonl`
- UTF-8 CJK and emoji characters in both `path` and `content`
- Exact line-ending and formatting preservation (`\r\n` vs `\n` vs no trailing newline, pretty-printed vs compact JSON, duplicate keys, control characters)
- Malformed non-JSON files named `.jsonl` or `.json`, and non-PNG data named `.png`
- High-entropy incompressible random buffers
- Duplicate entry paths (both with identical contents and with distinct contents) in their original order

## 4. Stateless Isolated Decode & Runtime Bounds

- **Stateless decode**: The encoded `Uint8Array` MUST be completely self-contained. Grading writes encoded archives to disk and invokes `decodeArchive` inside a fresh child Node.js process with an isolated working directory and `TMPDIR`—in-memory caches, module globals, or filesystem side-channels cannot be used to pass data from encode to decode.
- **No external dependencies**: Only standard Node.js >= 18 built-in modules (`node:zlib`, `node:crypto`, `node:buffer`, etc.) are allowed. Do not require external npm packages or native binaries. Note that `deflateRawSync`, `gzipSync`, and `brotliCompressSync` are available across all Node.js >= 18 runtimes; do not assume `zstdCompressSync` exists without feature detection and fallback.
- **Time budget (held-out total: 13 bundles, about 12 MB raw)**, measured on the grading machine. It reflects the product budget of exporting about 1 MB of session data in roughly 2 seconds and importing it in roughly 1 second:
  - Total `encodeArchive` time: `<= 24,000 ms`
  - Total `decodeArchive` time: `<= 12,000 ms`

## 5. Corpus Provenance and De-identification

Both the public and the held-out corpus are real exports rebuilt from the exporter's layout (`scripts/build-real-cshare-corpus.py` in the question bank) and de-identified (`scripts/scrub-real-cshare-corpus.py`) before publication:

- Harness-injected instruction text (system and developer prompts, tool, skill and agent listings, injected session and environment context) is replaced line by line with surrogate text of the same shape: same length, whitespace, punctuation and script, seeded by a keyed hash of the whole line, so identical lines stay identical within a corpus. Every non-empty line of an injected block is replaced, short ones included; a short value that stands alone (under 16 characters, such as a JSON Schema type, an enum value or a tool name) is kept so the record structure stays real. Model output, tool calls and results and task prompts are real.
- Local paths, the OS user name, e-mail addresses and account identifiers are rewritten to neutral values of the same shape; the time zone is set to UTC.
- The public and held-out corpora use different keys, and come from different tasks.

The corpus is the measured workload; it is not something to special-case. Decoding must not depend on any data outside the archive bytes.
