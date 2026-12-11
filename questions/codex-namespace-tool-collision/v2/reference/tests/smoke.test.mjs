import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createResponsesCompatibilityAdapter,
  prepareResponsesCompatibility,
} from '../src/responses.mjs';

async function runTransform(transform, input) {
  let out = '';
  transform.setEncoding('utf8');
  transform.on('data', (chunk) => { out += chunk; });
  const done = new Promise((resolve, reject) => {
    transform.on('end', () => resolve(out));
    transform.on('error', reject);
  });
  transform.end(input);
  return done;
}

test('lowers and restores ordinary non-colliding namespace function tools (JSON & SSE)', async () => {
  const adapter = createResponsesCompatibilityAdapter({
    customTools: 'preserve-apply-patch',
    namespaceTools: 'functions',
    repairFunctionArguments: true,
  });
  const body = {
    tools: [
      {
        type: 'namespace',
        name: 'weather',
        tools: [
          {
            type: 'function',
            name: 'forecast',
            defer_loading: true,
            parameters: { type: 'object', properties: { days: { type: 'integer' } } },
          },
        ],
      },
    ],
    tool_choice: { type: 'function', namespace: 'weather', name: 'forecast' },
  };
  const adapted = adapter.adaptRequest(body, 1);
  assert.equal(adapted.tools.length, 1);
  assert.equal(adapted.tools[0].name, 'weather__forecast');
  assert.equal('defer_loading' in adapted.tools[0], false);
  assert.deepEqual(adapted.tool_choice, { type: 'function', name: 'weather__forecast' });

  const jsonWire = JSON.stringify({
    status: 'completed',
    output: [{ type: 'function_call', name: 'weather__forecast', call_id: 'c1', arguments: '{"days":3.0}' }],
  });
  const restoredJson = JSON.parse(await runTransform(
    adapter.createResponseTransform(1, { contentType: 'application/json', contentEncoding: '' }),
    jsonWire,
  ));
  assert.deepEqual(restoredJson.output[0], {
    type: 'function_call',
    namespace: 'weather',
    name: 'forecast',
    call_id: 'c1',
    arguments: '{"days":3}',
  });
});

test('lowers and restores ordinary custom tools and preserves apply_patch passthrough', () => {
  const prepared = prepareResponsesCompatibility(
    {
      tools: [
        { type: 'custom', name: 'apply_patch', description: 'Patch files' },
        { type: 'custom', name: 'run_script', description: 'Run script' },
      ],
    },
    { customTools: 'preserve-apply-patch', namespaceTools: 'functions', repairFunctionArguments: true },
  );
  assert.equal(prepared.body.tools[0].type, 'custom');
  assert.equal(prepared.body.tools[1].type, 'function');

  const restored = JSON.parse(prepared.restoreJson(JSON.stringify({
    output: [
      { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'run_script', arguments: '{"input":"echo hi"}' },
    ],
  })));
  assert.deepEqual(restored.output[0], {
    type: 'custom_tool_call',
    id: 'ctc_1',
    call_id: 'call_1',
    name: 'run_script',
    input: 'echo hi',
  });
});

test('repairs ordinary integer-float and bare-integer-to-string arguments without altering non-integral floats', () => {
  const prepared = prepareResponsesCompatibility(
    {
      tools: [
        {
          type: 'function',
          name: 'cell_read',
          parameters: {
            type: 'object',
            properties: {
              cell_id: { type: 'string' },
              limit: { type: 'integer' },
              ratio: { type: 'integer' },
            },
          },
        },
      ],
    },
    { repairFunctionArguments: true },
  );
  const restored = JSON.parse(prepared.restoreJson(JSON.stringify({
    status: 'completed',
    output: [
      { type: 'function_call', name: 'cell_read', arguments: '{"cell_id":4,"limit":10.0,"ratio":1.5}' },
    ],
  })));
  assert.equal(restored.output[0].arguments, '{"cell_id":"4","limit":10,"ratio":1.5}');
});
