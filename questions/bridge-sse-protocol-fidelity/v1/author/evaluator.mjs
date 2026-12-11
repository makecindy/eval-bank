/**
 * Author-side protocol fidelity evaluator for `bridge-sse-protocol-fidelity@v1`.
 * Verifies a baseline non-regression gate plus 12 interacting protocol invariants.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { takeResultChannel } from './result-channel.mjs';

const channel = takeResultChannel();
const subSrcDir = path.resolve(process.argv[2]);

const ALL_ITEM_KEYS = [
  'multibyte_utf8_and_crlf_split',
  'sse_comments_done_and_eof_flush',
  'typeless_error_frame_handling',
  'interleaved_text_split_for_tool_call',
  'uninterruptible_tool_and_thinking_deferral',
  'duplicate_item_added_and_args_tail_backfill',
  'lazy_non_whitespace_block_opening',
  'thinking_signature_and_redacted_fallback',
  'request_reasoning_provenance_and_order',
  'usage_no_double_count_and_model_pin',
  'truncated_stream_and_error_termination',
  'incomplete_max_tokens_and_json_parity',
];

function zeroItems() {
  return Object.fromEntries(ALL_ITEM_KEYS.map((k) => [k, false]));
}

function makeFailure(reason) {
  return {
    status: 'graded',
    items: zeroItems(),
    details: { submissionCrash: reason },
  };
}

channel.installCrashGuard(makeFailure);
channel.markSubmissionStart();

let mod;
try {
  mod = await import(pathToFileURL(path.join(subSrcDir, 'index.mjs')).href);
} catch (err) {
  channel.emit(makeFailure(`Failed to load src/index.mjs: ${String(err?.stack || err)}`));
  process.exit(0);
}

const { SseFramer, mapUsage, translateAnthropicRequest, SseTranslator } = mod ?? {};
if (
  typeof SseFramer !== 'function' ||
  typeof mapUsage !== 'function' ||
  typeof translateAnthropicRequest !== 'function' ||
  typeof SseTranslator !== 'function'
) {
  channel.emit(
    makeFailure('src/index.mjs must export SseFramer, mapUsage, translateAnthropicRequest, and SseTranslator'),
  );
  process.exit(0);
}

/**
 * Validates Anthropic's strict single-open-block & monotonic block-index invariants,
 * and reconstructs ordered finalized content blocks.
 */
function collectStrictBlocks(events) {
  let openIndex = null;
  let nextExpectedIndex = 0;
  let sawStart = false;
  let sawStop = false;
  let sawError = false;
  const blocks = [];

  for (const ev of events) {
    assert.ok(ev && typeof ev.event === 'string' && ev.data && typeof ev.data === 'object', 'invalid event shape');
    if (ev.event === 'message_start') {
      assert.equal(sawStart, false, 'duplicate message_start');
      sawStart = true;
    } else if (ev.event === 'content_block_start') {
      assert.equal(openIndex, null, `overlapping open block: tried to open ${ev.data.index} while ${openIndex} is open`);
      assert.equal(ev.data.index, nextExpectedIndex, `non-monotonic block index: got ${ev.data.index}, expected ${nextExpectedIndex}`);
      openIndex = ev.data.index;
      nextExpectedIndex += 1;
      const cb = ev.data.content_block;
      blocks.push({
        index: openIndex,
        type: cb.type,
        text: cb.type === 'text' ? cb.text ?? '' : undefined,
        thinking: cb.type === 'thinking' ? cb.thinking ?? '' : undefined,
        signature: undefined,
        data: cb.type === 'redacted_thinking' ? cb.data : undefined,
        id: cb.type === 'tool_use' ? cb.id : undefined,
        name: cb.type === 'tool_use' ? cb.name : undefined,
        args: cb.type === 'tool_use' ? '' : undefined,
      });
    } else if (ev.event === 'content_block_delta') {
      assert.notEqual(openIndex, null, 'delta emitted with no open block');
      assert.equal(ev.data.index, openIndex, `delta index ${ev.data.index} != open block ${openIndex}`);
      const b = blocks[blocks.length - 1];
      const d = ev.data.delta;
      if (d.type === 'text_delta') b.text += d.text;
      else if (d.type === 'thinking_delta') b.thinking += d.thinking;
      else if (d.type === 'signature_delta') b.signature = (b.signature ?? '') + d.signature;
      else if (d.type === 'input_json_delta') b.args += d.partial_json;
    } else if (ev.event === 'content_block_stop') {
      assert.equal(ev.data.index, openIndex, `stop index ${ev.data.index} != open block ${openIndex}`);
      openIndex = null;
    } else if (ev.event === 'message_delta') {
      assert.equal(openIndex, null, 'message_delta emitted while a block is still open');
    } else if (ev.event === 'message_stop') {
      assert.equal(openIndex, null, 'message_stop emitted while a block is still open');
      assert.equal(sawStop, false, 'duplicate message_stop');
      sawStop = true;
    } else if (ev.event === 'error') {
      assert.equal(openIndex, null, 'error emitted while a block is still open');
      assert.equal(sawError, false, 'duplicate error');
      sawError = true;
    }
  }
  assert.equal(openIndex, null, `unclosed block ${openIndex} at end of stream`);
  return { blocks, sawStart, sawStop, sawError };
}

function runCheck(fn) {
  try {
    fn();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

// ── Baseline non-regression hard gate ────────────────────────────────────────
const baselineGate = runCheck(() => {
  const f = new SseFramer();
  const raw =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"r_base","model":"gpt-5"}}\n\n' +
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"hi"}\n\n' +
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r_base","status":"completed","usage":{"input_tokens":12,"output_tokens":3}}}\n\n';
  const frames = [...f.feed(Buffer.from(raw, 'utf8')), ...f.flush()];
  assert.equal(frames.length, 5);
  const tr = new SseTranslator('gpt-5');
  const evs = [];
  for (const fr of frames) evs.push(...tr.push(fr.json));
  evs.push(...tr.finish());
  const { blocks, sawStop } = collectStrictBlocks(evs);
  assert.equal(sawStop, true);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
  assert.equal(blocks[0].text, 'hi');

  const req = translateAnthropicRequest({
    model: 'gpt-5',
    max_tokens: 512,
    system: 'sys',
    messages: [{ role: 'user', content: 'ping' }],
    tools: [{ name: 't1', description: 'd', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'auto' },
  });
  assert.equal(req.instructions, 'sys');
  assert.equal(req.max_output_tokens, 512);
  assert.equal(req.input[0].role, 'user');
  assert.equal(req.tools[0].name, 't1');
  assert.equal(mapUsage({ input_tokens: 12, output_tokens: 3 }).output_tokens, 3);
});

if (!baselineGate.ok) {
  channel.emit({
    status: 'graded',
    items: zeroItems(),
    details: { baselineNonRegressionFailed: baselineGate.error },
  });
  process.exit(0);
}

// ── 12 Protocol Invariant Checks ─────────────────────────────────────────────
const checks = {
  // 1. Multibyte UTF-8 split at 1-byte boundaries + CRLF / CR / split-CRLF + multi-line data:
  multibyte_utf8_and_crlf_split() {
    const sample = '你好🚀Cindy—测试';
    const raw =
      `event: response.output_text.delta\r\n` +
      `data: {"type":"response.output_text.delta",\r\n` +
      `data: "output_index":0,"delta":"${sample}"}\r\n\r\n` +
      `event: custom\r` +
      `data:  {"keepLeadSpace":true}\r\r`;
    const bytes = Buffer.from(raw, 'utf8');
    const framer = new SseFramer();
    const frames = [];
    // Feed 1 byte at a time so every multibyte UTF-8 char and every \r\n is split across chunks!
    for (let i = 0; i < bytes.length; i += 1) {
      frames.push(...framer.feed(bytes.subarray(i, i + 1)));
    }
    frames.push(...framer.flush());
    assert.equal(frames.length, 2);
    assert.equal(frames[0].event, 'response.output_text.delta');
    assert.equal(frames[0].parseError, false);
    assert.equal(frames[0].json.delta, sample);
    assert.ok(frames[0].data.includes('\n'), 'multi-line data must be joined with LF');
    // Second frame had TWO spaces after `data:` -> strip only ONE leading space
    assert.equal(frames[1].data.startsWith(' '), true, 'must strip at most one leading space after colon');
    assert.equal(frames[1].json.keepLeadSpace, true);
  },

  // 2. Comments, [DONE], malformed JSON resilience, and trailing-less EOF flush
  sse_comments_done_and_eof_flush() {
    const raw =
      `: heartbeat 1\n\n` +
      `data: [DONE]\n\n` +
      `event: broken\ndata: {not valid json\n\n` +
      `event: arr\ndata: [1,2,3]\n\n` +
      `: trailing comment\n` +
      `event: final\ndata: {"type":"response.completed","ok":true}`; // NO trailing newline!
    const framer = new SseFramer();
    const frames = [...framer.feed(Buffer.from(raw, 'utf8')), ...framer.flush()];
    assert.equal(frames.length, 3, `expected 3 frames (skipping comment & [DONE]), got ${frames.length}`);
    assert.equal(frames[0].event, 'broken');
    assert.equal(frames[0].parseError, true);
    assert.equal(frames[0].json, null);
    assert.equal(frames[1].event, 'arr');
    assert.equal(frames[1].parseError, true);
    assert.equal(frames[1].json, null);
    assert.equal(frames[2].event, 'final');
    assert.equal(frames[2].parseError, false);
    assert.equal(frames[2].json.ok, true);
  },

  // 3. Typeless OpenAI error frame (`event: error` + `data: {"error":{...}}`)
  typeless_error_frame_handling() {
    const framer = new SseFramer();
    const raw =
      `event: response.created\ndata: {"type":"response.created","response":{"id":"r_err","model":"gpt-5"}}\n\n` +
      `event: error\ndata: {"error":{"code":"context_length_exceeded","message":"prompt too long"}}\n\n`;
    const frames = [...framer.feed(Buffer.from(raw, 'utf8')), ...framer.flush()];
    assert.equal(frames.length, 2);
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [];
    for (const f of frames) evs.push(...tr.push(f.json));
    evs.push(...tr.finish());
    const { sawError, sawStop } = collectStrictBlocks(evs);
    assert.equal(sawError, true, 'must emit Anthropic error event on typeless error frame');
    assert.equal(sawStop, false, 'must not emit message_stop after error');
    const errEv = evs.find((e) => e.event === 'error');
    assert.equal(errEv.data.error.message, '[context_length_exceeded] prompt too long');
  },

  // 4. Interleaved message + function_call (xAI pattern) splits text block cleanly without overlap
  interleaved_text_split_for_tool_call() {
    const tr = new SseTranslator('xai/grok-4');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_xai', model: 'grok-4' } }),
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 0, delta: 'Checking ' }),
      // Upstream opens function_call WITHOUT closing message item 0!
      ...tr.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_a', name: 'read_file' } }),
      ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"path":"a.js"}' }),
      // Even while function_call is open, item 0 sends more text -> must defer until tool closes!
      ...tr.push({ type: 'response.output_text.delta', output_index: 0, delta: 'done.' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_a', name: 'read_file', arguments: '{"path":"a.js"}' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message' } }),
      ...tr.push({ type: 'response.completed', response: { id: 'r_xai', status: 'completed', usage: { input_tokens: 10, output_tokens: 10 } } }),
      ...tr.finish(),
    ];
    const { blocks, sawStop } = collectStrictBlocks(evs);
    assert.equal(sawStop, true);
    assert.equal(blocks.length, 3, `expected [text, tool_use, text], got ${blocks.map((b) => b.type).join(',')}`);
    assert.equal(blocks[0].type, 'text');
    assert.equal(blocks[0].text, 'Checking ');
    assert.equal(blocks[1].type, 'tool_use');
    assert.equal(blocks[1].id, 'call_a');
    assert.equal(blocks[1].args, '{"path":"a.js"}');
    assert.equal(blocks[2].type, 'text');
    assert.equal(blocks[2].text, 'done.');
  },

  // 5. Parallel uninterruptible tool_use + thinking deferral with queued unlock scan
  uninterruptible_tool_and_thinking_deferral() {
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_par', model: 'gpt-5' } }),
      // fc1 opens
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'c1', name: 'f1' } }),
      ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"k":' }),
      // While fc1 is open, fc2 AND msg AND fc2.done arrive interleaved!
      ...tr.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'c2', name: 'f2' } }),
      ...tr.push({ type: 'response.output_item.added', output_index: 2, item: { type: 'message' } }),
      ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"x":2}' }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 2, delta: 'All set' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'c2', name: 'f2', arguments: '{"x":2}' } }),
      // Notice: msg(2) sits AHEAD of fc2.done(1) in deferred queue!
      // Now finish fc1 -> drainDeferred must open fc2, scan past msg(2) to run fc2 args & fc2.done, THEN run msg(2)!
      ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '1}' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'c1', name: 'f1', arguments: '{"k":1}' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 2, item: { type: 'message' } }),
      ...tr.push({ type: 'response.completed', response: { id: 'r_par', status: 'completed', usage: { input_tokens: 10, output_tokens: 10 } } }),
      ...tr.finish(),
    ];
    const { blocks } = collectStrictBlocks(evs);
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].type, 'tool_use');
    assert.equal(blocks[0].id, 'c1');
    assert.equal(blocks[0].args, '{"k":1}');
    assert.equal(blocks[1].type, 'tool_use');
    assert.equal(blocks[1].id, 'c2');
    assert.equal(blocks[1].args, '{"x":2}');
    assert.equal(blocks[2].type, 'text');
    assert.equal(blocks[2].text, 'All set');
    // Confirm msg(2) was already flushed when fc1 closed (not stranded until response.completed)
    const msgIdx = evs.findIndex((e) => e.event === 'content_block_delta' && e.data.delta.type === 'text_delta');
    const mdIdx = evs.findIndex((e) => e.event === 'message_delta');
    assert.ok(msgIdx > 0 && msgIdx < mdIdx);

    // Truncated stream with interleaved deferred tool calls must drain each deferred block's
    // deltas and done in full before opening the next deferred block (never drop args deltas).
    const trTrunc = new SseTranslator('chatgpt/gpt-5');
    const truncEvs = [
      ...trTrunc.push({ type: 'response.created', response: { id: 'r_par_trunc', model: 'gpt-5' } }),
      ...trTrunc.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 't0', name: 'f0' } }),
      ...trTrunc.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"a":1' }),
      // Interleaved deferred events while t0 stays open (stream truncates before t0 finishes!)
      ...trTrunc.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 't1', name: 'f1' } }),
      ...trTrunc.push({ type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 't2', name: 'f2' } }),
      ...trTrunc.push({ type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"x":2}' }),
      ...trTrunc.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 't1', name: 'f1', arguments: '{"x":2}' } }),
      ...trTrunc.finish(),
    ];
    const truncCol = collectStrictBlocks(truncEvs);
    assert.equal(truncCol.sawError, true, 'truncated interleaved stream must emit error');
    assert.equal(truncCol.sawStop, false, 'truncated interleaved stream must not emit message_stop');
    assert.equal(truncCol.blocks.length, 3);
    assert.equal(truncCol.blocks[0].id, 't0');
    assert.equal(truncCol.blocks[0].args, '{"a":1');
    assert.equal(truncCol.blocks[1].id, 't1');
    assert.equal(truncCol.blocks[1].args, '{"x":2}', 'forced deferred drain must preserve t1 input_json_delta before opening t2');
    assert.equal(truncCol.blocks[2].id, 't2');
  },

  // 6. Duplicate output_item.added idempotency + function_call arguments tail backfill
  duplicate_item_added_and_args_tail_backfill() {
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_dup', model: 'gpt-5' } }),
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_dup', name: 'search' } }),
      // Duplicate added for same output_index must be ignored
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_dup', name: 'search' } }),
      // Only prefix of arguments arrives via delta; tail arrives only on output_item.done
      ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":"hel' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_dup', name: 'search', arguments: '{"q":"hello world"}' } }),
      // Second tool with ZERO arg deltas — entire arguments string delivered only at done!
      ...tr.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', call_id: 'call_nodelta', name: 'ping' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'function_call', call_id: 'call_nodelta', name: 'ping', arguments: '{"ok":true}' } }),
      ...tr.push({ type: 'response.completed', response: { id: 'r_dup', status: 'completed', usage: { input_tokens: 5, output_tokens: 5 } } }),
      ...tr.finish(),
    ];
    const { blocks } = collectStrictBlocks(evs);
    assert.equal(blocks.length, 2, 'duplicate added must not create a second tool_use block');
    assert.equal(blocks[0].id, 'call_dup');
    assert.equal(blocks[0].args, '{"q":"hello world"}');
    assert.equal(blocks[1].id, 'call_nodelta');
    assert.equal(blocks[1].args, '{"ok":true}');
  },

  // 7. Lazy non-whitespace opening (no empty/whitespace blocks + whitespace reasoning claims ordering lock)
  lazy_non_whitespace_block_opening() {
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_ws', model: 'gpt-5' } }),
      // Item 0: pure-whitespace message -> must NOT emit any text block!
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 0, delta: '  \n\t ' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message' } }),
      // Item 1: reasoning starts with whitespace delta, claiming uninterruptible slot BEFORE item 2!
      ...tr.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'reasoning', id: 'rs_ws' } }),
      ...tr.push({ type: 'response.reasoning_summary_text.delta', output_index: 1, delta: '  ' }),
      // Item 2 arrives while item 1 only had whitespace summary -> MUST defer behind item 1!
      ...tr.push({ type: 'response.output_item.added', output_index: 2, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 2, delta: '  ' }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 2, delta: 'Real answer' }),
      // Item 1 finishes with encrypted_content -> becomes redacted_thinking BEFORE item 2!
      ...tr.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'reasoning', id: 'rs_ws', encrypted_content: 'ENC_WS' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 2, item: { type: 'message' } }),
      ...tr.push({ type: 'response.completed', response: { id: 'r_ws', status: 'completed', usage: { input_tokens: 5, output_tokens: 5 } } }),
      ...tr.finish(),
    ];
    const { blocks } = collectStrictBlocks(evs);
    assert.equal(blocks.length, 2, `pure-whitespace msg must be dropped; got ${blocks.map((b) => b.type).join(',')}`);
    assert.equal(blocks[0].type, 'redacted_thinking', 'reasoning with whitespace summary must stay ordered before item 2');
    assert.equal(blocks[0].data, 'chatgpt/#id=rs_ws#ENC_WS');
    assert.equal(blocks[1].type, 'text');
    // Leading whitespace buffered before "Real answer" must be preserved when block opens!
    assert.equal(blocks[1].text, '  Real answer');
  },

  // 8. Thinking signature encoding (`${prefix}#id=${id}#${enc}`), redacted fallback, and empty reasoning drop
  thinking_signature_and_redacted_fallback() {
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_th', model: 'gpt-5' } }),
      // 0: visible thinking + id + encrypted_content
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1' } }),
      ...tr.push({ type: 'response.reasoning_summary_text.delta', output_index: 0, delta: 'Plan A' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', encrypted_content: 'BLOB1' } }),
      // 1: redacted thinking (no summary, no id)
      ...tr.push({ type: 'response.output_item.added', output_index: 1, item: { type: 'reasoning' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 1, item: { type: 'reasoning', encrypted_content: 'BLOB2' } }),
      // 2: empty reasoning (no summary, no encrypted_content) -> emit nothing
      ...tr.push({ type: 'response.output_item.added', output_index: 2, item: { type: 'reasoning' } }),
      ...tr.push({ type: 'response.output_item.done', output_index: 2, item: { type: 'reasoning' } }),
      // 3: final text
      ...tr.push({ type: 'response.output_item.added', output_index: 3, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 3, delta: 'Done' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 3, item: { type: 'message' } }),
      ...tr.push({ type: 'response.completed', response: { id: 'r_th', status: 'completed', usage: { input_tokens: 1, output_tokens: 1 } } }),
      ...tr.finish(),
    ];
    const { blocks } = collectStrictBlocks(evs);
    assert.equal(blocks.length, 3);
    assert.equal(blocks[0].type, 'thinking');
    assert.equal(blocks[0].thinking, 'Plan A');
    assert.equal(blocks[0].signature, 'chatgpt/#id=rs_1#BLOB1');
    assert.equal(blocks[1].type, 'redacted_thinking');
    assert.equal(blocks[1].data, 'chatgpt/BLOB2');
    assert.equal(blocks[2].type, 'text');
    assert.equal(blocks[2].text, 'Done');
  },

  // 9. Request translation: developer role, strict block order flush, multimodal tool_result, reasoning provenance filtering
  request_reasoning_provenance_and_order() {
    const req = {
      model: 'gpt-5',
      max_tokens: 2048,
      system: [{ type: 'text', text: 'Part 1' }, { type: 'text', text: 'Part 2' }],
      messages: [
        { role: 'system', content: 'Dev note' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'Mine', signature: 'chatgpt/#id=rs_42#ENC_OK' },
            { type: 'thinking', thinking: 'Foreign', signature: 'xai/#id=rs_9#ENC_BAD' },
            { type: 'thinking', thinking: 'Unsigned' },
            { type: 'redacted_thinking', data: 'chatgpt/ENC_RED' },
            { type: 'redacted_thinking', data: 'anthropic/ENC_OTHER' },
            { type: 'text', text: 'Before tool' },
            { type: 'tool_use', id: 'call_1', name: 'inspect', input: { k: 1 } },
            { type: 'text', text: 'After tool' },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'call_1',
              content: [
                { type: 'text', text: 'img follows' },
                { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'QUJD' } },
              ],
            },
            { type: 'text', text: 'Continue' },
          ],
        },
      ],
      tool_choice: { type: 'tool', name: 'inspect' },
    };

    const res = translateAnthropicRequest(req, { providerPrefix: 'chatgpt/' });
    assert.equal(res.instructions, 'Part 1\n\nPart 2');
    assert.deepEqual(res.tool_choice, { type: 'function', name: 'inspect' });
    assert.equal(res.input[0].role, 'developer');
    // Verify exact order: developer msg, reasoning(rs_42), redacted reasoning, text("Before tool"), function_call, text("After tool"), function_call_output, user text("Continue")
    const types = res.input.map((x) => x.type);
    assert.deepEqual(types, [
      'message',
      'reasoning',
      'reasoning',
      'message',
      'function_call',
      'message',
      'function_call_output',
      'message',
    ]);
    assert.equal(res.input[1].id, 'rs_42');
    assert.equal(res.input[1].encrypted_content, 'ENC_OK');
    assert.equal(res.input[1].summary[0].text, 'Mine');
    assert.equal('id' in res.input[2], false);
    assert.equal(res.input[2].encrypted_content, 'ENC_RED');
    assert.deepEqual(res.input[2].summary, []);
    assert.equal(res.input[3].content[0].text, 'Before tool');
    assert.equal(res.input[5].content[0].text, 'After tool');
    assert.ok(Array.isArray(res.input[6].output));
    assert.equal(res.input[6].output[1].image_url, 'data:image/png;base64,QUJD');

    // dropReasoning=true must drop even matching-prefix reasoning blocks
    const dropped = translateAnthropicRequest(req, { providerPrefix: 'chatgpt/', dropReasoning: true });
    assert.equal(dropped.input.some((x) => x.type === 'reasoning'), false);
  },

  // 10. Usage cache subtraction (no double counting) + serviceTier + pinned wire model
  usage_no_double_count_and_model_pin() {
    const u1 = mapUsage({
      input_tokens: 10000,
      output_tokens: 450,
      input_tokens_details: { cached_tokens: 6000, cache_write_tokens: 1500 },
    });
    assert.deepEqual(u1, {
      input_tokens: 2500,
      output_tokens: 450,
      cache_read_input_tokens: 6000,
      cache_creation_input_tokens: 1500,
    });
    // Clamp at 0 when cached + write > input_tokens
    const u2 = mapUsage({ input_tokens: 100, output_tokens: 10, input_tokens_details: { cached_tokens: 150 } });
    assert.equal(u2.input_tokens, 0);

    const tr = new SseTranslator('chatgpt/gpt-5.5', 'priority');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_pin', model: 'gpt-5.5-2026-10-01' } }),
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 0, delta: 'ok' }),
      ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'message' } }),
      ...tr.push({
        type: 'response.completed',
        response: {
          id: 'r_pin',
          status: 'completed',
          usage: { input_tokens: 1000, output_tokens: 50, input_tokens_details: { cached_tokens: 700, cache_write_tokens: 100 } },
        },
      }),
      ...tr.finish(),
    ];
    const ms = evs.find((e) => e.event === 'message_start');
    const md = evs.find((e) => e.event === 'message_delta');
    assert.equal(ms.data.message.model, 'chatgpt/gpt-5.5', 'pinned wire model must not be overwritten by upstream echo');
    assert.equal(ms.data.message.usage.service_tier, 'priority');
    assert.equal(md.data.usage.input_tokens, 200);
    assert.equal(md.data.usage.cache_read_input_tokens, 700);
    assert.equal(md.data.usage.cache_creation_input_tokens, 100);
    assert.equal(md.data.usage.service_tier, 'priority');
  },

  // 11. Truncated stream finish() & mid-stream response.failed close open blocks, emit error, never message_stop, idempotent
  truncated_stream_and_error_termination() {
    const tr = new SseTranslator('chatgpt/gpt-5');
    const evs = [
      ...tr.push({ type: 'response.created', response: { id: 'r_trunc', model: 'gpt-5' } }),
      ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'message' } }),
      ...tr.push({ type: 'response.output_text.delta', output_index: 0, delta: 'Partial...' }),
      // Stream dies before response.completed!
      ...tr.finish(),
      // Further calls after termination must be strict no-ops
      ...tr.finish(),
      ...tr.fail('duplicate'),
      ...tr.push({ type: 'response.completed', response: { id: 'r_trunc', status: 'completed' } }),
    ];
    const { blocks, sawError, sawStop } = collectStrictBlocks(evs);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].text, 'Partial...');
    assert.equal(sawError, true, 'truncated stream must emit error event');
    assert.equal(sawStop, false, 'truncated stream must NEVER synthesize message_stop');
    assert.equal(evs.some((e) => e.event === 'message_delta'), false);
    assert.equal(evs.filter((e) => e.event === 'error').length, 1);
  },

  // 12. response.incomplete(max_output_tokens) -> max_tokens, pushJson parity, and concurrent instance isolation
  incomplete_max_tokens_and_json_parity() {
    const respObj = {
      id: 'resp_json_1',
      model: 'gpt-5.5-raw',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [
        { type: 'reasoning', id: 'rs_j', summary: [{ type: 'summary_text', text: 'Think' }], encrypted_content: 'EJ' },
        { type: 'message', content: [{ type: 'output_text', text: 'Cut off' }] },
        { type: 'function_call', call_id: 'call_j', name: 'tool_j', arguments: '{"a":1}' },
      ],
      usage: { input_tokens: 500, output_tokens: 128, input_tokens_details: { cached_tokens: 300, cache_write_tokens: 50 } },
    };

    // Two concurrent translators with different namespaces & tiers must not interfere
    const trA = new SseTranslator('chatgpt/gpt-5.5', 'flex');
    const trB = new SseTranslator('xai/grok-4', 'default');
    const evsA = trA.pushJson(respObj);
    const evsB = trB.pushJson({ ...respObj, status: 'completed', incomplete_details: undefined });

    const colA = collectStrictBlocks(evsA);
    const colB = collectStrictBlocks(evsB);
    assert.equal(colA.sawStop, true);
    assert.equal(colB.sawStop, true);
    assert.equal(colA.blocks.length, 3);
    assert.equal(colA.blocks[0].signature, 'chatgpt/#id=rs_j#EJ');
    assert.equal(colB.blocks[0].signature, 'xai/#id=rs_j#EJ');
    assert.equal(colA.blocks[1].text, 'Cut off');
    assert.equal(colA.blocks[2].args, '{"a":1}');

    const mdA = evsA.find((e) => e.event === 'message_delta');
    const mdB = evsB.find((e) => e.event === 'message_delta');
    assert.equal(mdA.data.delta.stop_reason, 'max_tokens', 'max_output_tokens must override tool_use stop_reason');
    assert.equal(mdB.data.delta.stop_reason, 'tool_use');
    assert.equal(mdA.data.usage.input_tokens, 150);
    assert.equal(mdA.data.usage.service_tier, 'flex');
    assert.equal(mdB.data.usage.service_tier, 'default');

    // Non-terminal or invalid JSON must emit error, not message_stop
    const trBad = new SseTranslator('chatgpt/gpt-5');
    const badEvs = trBad.pushJson({ id: 'r_bad', status: 'in_progress' });
    assert.equal(badEvs.some((e) => e.event === 'error'), true);
    assert.equal(badEvs.some((e) => e.event === 'message_stop'), false);
  },
};

const items = {};
const failures = {};
for (const key of ALL_ITEM_KEYS) {
  const res = runCheck(checks[key]);
  items[key] = res.ok;
  if (!res.ok) failures[key] = res.error;
}

channel.emit({
  status: 'graded',
  items,
  details: {
    passedCount: Object.values(items).filter(Boolean).length,
    totalCount: ALL_ITEM_KEYS.length,
    failures,
  },
});
