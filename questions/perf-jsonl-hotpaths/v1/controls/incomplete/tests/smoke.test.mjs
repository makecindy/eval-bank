import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { AcpLineDecoder, AcpLineTooLongError } from '../src/acp-line-decoder.mjs';
import { attachJsonlReader } from '../src/pi-jsonl-reader.mjs';
import {
  extractPayloadTurnEndCardIds,
  parseToolResultPayload,
  tryParseJsonRecord,
} from '../src/payload-parser.mjs';

test('AcpLineDecoder frames lines and handles CRLF and limit errors', () => {
  const lines = [];
  const decoder = new AcpLineDecoder((line) => lines.push(line), 32);
  decoder.push(Buffer.from('{"a":1}\r\n\n{"b":2}'));
  decoder.flush();
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}']);
  assert.throws(() => decoder.push('x'.repeat(40)), AcpLineTooLongError);
});

test('attachJsonlReader frames chunked UTF-8 and resyncs oversized lines', () => {
  const stream = new EventEmitter();
  const lines = [];
  let oversized = 0;
  attachJsonlReader(stream, (l) => lines.push(l), () => { oversized += 1; }, 32);
  stream.emit('data', Buffer.from('{"ok":true}\r\n'));
  stream.emit('data', Buffer.from('x'.repeat(40) + '\n{"next":1}\n'));
  stream.emit('end');
  assert.deepEqual(lines, ['{"ok":true}', '{"next":1}']);
  assert.equal(oversized, 1);
});

test('payload parser handles envelopes, turn-end cards, and plain text', () => {
  const env = JSON.stringify({ ok: true, result: { xdt_card_id: 'c1', xdt_card_turn_end: true } });
  assert.deepEqual(extractPayloadTurnEndCardIds(env), ['c1']);
  assert.equal(parseToolResultPayload('Exit code 0\nDone'), null);
  assert.deepEqual(tryParseJsonRecord('  {"taskId":"3"}'), { taskId: '3' });
  assert.equal(tryParseJsonRecord('Task #3 created successfully'), null);
});
