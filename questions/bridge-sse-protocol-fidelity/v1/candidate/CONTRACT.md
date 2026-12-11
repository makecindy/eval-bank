# Contract: `bridge-sse-protocol-fidelity`

All public symbols must be exported from `src/index.mjs` (and their respective modules under `src/`):

- `SseFramer` (`src/sse-framer.mjs`)
- `mapUsage` (`src/usage.mjs`)
- `translateAnthropicRequest` (`src/translate-request.mjs`)
- `SseTranslator` (`src/translate-sse.mjs`)

---

## 1. `SseFramer` (`src/sse-framer.mjs`)

Stateful WHATWG-compliant SSE byte-stream framer:

```js
const framer = new SseFramer();
const eventsA = framer.feed(chunk); // chunk: Uint8Array | Buffer | string
const eventsB = framer.flush();     // flush any pending buffered event at EOF
```

Each emitted item has the shape:
```js
{
  event: string | null,     // trimmed event name from `event:` line, or null if omitted
  data: string,             // raw `\n`-joined `data:` payload lines
  json: object | null,      // parsed JSON object when data is valid JSON object, else null
  parseError: boolean,      // true iff data is non-empty, not "[DONE]", and JSON.parse fails or is non-object
}
```

### Exact Rules
1. **UTF-8 & Line Endings**: Must decode `Uint8Array` chunks incrementally (`TextDecoder('utf-8', { fatal: false })` with `{ stream: true }`) so multibyte UTF-8 sequences split across arbitrary 1-byte boundaries decode losslessly. Must recognize `\r\n`, `\n`, and bare `\r` line endings (including `\r` at the end of one chunk followed by `\n` at the start of the next chunk as a single line break).
2. **Field Parsing**:
   - Lines starting with `:` are SSE comments/heartbeats and must be ignored.
   - For `field:value`, strip at most ONE leading ASCII space (`0x20`) after `:` (preserve additional leading spaces).
   - Multiple `data:` lines within one event are concatenated with `'\n'`.
   - Blank line dispatches the current event if at least one `data:` line was seen (even if empty? Only dispatch if `hasData` is true, and ignore `data === '[DONE]'` — do NOT emit an event for `[DONE]`). Reset `event` and `dataLines` after dispatch.
3. **EOF Flush**: `flush()` flushes any remaining decoder bytes and dispatches a pending buffered event even if the stream ended without a trailing blank line (still skipping `[DONE]` and empty comment-only buffers).
4. **Malformed JSON**: If `data` is not `[DONE]` and `JSON.parse(data)` throws (or parses to a non-object / `null` / array), emit `{ event, data, json: null, parseError: true }` without throwing and without corrupting subsequent events.

---

## 2. `mapUsage(responsesUsage)` (`src/usage.mjs`)

Maps OpenAI Responses `usage` to Anthropic Messages `usage`:

```js
mapUsage(responsesUsage) -> {
  input_tokens: number,
  output_tokens: number,
  cache_read_input_tokens: number,
  cache_creation_input_tokens: number,
}
```

### Exact Rules
- Extract finite numeric values (defaulting missing/non-finite fields to `0`):
  - `inputTotal = u.input_tokens`
  - `cached = u.input_tokens_details?.cached_tokens`
  - `cacheWrite = u.input_tokens_details?.cache_write_tokens`
  - `output = u.output_tokens`
- Anthropic `input_tokens` **excludes** both cached reads and cache writes, whereas Responses `input_tokens` **includes** them:
  - `input_tokens = Math.max(0, inputTotal - cached - cacheWrite)`
  - `output_tokens = output`
  - `cache_read_input_tokens = cached`
  - `cache_creation_input_tokens = cacheWrite`

---

## 3. `translateAnthropicRequest(req, opts)` (`src/translate-request.mjs`)

Translates an Anthropic Messages request object into an OpenAI Responses API request object.

```js
translateAnthropicRequest(req, opts = {}) -> responsesReq
// opts: { model?: string, providerPrefix?: string, dropReasoning?: boolean }
```

### Exact Rules
1. **`model` & `max_output_tokens` & defaults**:
   - `model`: `opts.model ?? req.model`
   - `max_output_tokens`: `req.max_tokens` (if provided)
   - `store: false`, `include: ['reasoning.encrypted_content']`
2. **`system` → `instructions`**:
   - If `req.system` is a string, `instructions = req.system`.
   - If `req.system` is an array of `{ type: 'text', text }` blocks, join non-empty `text` strings with `'\n\n'`.
   - Omit `instructions` if absent/empty.
3. **`messages[]` → `input[]` (Strict Block Order Preservation)**:
   - Map `msg.role === 'system'` → `'developer'`; keep `'user'` and `'assistant'`.
   - If `msg.content` is a non-empty string: emit `{ type: 'message', role, content: [{ type: isAssistant ? 'output_text' : 'input_text', text: msg.content }] }`. (Empty string emits nothing.)
   - If `msg.content` is an array of blocks, accumulate consecutive `text` / `image` blocks into a pending content-part array and **flush** it into a `{ type: 'message', role, content }` item immediately before any standalone item (`tool_use`, `tool_result`, `thinking`, `redacted_thinking`) and at the end of the message:
     - `text`: `{ type: isAssistant ? 'output_text' : 'input_text', text: block.text ?? '' }`
     - `image`: `{ type: 'input_image', image_url }` where `source.type === 'url'` uses `source.url` and `source.type === 'base64'` uses `` `data:${source.media_type ?? 'image/png'};base64,${source.data}` ``.
     - `tool_use`: `{ type: 'function_call', name: block.name, arguments: JSON.stringify(block.input ?? {}), call_id: block.id }`
     - `tool_result`: `{ type: 'function_call_output', call_id: block.tool_use_id, output }` where string content stays string; array content with any `image` block converts to `[{ type: 'input_text', text } | { type: 'input_image', image_url }]`; array content with only text joins texts with `'\n'`; null/undefined becomes `''`.
4. **Reasoning Provenance Filtering & `#id=...#` Decoding**:
   - If `opts.dropReasoning` is truthy, drop all `thinking` and `redacted_thinking` blocks.
   - Let `prefix = opts.providerPrefix ?? ''`.
   - For `thinking`: replay ONLY if `prefix.length > 0`, `typeof block.signature === 'string'`, and `block.signature.startsWith(prefix)`. Otherwise drop the block completely (never synthesize summary-only or foreign reasoning!).
   - For `redacted_thinking`: replay ONLY if `prefix.length > 0`, `typeof block.data === 'string'`, and `block.data.startsWith(prefix)`. Otherwise drop.
   - Strip `prefix` to obtain `blob`. If `blob` starts with `#id=` and has a closing `#` at index `end > 4`, decode `id = blob.slice(4, end)` and `encrypted = blob.slice(end + 1)`; otherwise `id` is omitted and `encrypted = blob`.
   - Emit `{ type: 'reasoning', ...(id ? { id } : {}), summary: block.type === 'thinking' && block.thinking ? [{ type: 'summary_text', text: block.thinking }] : [], encrypted_content: encrypted }`.
5. **`tools` & `tool_choice`**:
   - If `req.tools` is present, map each `{ name, description, input_schema }` → `{ type: 'function', name, description, parameters: input_schema }`.
   - `tool_choice`: `auto` → `'auto'`, `any` → `'required'`, `none` → `'none'`, `{ type: 'tool', name }` → `{ type: 'function', name }`.

---

## 4. `SseTranslator` (`src/translate-sse.mjs`)

Stateful OpenAI Responses SSE / JSON → Anthropic Messages SSE translator.

```js
const tr = new SseTranslator(model, serviceTier, reasoningNamespace);
tr.push(eventObj)  -> Array<{ event: string, data: object }>
tr.pushJson(resp)  -> Array<{ event: string, data: object }>
tr.fail(message)   -> Array<{ event: string, data: object }>
tr.finish()        -> Array<{ event: string, data: object }>
```

### Exact Rules
1. **Model Pinning & Signature Prefix**:
   - If constructor `model` is non-empty, `message_start.message.model` MUST remain pinned to that exact `model` (never overwritten by `response.model` echoed from upstream). If constructor `model` is empty, adopt `response.model` from upstream.
   - `signaturePrefix`: if `reasoningNamespace !== undefined`, use `reasoningNamespace`; else if `model` contains `'/'` at index `slash > 0`, use `model.slice(0, slash + 1)` (e.g. `'chatgpt/'`); else `''`.
   - If `serviceTier !== undefined`, include `service_tier: serviceTier` in both `message_start.message.usage` and `message_delta.usage`.
2. **Single-Open-Block Invariant & Monotonic Block Indices**:
   - At most ONE Anthropic content block may be open at any time (`content_block_start` → zero or more `content_block_delta` → `content_block_stop`).
   - Block indices MUST be strictly monotonic starting at `0` (`0, 1, 2, ...`).
   - **`message` (text) blocks are interruptible**: if another item needs to emit while a `text` block is open, emit `content_block_stop` for the text block first. If subsequent `response.output_text.delta` arrives for that same `output_index` later, open a NEW `text` block at the next monotonic `blockIndex` to continue emitting text without data loss.
   - **`function_call` (`tool_use`) and `thinking` (reasoning) blocks are UNINTERRUPTIBLE**: while one is active (`openOutputIndex` points to it), any incoming deferrable event (`response.output_item.added`, `response.output_text.delta`, `response.reasoning_summary_text.delta`, `response.function_call_arguments.delta`, `response.output_item.done`) belonging to a *different* `output_index` MUST be pushed onto a `deferred` queue instead of closing the open block.
   - **Deferred Queue Draining**: after handling an event (e.g. when the open block closes), drain `deferred` in a loop: when no uninterruptible block is open, pop index `0` (FIFO); when an uninterruptible block IS open, scan `deferred` for the FIRST event belonging to `openOutputIndex` (so an already-buffered delta or `done` event for a newly opened queued block unlocks it immediately instead of stranding behind other items!). On terminal completion or failure, force-drain all remaining `deferred` events FIFO before closing open blocks.
3. **Lazy Non-Whitespace Block Opening**:
   - Do NOT emit `content_block_start` for `message` or `reasoning` on `response.output_item.added`.
   - For `message`: buffer leading whitespace deltas until the first delta that makes `pending.trim().length > 0`, then open the `text` block and emit the full buffered `pending` string as `text_delta`. If the message never receives non-whitespace text, NEVER open a `text` block.
   - For `reasoning`: on the FIRST `response.reasoning_summary_text.delta` (even if empty or whitespace-only!), close any open interruptible block and claim `openOutputIndex = outputIndex` (making it uninterruptible immediately so ordering against later items is preserved). Buffer leading whitespace until `pending.trim().length > 0`, then open the `thinking` block and emit `thinking_delta` with `pending`.
4. **Duplicate `output_item.added` & `function_call` Tail Backfill**:
   - If `response.output_item.added` arrives for an `output_index` already registered, ignore it (no state reset, no duplicate `tool_use`).
   - For `function_call`, track `argsSent` (total characters sent via `input_json_delta`). On `response.output_item.done`, if `typeof item.arguments === 'string' && item.arguments.length > argsSent`, emit a final `input_json_delta` with `item.arguments.slice(argsSent)` before `content_block_stop`.
5. **Reasoning `output_item.done` (Signature & `redacted_thinking`)**:
   - Encode `encrypted` when `item.encrypted_content` is a non-empty string:
     `${signaturePrefix}${item.id ? `#id=${item.id}#` : ''}${item.encrypted_content}`
   - If the `thinking` block was opened (had visible non-whitespace summary): emit `signature_delta` with `signature: encrypted` (if non-empty), then `content_block_stop`, and release `openOutputIndex`.
   - Else if `encrypted` is non-empty (no visible summary, or whitespace-only summary): close any other open interruptible block, allocate the next monotonic `blockIndex`, emit `content_block_start` with `{ type: 'redacted_thinking', data: encrypted }` followed immediately by `content_block_stop`, and release `openOutputIndex`.
   - Else (no summary and no `encrypted_content`): emit nothing and release `openOutputIndex`.
6. **Errors, Truncation, `stop_reason`, and `pushJson` Parity**:
   - **Typeless error frames**: if an event has no `type` string and has a non-null object `e.error`, treat it identically to `response.failed` / `error`.
   - **Error formatting**: extract `err = e.response?.error ?? e.error`, `baseMessage = err.message ?? 'upstream response failed'`, `code = err.code || err.type || ''`. Format message as `code && !baseMessage.includes(code) ? \`[${code}] ${baseMessage}\` : baseMessage`.
   - **Failure / Truncation termination**: `onFailed`, `fail(message)`, and `finish()` (when called before `response.completed`/`response.incomplete`) MUST force-drain `deferred`, close any open blocks, emit `{ event: 'error', data: { type: 'error', error: { type: 'api_error', message } } }`, mark the translator finished, and **NEVER** emit `message_delta` or `message_stop`. Once finished, further calls to `push`, `fail`, or `finish` MUST return `[]`.
   - **`stop_reason`**:
     - `response.incomplete` with `response.incomplete_details?.reason === 'max_output_tokens'` → `'max_tokens'`.
     - Otherwise `'tool_use'` if any `function_call` / `tool_use` block was emitted, else `'end_turn'`.
   - **`pushJson(resp)`**:
     - Non-object / empty object → `fail(...)`.
     - `resp.status === 'failed' || resp.error` → route through `response.failed`.
     - `resp.status !== 'completed' && resp.status !== 'incomplete'` → `fail(...)`.
     - Otherwise synthesize the equivalent `response.created`, `output_item.added`, deltas (`output_text`, `reasoning_summary_text`, `function_call_arguments`), `output_item.done`, and `response.completed`/`response.incomplete` events through `this.push(...)`.
   - **Instance Isolation**: zero shared mutable module state across multiple `SseTranslator` or `SseFramer` instances.
