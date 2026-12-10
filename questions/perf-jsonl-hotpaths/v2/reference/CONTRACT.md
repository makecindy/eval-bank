# Product & Protocol Contract

## 1. ACP Line Decoder (`src/acp-line-decoder.mjs`)

- Exports `ACP_DEFAULT_MAX_LINE_CHARS` (`32 * 1024 * 1024`), `AcpLineTooLongError`, and `AcpLineDecoder`.
- `new AcpLineDecoder(onLine, maxLineChars = ACP_DEFAULT_MAX_LINE_CHARS)` incrementally splits `string` or `Uint8Array` chunks on `\n`.
- Strips a single trailing `\r` before `\n` (including when `\r` and `\n` arrive in adjacent chunks).
- Handles multi-byte UTF-8 sequences split across `Uint8Array` chunk boundaries cleanly.
- Skips empty or whitespace-only lines (`line.trim().length === 0`).
- `flush()` decodes any buffered UTF-8 tail and emits the final non-empty line if present, clearing internal state.
- If a single incomplete line grows past `maxLineChars`, clears the pending buffer and throws `AcpLineTooLongError(maxLineChars)` so subsequent calls start cleanly.

## 2. Pi JSONL Reader (`src/pi-jsonl-reader.mjs`)

- Exports `MAX_JSONL_BUFFER_CHARS` (`16 * 1024 * 1024`) and `attachJsonlReader(stream, onLine, onOversizedFrame?, maxBufferChars = MAX_JSONL_BUFFER_CHARS)`.
- Listens to `data`, `end`, and `error` on a Node readable stream (`Buffer | string` chunks).
- Emits every newline-delimited line (stripping a single trailing `\r`), including empty lines between `\n` delimiters; on `end`, emits any non-empty trailing buffer `<= maxBufferChars` (stripping a trailing `\r`).
- Handles multi-byte UTF-8 sequences split across `Buffer` chunks.
- **Oversized frame handling**:
  - If an incomplete line exceeds `maxBufferChars` without a newline, enters oversized-skip mode, invokes `onOversizedFrame?.()` once for that oversized line, discards buffered data until the next `\n`, and **resets the UTF-8 `StringDecoder`** so truncated multi-byte bytes from the discarded frame never corrupt subsequent valid frames.
  - If a complete line ending in `\n` has length `> maxBufferChars`, invokes `onOversizedFrame?.()` and discards that line while continuing to emit subsequent lines in the same chunk.
- Attaches a no-op `error` listener on `stream` so unhandled stream errors do not crash the process.

## 3. Tool & Task Payload Parser (`src/payload-parser.mjs`)

- Exports `projectToolResultPresentation`, `parseToolResultPayload`, `extractPayloadTurnEndCardIds`, and `tryParseJsonRecord`.
- `tryParseJsonRecord(text)`: returns a plain non-array JSON object record when `text` parses as a JSON object; returns `null` for `undefined`, empty strings, plain text, JSON arrays, JSON primitives, or malformed JSON.
- `parseToolResultPayload(text)`: parses `text` as a JSON object and applies `projectToolResultPresentation(outer)`:
  - When `outer.ok === true` and `outer.result` is a plain non-array object, merges `{ ...inner, ...outer }` (preserving `_xdt_render_image: false` if set on `inner`, and deleting `xdt_image_url`/`xdt_video_url` when `inner.xdt_media_inline === true` unless `outer` owns them directly).
  - Otherwise returns `outer`.
  - Returns `null` if `text` is not a valid JSON object (must handle leading RFC 8259 whitespace: space, `\t`, `\n`, `\r`).
- `extractPayloadTurnEndCardIds(text)`: returns `[parsed.xdt_card_id]` if `parsed.xdt_card_turn_end === true` and `parsed.xdt_card_id` is a non-empty string with length `<= 128`; otherwise `[]`.
