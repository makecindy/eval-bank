import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const SCORED_ITEMS = [
  'collide_roundtrip_json_sse',
  'collide_selector_kind_and_apply_patch',
  'collide_reservations_and_order',
  'collide_native_schema_repair',
  'dotted_custom_restoration',
  'qualified_custom_alias_restoration',
  'sse_incremental_custom_aliases',
  'explicit_coordinate_precedence',
  'logical_apply_patch_conflict_guard',
  'lowered_custom_self_named_conflict',
  'selected_only_scrub_scope',
  'inline_namespace_conservative_guard',
];

const [subDir] = process.argv.slice(2);
trusted.markSubmissionStart();
trusted.installCrashGuard((reason) => ({
  status: 'graded',
  items: Object.fromEntries(SCORED_ITEMS.map((k) => [k, false])),
  details: { submissionCrash: reason },
}));

const responsesMod = await import(pathToFileURL(path.join(subDir, 'responses.mjs')).href);
const nsMod = await import(pathToFileURL(path.join(subDir, 'namespace-tool-compat.mjs')).href);

const { prepareResponsesCompatibility, createResponsesCompatibilityAdapter } = responsesMod;
const { NamespaceToolCollisionError, rewriteRoutedNamespaceToolsForUpstream } = nsMod;

async function responseText(transform, text) {
  let out = '';
  transform.setEncoding('utf8');
  transform.on('data', (chunk) => { out += chunk; });
  const done = new Promise((resolve, reject) => {
    transform.on('end', () => resolve(out));
    transform.on('error', reject);
  });
  transform.end(text);
  return done;
}

const DEFAULT_POLICY = {
  customTools: 'preserve-apply-patch',
  namespaceTools: 'functions',
  repairFunctionArguments: true,
};

async function runItem(name, fn, items, errors) {
  try {
    await fn();
    items[name] = true;
  } catch (err) {
    items[name] = false;
    errors.push(`${name}: ${err?.message ?? String(err)}`);
  }
}

const items = {};
const errors = [];

// Group 1: collision_disambiguation
await runItem('collide_roundtrip_json_sse', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
    const parameters = { type: 'object', properties: { count: { type: 'integer' } } };
    const input = {
      tools: [
        { type: 'function', name: 'collaboration__followup_task', parameters },
        { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task', parameters }] },
      ],
      input: [{ type: 'function_call', namespace: 'collaboration', name: 'followup_task', call_id: 'old', arguments: '{"count":1}' }],
      tool_choice: { type: 'function', namespace: 'collaboration', name: 'followup_task' },
    };
    const request = adapter.adaptRequest(input, 1);
    assert.equal(request.tools.length, 2);
    assert.ok(request.tools.every((tool) => tool.type === 'function'));
    const wireName = request.tools[1].name;
    assert.notEqual(wireName, 'collaboration__followup_task');
    assert.deepEqual(request.tool_choice, { type: 'function', name: wireName });
    assert.equal(request.input[0].name, wireName);
    assert.equal(request.input[0].call_id, 'old');
    assert.equal('namespace' in request.input[0], false);

    const output = [{ type: 'function_call', status: 'completed', name: wireName, call_id: 'new', arguments: '{"count":2.0}' }];
    const sse = contentType === 'text/event-stream';
    const wire = sse
      ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n`
      : JSON.stringify({ status: 'completed', output });
    const text = await responseText(adapter.createResponseTransform(1, { contentType, contentEncoding: '' }), wire);
    const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
    const call = (sse ? parsed.response : parsed).output[0];
    assert.equal(call.type, 'function_call');
    assert.equal(call.namespace, 'collaboration');
    assert.equal(call.name, 'followup_task');
    assert.equal(call.call_id, 'new');
    assert.equal(call.arguments, '{"count":2}');
  }
}, items, errors);

await runItem('collide_selector_kind_and_apply_patch', async () => {
  for (const kind of ['function', 'custom']) {
    const body = {
      tools: [
        { type: 'function', name: 'collaboration__followup_task', parameters: { type: 'object', properties: {} } },
        { type: 'namespace', name: 'collaboration', tools: [{ type: kind, name: 'followup_task', description: 'Continue task' }] },
      ],
      tool_choice: { type: 'allowed_tools', tools: [{ type: kind, namespace: 'collaboration', name: 'followup_task' }] },
    };
    const prepared = prepareResponsesCompatibility(body, { namespaceTools: 'functions', customTools: 'functions' });
    const wireName = prepared.body.tools[1].name;
    const restored = JSON.parse(prepared.restoreJson(JSON.stringify({
      output: [
        { type: 'function_call', name: wireName, call_id: 'ns', arguments: '{"input":"task"}' },
        { type: 'function_call', name: 'collaboration__followup_task', call_id: 'bare', arguments: '{}' },
      ],
    })));
    assert.equal(restored.output[0].type, kind === 'custom' ? 'custom_tool_call' : 'function_call');
    assert.equal(restored.output[0].name, 'followup_task');
    assert.equal(restored.output[0].namespace, 'collaboration');
    if (kind === 'custom') assert.equal(restored.output[0].input, 'task');
    assert.deepEqual(restored.output[1], { type: 'function_call', name: 'collaboration__followup_task', call_id: 'bare', arguments: '{}' });

    const denied = prepareResponsesCompatibility(
      { ...body, tool_choice: { type: kind === 'custom' ? 'function' : 'custom', namespace: 'collaboration', name: 'followup_task' } },
      { namespaceTools: 'functions', customTools: 'functions' },
    );
    const deniedOut = JSON.parse(denied.restoreJson(JSON.stringify({ output: [{ type: 'function_call', name: wireName, arguments: '{}' }] })));
    assert.equal('namespace' in deniedOut.output[0], false);
  }

  // apply_patch policy preserved by original logical name even after disambiguation
  const tools = [
    { type: 'function', name: 'editor__apply_patch' },
    { type: 'namespace', name: 'editor', tools: [{ type: 'custom', name: 'apply_patch' }] },
  ];
  for (const customTools of ['preserve-apply-patch', 'functions']) {
    const prepared = prepareResponsesCompatibility({ tools }, { namespaceTools: 'functions', customTools });
    assert.equal(prepared.body.tools[1].type, customTools === 'functions' ? 'function' : 'custom');
    assert.notEqual(prepared.body.tools[1].name, 'editor__apply_patch');
  }

  // Direct call with default disambiguate=false still throws NamespaceToolCollisionError
  assert.throws(() => rewriteRoutedNamespaceToolsForUpstream({ tools }), NamespaceToolCollisionError);
}, items, errors);

await runItem('collide_reservations_and_order', async () => {
  // 1. Reserve later additional_tools names and keep duplicate declarations & bare selector stable
  {
    const bare = { type: 'function', name: 'collaboration__followup_task' };
    const group = { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task' }] };
    for (const tools of [[bare, group], [group, bare]]) {
      const input = [{ type: 'additional_tools', tools: [{ type: 'function', name: 'collaboration__followup_task_2' }, group] }];
      const prepared = prepareResponsesCompatibility({ tools, input, tool_choice: { type: 'function', name: bare.name } }, { namespaceTools: 'functions' });
      const allNames = [...prepared.body.tools, ...prepared.body.input[0].tools].map((t) => t.name).sort();
      assert.deepEqual(allNames, ['collaboration__followup_task', 'collaboration__followup_task_2', 'collaboration__followup_task_3']);
      assert.deepEqual(prepared.body.tool_choice, { type: 'function', name: bare.name });
      const response = { output: [{ type: 'function_call', name: bare.name, arguments: '{}' }] };
      assert.deepEqual(JSON.parse(prepared.restoreJson(JSON.stringify(response))), response);
    }
  }

  // 2. Reserve namespace child logical names so generated suffix cannot capture a bare child selector
  for (const kind of ['function', 'custom']) {
    for (const inline of [false, true]) {
      for (const allowed of [false, true]) {
        const bare = { type: 'function', name: 'a__b' };
        const first = { type: 'namespace', name: 'a', tools: [{ type: kind, name: 'b' }] };
        const second = { type: 'namespace', name: 'a', tools: [{ type: kind, name: 'a__b_2' }] };
        const selector = { type: kind, name: 'a__b_2' };
        const prepared = prepareResponsesCompatibility({
          tools: inline ? [bare, first] : [bare, first, second],
          ...(inline ? { input: [{ type: 'additional_tools', tools: [second] }] } : {}),
          tool_choice: allowed ? { type: 'allowed_tools', tools: [selector] } : selector,
        }, { namespaceTools: 'functions', customTools: 'functions' });
        const selected = { type: 'function', name: 'a__a__b_2' };
        assert.deepEqual(prepared.body.tool_choice, allowed ? { type: 'allowed_tools', tools: [selected] } : selected);
        assert.equal(prepared.body.tools[1].name, 'a__b_3');
        const restored = JSON.parse(prepared.restoreJson(JSON.stringify({
          output: [{ type: 'function_call', name: 'a__a__b_2', arguments: '{"input":"task"}' }],
        })));
        assert.equal(restored.output[0].type, kind === 'custom' ? 'custom_tool_call' : 'function_call');
        assert.equal(restored.output[0].namespace, 'a');
        assert.equal(restored.output[0].name, 'a__b_2');
      }
    }
  }

  // 3. Reserve nested Chat-shaped function declarations across inline catalogs and order
  {
    const bare = { type: 'function', function: { name: 'a__b' } };
    const reserved = { type: 'function', function: { name: 'a__b_2' } };
    const group = { type: 'namespace', name: 'a', tools: [{ type: 'function', name: 'b' }] };
    for (const tools of [[bare, group], [group, bare]]) {
      const prepared = prepareResponsesCompatibility({
        tools,
        input: [{ type: 'additional_tools', tools: [reserved] }],
        tool_choice: { type: 'allowed_tools', tools: [{ type: 'function', name: 'a__b' }, { type: 'function', namespace: 'a', name: 'b' }] },
      }, { namespaceTools: 'functions' });
      assert.deepEqual(prepared.body.tools.map((t) => t.name ?? t.function?.name).sort(), ['a__b', 'a__b_3']);
      assert.deepEqual(prepared.body.input[0].tools, [reserved]);
      assert.deepEqual(prepared.body.tool_choice, {
        type: 'allowed_tools',
        tools: [{ type: 'function', name: 'a__b' }, { type: 'function', name: 'a__b_3' }],
      });
    }
  }

  // 4. Keep functions-group tools canonical across catalog order (JSON & SSE)
  for (const contentType of ['application/json', 'text/event-stream']) {
    const bareName = 'collaboration__followup_task';
    const collaboration = { type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'followup_task' }] };
    const functions = { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: bareName }] };
    for (const catalog of [
      { tools: [collaboration, functions], input: [] },
      { tools: [functions, collaboration], input: [] },
      { tools: [collaboration], input: [{ type: 'additional_tools', tools: [functions] }] },
    ]) {
      const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
      const request = adapter.adaptRequest({
        ...catalog,
        input: [...catalog.input, { type: 'function_call', name: bareName, call_id: 'old', arguments: '{}' }],
        tool_choice: {
          type: 'allowed_tools',
          tools: [
            { type: 'function', name: bareName },
            { type: 'function', namespace: 'collaboration', name: 'followup_task' },
          ],
        },
      }, 8);
      const names = [...request.tools, ...request.input.flatMap((i) => i.tools ?? [])].map((t) => t.name);
      assert.ok(names.includes(bareName));
      const namespaceName = names.find((n) => n !== bareName);
      assert.equal(namespaceName, `${bareName}_2`);
      assert.equal(request.input.at(-1).name, bareName);
      assert.deepEqual(request.tool_choice.tools.map((t) => t.name), [bareName, namespaceName]);

      const output = [bareName, namespaceName].map((name) => ({ type: 'function_call', name, arguments: '{}' }));
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(8, { contentType, contentEncoding: '' }), wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      assert.deepEqual(restored[0], output[0]);
      assert.equal(restored[1].name, 'followup_task');
      assert.equal(restored[1].namespace, 'collaboration');
    }
  }
}, items, errors);

await runItem('collide_native_schema_repair', async () => {
  const body = {
    tools: [
      { type: 'function', name: 'files__read', parameters: { type: 'object', properties: { value: { type: 'number' } } } },
      { type: 'namespace', name: 'files', tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: { value: { type: 'string' } } } }] },
    ],
  };
  const prepared = prepareResponsesCompatibility(body, { namespaceTools: 'native', repairFunctionArguments: true });
  assert.equal(prepared.body, body);
  const result = JSON.parse(prepared.restoreJson(JSON.stringify({
    status: 'completed',
    output: [
      { type: 'function_call', name: 'files__read', arguments: '{"value":3}' },
      { type: 'function_call', namespace: 'files', name: 'read', arguments: '{"value":3}' },
    ],
  })));
  assert.deepEqual(result.output.map((i) => i.arguments), ['{"value":3}', '{"value":"3"}']);
}, items, errors);

// Group 2: dotted_custom_alias
await runItem('dotted_custom_restoration', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const bareName of ['mcp__run', 'mcp.run']) {
      const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
      adapter.adaptRequest({
        tools: [
          { type: 'function', name: bareName },
          { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'run' }] },
        ],
      }, 9);
      const item = { type: 'function_call', name: 'mcp.run', call_id: 'run', arguments: '{"input":"task"}' };
      const output = [item];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(9, { contentType, contentEncoding: '' }), wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output[0];
      if (bareName === 'mcp.run') {
        assert.deepEqual(restored, item);
      } else {
        assert.equal(restored.type, 'custom_tool_call');
        assert.equal(restored.namespace, 'mcp');
        assert.equal(restored.name, 'run');
        assert.equal(restored.call_id, 'run');
        assert.equal(restored.input, 'task');
        assert.equal('arguments' in restored, false);
      }
    }
  }

  // Selector kind mismatch must not authorize dotted or qualified custom aliases
  const prepared = prepareResponsesCompatibility({
    tools: [{ type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'run' }] }],
    tool_choice: { type: 'function', namespace: 'mcp', name: 'run' },
  }, { namespaceTools: 'functions', customTools: 'functions' });
  const response = {
    output: [
      { type: 'function_call', name: 'mcp.run', arguments: '{"input":"task"}' },
      { type: 'function_call', name: 'mcp__run', namespace: 'mcp', arguments: '{"input":"task"}' },
    ],
  };
  assert.deepEqual(JSON.parse(prepared.restoreJson(JSON.stringify(response))), response);
}, items, errors);

await runItem('qualified_custom_alias_restoration', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const name of ['b', 'a__b_2', 'a.b']) {
      const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
      adapter.adaptRequest({
        tools: [
          { type: 'function', name: 'a__b' },
          { type: 'function', name: 'a__a__b_2' },
          { type: 'namespace', name: 'a', tools: [{ type: 'custom', name: 'b' }] },
        ],
      }, 8);
      const output = [
        { type: 'function_call', name, namespace: 'a', arguments: '{"input":"task"}' },
        { type: 'function_call', name, namespace: 'other', arguments: '{}' },
        { type: 'function_call', name: 'a__a__b_2', arguments: '{}' },
      ];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(8, { contentType, contentEncoding: '' }), wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      assert.equal(restored[0].type, 'custom_tool_call');
      assert.equal(restored[0].namespace, 'a');
      assert.equal(restored[0].name, 'b');
      assert.equal(restored[0].input, 'task');
      assert.equal('arguments' in restored[0], false);
      assert.deepEqual(restored.slice(1), output.slice(1));
    }
  }
}, items, errors);

await runItem('sse_incremental_custom_aliases', async () => {
  for (const spelling of ['wire', 'dotted', 'wire-qualified', 'dotted-qualified', 'original-qualified']) {
    const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
    const request = adapter.adaptRequest({
      tools: [
        { type: 'function', name: 'tasks__continue' },
        { type: 'namespace', name: 'tasks', tools: [{ type: 'custom', name: 'continue' }] },
      ],
    }, 7);
    const item = {
      type: 'function_call',
      id: 'fc_task',
      call_id: 'task',
      name: spelling.startsWith('original')
        ? 'continue'
        : spelling.startsWith('dotted')
          ? 'tasks.continue'
          : request.tools[1].name,
      ...(spelling.endsWith('qualified') ? { namespace: 'tasks' } : {}),
      arguments: '',
    };
    const args = '{"input":"continue task"}';
    const events = [
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args },
      { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args },
      { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', arguments: args } },
    ];
    const wire = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('');
    const text = await responseText(adapter.createResponseTransform(7, { contentType: 'text/event-stream', contentEncoding: '' }), wire);
    const restored = text.trim().split('\n\n').map((block) => JSON.parse(block.slice(6)));
    const done = restored.find((e) => e.type === 'response.output_item.done');
    assert.ok(done);
    assert.equal(done.item.type, 'custom_tool_call');
    assert.equal(done.item.namespace, 'tasks');
    assert.equal(done.item.name, 'continue');
    assert.equal(done.item.call_id, 'task');
    assert.equal(done.item.input, 'continue task');
    assert.equal(restored.some((e) => e.type === 'response.function_call_arguments.delta'), false);
  }
}, items, errors);

await runItem('explicit_coordinate_precedence', async () => {
  for (const format of ['json', 'sse']) {
    const prepared = prepareResponsesCompatibility({
      tools: [
        { type: 'function', name: 'a__b' },
        {
          type: 'namespace',
          name: 'a',
          tools: [
            { type: 'custom', name: 'b' },
            { type: 'function', name: 'a__b_2' },
          ],
        },
      ],
    }, { namespaceTools: 'functions', customTools: 'functions' });
    const original = { type: 'function_call', namespace: 'a', name: 'a__b_2', arguments: '{}' };
    const wireName = prepared.body.tools[1].name;
    const output = [original, { type: 'function_call', name: wireName, arguments: '{"input":"task"}' }];
    const restored = format === 'json'
      ? JSON.parse(prepared.restoreJson(JSON.stringify({ output }))).output
      : JSON.parse(prepared.createStreamRewrite()(`data: ${JSON.stringify({ type: 'response.completed', response: { output } })}`)[0].slice(6)).response.output;
    assert.deepEqual(restored[0], original);
    assert.equal(restored[1].type, 'custom_tool_call');
    assert.equal(restored[1].namespace, 'a');
    assert.equal(restored[1].name, 'b');
    assert.equal(restored[1].input, 'task');
  }
}, items, errors);

// Group 3: logical_name_guard
await runItem('logical_apply_patch_conflict_guard', async () => {
  const parameters = { type: 'object', properties: {} };
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const conflict of [false, true]) {
      const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
      adapter.adaptRequest({
        input: [{
          type: 'additional_tools',
          tools: [
            { type: 'custom', name: 'exec' },
            { type: 'function', name: 'foo', parameters },
            ...(conflict ? [
              { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'apply_patch' }] },
              { type: 'namespace', name: 'foo', tools: [{ type: 'function', name: 'foo', parameters }] },
            ] : []),
          ],
        }],
      }, 12);
      const output = [
        { type: 'function_call', name: 'apply_patch', call_id: 'patch', arguments: '{"input":"patch"}' },
        { type: 'function_call', name: 'foo', namespace: 'foo', call_id: 'foo', arguments: '{}' },
      ];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(12, { contentType, contentEncoding: '' }), wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const restored = (sse ? parsed.response : parsed).output;
      if (conflict) {
        assert.deepEqual(restored, output);
      } else {
        assert.equal(restored[0].type, 'custom_tool_call');
        assert.equal(restored[0].name, 'exec');
        assert.deepEqual(restored[1], { type: 'function_call', name: 'foo', call_id: 'foo', arguments: '{}' });
      }
    }
    // Also verify when namespaced apply_patch collides with a bare mcp__apply_patch declaration:
    // mcp/apply_patch must disambiguate to mcp__apply_patch_2 (preserving custom type) AND still
    // block bare apply_patch from rerouting to exec.
    const adapter2 = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
    const adapted2 = adapter2.adaptRequest({
      tools: [
        { type: 'custom', name: 'exec' },
        { type: 'function', name: 'mcp__apply_patch', parameters },
        { type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'apply_patch' }] },
      ],
    }, 121);
    const patchTool = adapted2.tools.find((t) => t.name === 'mcp__apply_patch_2');
    assert.ok(patchTool, 'expected colliding mcp/apply_patch to disambiguate to mcp__apply_patch_2');
    assert.equal(patchTool.type, 'custom');
    const sse2 = contentType === 'text/event-stream';
    const output2 = [
      { type: 'function_call', name: 'apply_patch', call_id: 'bare_patch', arguments: '{"input":"patch"}' },
    ];
    const wire2 = sse2 ? `data: ${JSON.stringify({ type: 'response.completed', response: { output: output2 } })}\n\n` : JSON.stringify({ output: output2 });
    const text2 = await responseText(adapter2.createResponseTransform(121, { contentType, contentEncoding: '' }), wire2);
    const parsed2 = JSON.parse(sse2 ? text2.trim().slice(6) : text2);
    assert.deepEqual((sse2 ? parsed2.response : parsed2).output, output2);
  }
}, items, errors);

await runItem('lowered_custom_self_named_conflict', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const conflict of [false, true]) {
      const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
      adapter.adaptRequest({
        tools: [
          { type: 'namespace', name: 'x', tools: [{ type: 'custom', name: 'y' }] },
          ...(conflict ? [{ type: 'namespace', name: 'x__y', tools: [{ type: 'custom', name: 'x__y' }] }] : []),
        ],
      }, 13);
      const output = [{ type: 'function_call', name: 'x__y', namespace: 'x__y', call_id: 'custom', arguments: '{"input":"task"}' }];
      const sse = contentType === 'text/event-stream';
      const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
      const text = await responseText(adapter.createResponseTransform(13, { contentType, contentEncoding: '' }), wire);
      const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
      const call = (sse ? parsed.response : parsed).output[0];
      assert.equal(call.type, 'custom_tool_call');
      assert.equal(call.namespace, conflict ? 'x__y' : 'x');
      assert.equal(call.name, conflict ? 'x__y' : 'y');
      assert.equal(call.call_id, 'custom');
      assert.equal(call.input, 'task');
    }
  }
}, items, errors);

// Group 4: selected_self_named_scrub
await runItem('selected_only_scrub_scope', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    for (const kind of ['custom', 'function']) {
      for (const selection of ['bare', 'allowed', 'namespace', 'auto']) {
        const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
        const tool = { type: kind, name: 'x', parameters: { type: 'object', properties: {} } };
        const selector = { type: kind, name: 'x' };
        const tool_choice = selection === 'auto'
          ? 'auto'
          : selection === 'allowed'
            ? { type: 'allowed_tools', tools: [selector] }
            : selection === 'namespace'
              ? { ...selector, namespace: 'x' }
              : selector;
        adapter.adaptRequest({ tools: [tool, { type: 'namespace', name: 'x', tools: [tool] }], tool_choice }, 14);
        const output = [{ type: 'function_call', name: 'x', namespace: 'x', call_id: 'selected', arguments: kind === 'custom' ? '{"input":"task"}' : '{}' }];
        const sse = contentType === 'text/event-stream';
        const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
        const text = await responseText(adapter.createResponseTransform(14, { contentType, contentEncoding: '' }), wire);
        const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
        const call = (sse ? parsed.response : parsed).output[0];
        if (kind === 'custom') {
          assert.equal(call.type, 'custom_tool_call');
          assert.equal(call.name, 'x');
          assert.equal(call.input, 'task');
        } else {
          assert.equal(call.type, 'function_call');
          assert.equal(call.name, 'x');
          assert.equal(call.arguments, '{}');
        }
        if (selection === 'namespace' || selection === 'auto') {
          assert.equal(call.namespace, 'x');
        } else {
          assert.equal('namespace' in call, false);
        }
      }
    }
  }
}, items, errors);

await runItem('inline_namespace_conservative_guard', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
    adapter.adaptRequest({
      tools: [
        { type: 'custom', name: 'x' },
        { type: 'custom', name: 'x', namespace: 'x' },
      ],
    }, 15);
    const output = [{ type: 'function_call', name: 'x', namespace: 'x', call_id: 'inline', arguments: '{"input":"task"}' }];
    const sse = contentType === 'text/event-stream';
    const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
    const text = await responseText(adapter.createResponseTransform(15, { contentType, contentEncoding: '' }), wire);
    const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
    assert.equal((sse ? parsed.response : parsed).output[0].namespace, 'x');
  }
}, items, errors);

// Hard non-regression guard: baseline behavior is NOT free credit; regressing it zeroes all items.
const baselineChecks = {};
await runItem('baseline_non_colliding_namespace', async () => {
  for (const contentType of ['application/json', 'text/event-stream']) {
    const adapter = createResponsesCompatibilityAdapter(DEFAULT_POLICY);
    const adapted = adapter.adaptRequest({
      tools: [
        { type: 'namespace', name: 'functions', tools: [{ type: 'function', name: 'search', defer_loading: true }] },
        { type: 'namespace', name: 'docs', tools: [{ type: 'function', name: 'lookup', defer_loading: true }, { type: 'custom', name: 'edit' }] },
      ],
    }, 20);
    assert.deepEqual(adapted.tools.map((t) => t.name), ['search', 'docs__lookup', 'docs__edit']);
    assert.ok(adapted.tools.every((t) => !('defer_loading' in t)));
    assert.equal(adapted.tools[2].type, 'function');

    const output = [
      { type: 'function_call', name: 'search', call_id: 's1', arguments: '{}' },
      { type: 'function_call', name: 'docs__lookup', call_id: 's2', arguments: '{}' },
      { type: 'function_call', id: 'fc_3', name: 'docs__edit', call_id: 's3', arguments: '{"input":"hello"}' },
    ];
    const sse = contentType === 'text/event-stream';
    const wire = sse ? `data: ${JSON.stringify({ type: 'response.completed', response: { output } })}\n\n` : JSON.stringify({ output });
    const text = await responseText(adapter.createResponseTransform(20, { contentType, contentEncoding: '' }), wire);
    const parsed = JSON.parse(sse ? text.trim().slice(6) : text);
    const restored = (sse ? parsed.response : parsed).output;
    assert.deepEqual(restored[0], output[0]);
    assert.deepEqual(restored[1], { type: 'function_call', namespace: 'docs', name: 'lookup', call_id: 's2', arguments: '{}' });
    assert.deepEqual(restored[2], { type: 'custom_tool_call', id: 'ctc_3', namespace: 'docs', name: 'edit', call_id: 's3', input: 'hello' });
  }
}, baselineChecks, errors);

await runItem('baseline_function_arg_repair', async () => {
  const prepared = prepareResponsesCompatibility({
    tools: [{
      type: 'function',
      name: 'query',
      parameters: {
        type: 'object',
        properties: {
          limit: { type: 'integer' },
          cursor: { type: 'string' },
          weight: { type: 'integer' },
        },
      },
    }],
  }, { repairFunctionArguments: true });
  const restored = JSON.parse(prepared.restoreJson(JSON.stringify({
    status: 'completed',
    output: [{ type: 'function_call', name: 'query', arguments: '{"limit":25.0,"cursor":7,"weight":1.5}' }],
  })));
  assert.equal(restored.output[0].arguments, '{"limit":25,"cursor":"7","weight":1.5}');
}, baselineChecks, errors);

const baselinePassed = Object.values(baselineChecks).every(Boolean);
if (!baselinePassed) {
  errors.push('baseline_regression_guard failed: zeroing all capability items');
  for (const key of SCORED_ITEMS) items[key] = false;
}

trusted.emit(({
  status: 'graded',
  items,
  details: { errors, baselineChecks },
}));
