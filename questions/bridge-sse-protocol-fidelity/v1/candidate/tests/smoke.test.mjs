import test from 'node:test';
import assert from 'node:assert/strict';
import { SseFramer, mapUsage, translateAnthropicRequest, SseTranslator } from '../src/index.mjs';

test('basic happy-path SSE framing and text translation', () => {
  const framer = new SseFramer();
  const payload =
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"gpt-5"}}\n\n' +
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"type":"message"}}\n\n' +
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","output_index":0,"delta":"Hello"}\n\n' +
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"type":"message"}}\n\n' +
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","usage":{"input_tokens":10,"output_tokens":5}}}\n\n';

  const frames = [...framer.feed(Buffer.from(payload, 'utf8')), ...framer.flush()];
  assert.equal(frames.length, 5);

  const tr = new SseTranslator('gpt-5');
  const events = [];
  for (const f of frames) {
    if (f.json) events.push(...tr.push(f.json));
  }
  events.push(...tr.finish());

  assert.equal(events[0].event, 'message_start');
  assert.equal(events[events.length - 1].event, 'message_stop');
  const delta = events.find((e) => e.event === 'content_block_delta');
  assert.equal(delta.data.delta.text, 'Hello');
});

test('basic happy-path tool_use stream and request translation', () => {
  const req = translateAnthropicRequest({
    model: 'gpt-5',
    max_tokens: 1024,
    system: 'Be concise.',
    messages: [{ role: 'user', content: 'List files' }],
    tools: [{ name: 'ls', description: 'list', input_schema: { type: 'object', properties: {} } }],
    tool_choice: { type: 'auto' },
  });
  assert.equal(req.instructions, 'Be concise.');
  assert.equal(req.tools[0].type, 'function');
  assert.equal(req.tool_choice, 'auto');

  const tr = new SseTranslator('gpt-5');
  const events = [
    ...tr.push({ type: 'response.created', response: { id: 'r2', model: 'gpt-5' } }),
    ...tr.push({ type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'ls' } }),
    ...tr.push({ type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' }),
    ...tr.push({ type: 'response.output_item.done', output_index: 0, item: { type: 'function_call', call_id: 'call_1', name: 'ls', arguments: '{}' } }),
    ...tr.push({ type: 'response.completed', response: { id: 'r2', status: 'completed', usage: { input_tokens: 20, output_tokens: 8 } } }),
    ...tr.finish(),
  ];
  const md = events.find((e) => e.event === 'message_delta');
  assert.equal(md.data.delta.stop_reason, 'tool_use');
  assert.equal(mapUsage({ input_tokens: 20, output_tokens: 8 }).output_tokens, 8);
});
