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
- **Performance limits (held-out corpus total across 3 bundles)**:
  - Total `encodeArchive` time: `<= 12,000 ms` (12 seconds)
  - Total `decodeArchive` time: `<= 5,000 ms` (5 seconds)
