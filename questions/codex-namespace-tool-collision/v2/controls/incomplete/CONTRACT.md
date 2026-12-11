# Product & Protocol Contract

## 1. Public Entrypoints (`src/responses.mjs`)

- `prepareResponsesCompatibility(body, policy)`:
  - `policy`: `{ namespaceTools?: 'native' | 'functions', customTools?: 'native' | 'functions' | 'preserve-apply-patch', repairFunctionArguments?: boolean }`.
  - Returns `{ body, needsResponseTransform, restoreJson(text), createStreamRewrite() }`.
- `createResponsesCompatibilityAdapter(policy)`:
  - Returns `{ adaptRequest(body, requestId, overrides?), releaseResponse(requestId), createResponseTransform(requestId, { contentType, contentEncoding }) }` supporting `application/json` and `text/event-stream`.

## 2. Namespace Lowering & Collision Disambiguation (`namespaceTools: 'functions'`)

- Top-level declarations (both flat `{ type, name }` and Chat-shaped nested `{ type: 'function', function: { name } }`) and children of the reserved `functions` namespace own their literal bare wire names regardless of declaration order across `tools` and `input[].additional_tools`. Duplicate declarations of the same logical tool deduplicate cleanly.
- Non-`functions` namespace children `(ns, name)` default to wire name `<ns>__<name>`. When a wire name collides with a distinct logical tool, `prepareResponsesCompatibility` disambiguates deterministically (`_2`, `_3`, … capped at 64 chars: `prefix.slice(0, 64 - tail.length) + tail`) without hijacking any declared bare name, namespace child's logical name, or default flattened name across `tools` and `additional_tools`.
- Direct calls to `rewriteRoutedNamespaceToolsForUpstream(body)` default to `disambiguate = false` (throwing `NamespaceToolCollisionError` on collisions); passing `disambiguate = true` enables disambiguation.
- `tool_choice` (direct `{ type, name, namespace? }` and `allowed_tools`) and replayed `input` tool calls rewrite consistently to allocated wire names and drop private `namespace` fields. Authorization strictly matches original declared kinds (`function` vs `custom`).
- Under `customTools: 'preserve-apply-patch'`, any custom tool whose original logical name is `apply_patch` (even if namespaced and disambiguated) remains `type: 'custom'`; under `customTools: 'functions'`, all custom tools convert to `type: 'function'`.
- Canonical-only fields (`defer_loading`) are stripped from `tools` and `input[].additional_tools` when lowering.

## 3. Round-Trip Restoration (JSON & Incremental SSE Parity)

- Converted custom tools restore from `function_call` to `custom_tool_call` (`fc_` → `ctc_`, `{ "input": "..." }` unwrapped; incremental SSE emits `custom_tool_call` + `custom_tool_call_input` without leaking raw `function_call_arguments` deltas) across:
  - the allocated wire name,
  - unambiguous authorized dotted aliases (`<ns>.<name>` when neither segment contains `__`, non-ambiguous across the catalog, and not declared as a bare tool), and
  - provider echoes retaining matching `namespace` alongside original name, allocated wire name, or dotted alias.
- Calls with a non-matching `namespace` or unrelated bare names (e.g. `a__a__b_2`) remain untouched.
- If a call carries an explicit `(namespace, name)` matching an authorized declared namespace tool, that explicit declared identity takes precedence over another tool's alias spelling.

## 4. Conflict Guards & Native-Namespace Repair

- **Code Mode helper guard**: Helper rerouting toward bare custom `exec` must respect declared logical names (both unlowered and lowered, across `tools` and `additional_tools`) so declaring a namespaced `apply_patch` protects bare `apply_patch` from being rerouted to `exec`.
- **Self-named namespace scrubbing**: Strips redundant `namespace: x` from `{ name: x, namespace: x }` when bare `x` is authorized and no active same-name namespace conflict `(x, x)` exists.
  - Must account for both original and lowered catalogs, including same-name namespaced `custom` tools that arrive upstream as `function_call`.
  - Under `namespaceTools: 'functions'`, a same-name `type: 'namespace'` group declaration blocks scrubbing ONLY if authorized/selected by the turn's `tool_choice`; inline `spec.namespace` declarations retain the conservative guard.
- **Native-namespace argument repair (`namespaceTools: 'native'`, `repairFunctionArguments: true`)**:
  - Request declarations pass through unchanged.
  - Argument repair applies each tool's own schema keyed by exact `(namespace, name)` identity so bare `ns__name` and namespaced `(ns, name)` never cross-contaminate. Integral floats coerce to integers for `integer` fields; safe integers coerce to strings for `string`-only fields; non-integral floats stay untouched.
