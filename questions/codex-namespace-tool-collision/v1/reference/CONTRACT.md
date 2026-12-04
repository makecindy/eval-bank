# Product & Protocol Contract

## 1. Public Entrypoints (`src/responses.mjs`)

- `prepareResponsesCompatibility(body, policy)`:
  - `policy`:
    - `namespaceTools?: 'native' | 'functions'`
    - `customTools?: 'native' | 'functions' | 'preserve-apply-patch'`
    - `repairFunctionArguments?: boolean`
  - Returns `{ body, needsResponseTransform, restoreJson(text), createStreamRewrite() }`.
- `createResponsesCompatibilityAdapter(policy)`:
  - Returns `{ adaptRequest(body, requestId, overrides?), releaseResponse(requestId), createResponseTransform(requestId, { contentType, contentEncoding }) }`.
  - Supports `application/json` and `text/event-stream` response transforms.

## 2. Namespace Lowering & Wire-Name Collision Disambiguation

When `policy.namespaceTools === 'functions'`:

1. **Canonical bare ownership**:
   - Top-level non-namespace declarations (both flat `{ type, name }` and Chat-shaped nested `{ type: 'function', function: { name } }`) and children of the reserved `functions` namespace represent bare tools and claim their literal bare wire name regardless of declaration order across `tools` and `input[].additional_tools`.
   - Duplicate declarations of the same logical tool (e.g., both bare and inside `functions`, or repeated in `additional_tools`) are deduplicated cleanly.
2. **Whole-catalog reservation before disambiguation**:
   - Before allocating any disambiguated suffix, reserve across all tool groups (`tools` and `input[].additional_tools`):
     - every non-namespace tool's wire name (including nested `tool.function.name`),
     - every namespace child's logical `child.name` (so a generated suffix cannot hijack a bare `tool_choice` selector naming another namespace child),
     - every namespace child's default flattened wire name (`<namespace>__<child.name>`, or `<child.name>` for `functions`).
3. **Deterministic collision disambiguation**:
   - A non-`functions` namespace child `(ns, name)` defaults to wire name `<ns>__<name>`.
   - If that wire name is already owned by a distinct logical identity, `prepareResponsesCompatibility` MUST disambiguate instead of throwing `NamespaceToolCollisionError`: allocate `_2`, `_3`, ... with `wireName = prefix.slice(0, 64 - tail.length) + tail`, skipping any already-reserved name and adding the allocated name to the reserved set.
   - Calling `rewriteRoutedNamespaceToolsForUpstream(body)` directly with default `disambiguate = false` retains throwing `NamespaceToolCollisionError` on collisions; passing `disambiguate = true` enables suffix allocation.
4. **Selector & replay consistency**:
   - Bare declarations keep ownership of their literal bare selector even if a namespace child has the same default flattened spelling or same logical name.
   - `tool_choice` (direct `{ type, name, namespace? }` and `{ type: 'allowed_tools', tools: [...] }`) and replayed `input` `function_call`/`custom_tool_call` items rewrite to the allocated wire name and drop the private `namespace` key.
   - `tool_choice` authorization checks the **original declared tool kind** (`'function'` vs `'custom'`) before custom-to-function conversion: a `function` selector never authorizes a `custom` namespace tool and vice versa.
5. **Original `apply_patch` passthrough policy**:
   - Under `customTools: 'preserve-apply-patch'`, a custom tool whose original logical name is `apply_patch` (including a namespaced `custom` child such as `editor.apply_patch` whose wire name was disambiguated to `editor__apply_patch_2`) stays `type: 'custom'` and is NOT converted to a `function` tool.
   - Under `customTools: 'functions'`, all custom tools (including `apply_patch`) convert to `type: 'function'`.
6. **Canonical-only tool field stripping**:
   - When `namespaceTools === 'functions'`, strips canonical-only fields (`defer_loading`) from tools in `body.tools` and `body.input[].additional_tools`.

## 3. Custom Tool & Dotted/Qualified Alias Round-Trip Restoration

Applies consistently to both JSON (`restoreJson`) and incremental SSE (`createStreamRewrite` / `createResponseTransform`):

1. **Order of operations**:
   - Outbound: namespace identity allocation runs while original declaration and selector kinds are intact, before custom-tool conversion.
   - Inbound: self-named namespace scrub → custom identity normalization → custom tool restoration (`function_call` → `custom_tool_call`, `fc_` → `ctc_`, `{ "input": "..." }` unwrapped) → namespace coordinate restoration → function argument schema repair.
2. **Dotted aliases**:
   - For an authorized non-`functions` namespace tool `(ns, name)`, `<ns>.<name>` is also accepted for restoration ONLY when:
     - neither `ns` nor `name` contains `__` (`dottedAliasIsUnambiguous`),
     - `<ns>.<name>` is not ambiguous across the whole original catalog,
     - `<ns>.<name>` is not declared as a bare wire tool name (so a bare `mcp.run` is never stolen),
     - the tool was authorized by `tool_choice` with matching kind.
   - Converted custom tools MUST recognize both their allocated wire name and their authorized dotted alias.
3. **Namespace-qualified provider echoes for converted custom tools**:
   - Providers may emit `function_call` items carrying an explicit `namespace` alongside:
     - the original tool name (`{ name: 'b', namespace: 'a' }`),
     - the allocated wire name (`{ name: 'a__b_2', namespace: 'a' }`), or
     - the dotted alias (`{ name: 'a.b', namespace: 'a' }`).
   - When `namespace` matches the tool's authorized original namespace, normalize and restore to `{ type: 'custom_tool_call', namespace: 'a', name: 'b', input: ... }` (deleting `arguments`).
   - Calls carrying a non-matching `namespace` (e.g., `namespace: 'other'`) or unrelated bare function names (e.g., `a__a__b_2` without `namespace`) MUST remain untouched.
4. **Explicit declared coordinate precedence**:
   - If a call carries an explicit `(namespace, name)` coordinate that matches an authorized declared namespace tool (for example `{ type: 'function_call', namespace: 'a', name: 'a__b_2' }` when `a` declares both custom `b` and function `a__b_2`), that explicit coordinate takes precedence over another tool's allocated alias spelling and MUST NOT be mis-restored.
5. **Incremental SSE streams**:
   - Across `response.output_item.added`, `response.function_call_arguments.delta`, `response.function_call_arguments.done`, and `response.output_item.done`, converted custom calls across wire, dotted, wire-qualified, dotted-qualified, and original-qualified spellings restore to `custom_tool_call` with `custom_tool_call_input` events (no raw `function_call_arguments.delta` leaks).

## 4. Logical-Name Conflict Guards

1. **Code Mode helper normalization guard**:
   - When bare `exec` (custom) is declared, helper names such as `apply_patch` normalize to `exec` ONLY when not declared in the catalog.
   - Declared-name guards MUST include BOTH original logical names (from the unlowered body) and lowered wire names (from the lowered body). Thus declaring `{ type: 'namespace', name: 'mcp', tools: [{ type: 'custom', name: 'apply_patch' }] }` (including inside `additional_tools`) retains `apply_patch` as a conflict guard and prevents a bare `apply_patch` call from being rerouted to `exec`.
2. **Same-name namespace conflict guard across lowered & original catalogs**:
   - Self-named namespace scrubbing checks BOTH the lowered catalog and the original catalog so lowering cannot erase a genuine same-name namespace conflict (e.g., `foo` + `{ type: 'namespace', name: 'foo', tools: [{ type: 'function', name: 'foo' }] }`).
   - Because custom tools may be lowered to `function_call` upstream, a same-name namespaced `custom` tool (e.g., `x__y.x__y` alongside lowered `x.y` -> `x__y`) blocks self-named scrubbing for `function_call` items as well as `custom_tool_call` items.

## 5. Selected-Tools-Only Self-Named Namespace Scrubbing

- Self-named echo repair strips `namespace` from `{ type: 'function_call' | 'custom_tool_call', name: x, namespace: x }` when bare `x` is authorized for that call kind and no active same-name namespace tool `(x, x)` conflicts.
- When `policy.namespaceTools === 'functions'`, same-name declarations coming from `type: 'namespace'` groups count as conflicts ONLY if `(namespace, name, kind)` is selected/authorized by the turn's namespace plan (`tool_choice` allows it, e.g., `'auto'`, `'required'`, or explicitly selects `{ namespace: 'x', name: 'x' }`). An unselected `namespace: x / x` MUST NOT block scrubbing of a selected bare `x`.
- Declarations carrying an inline `namespace` property directly on the tool spec (`{ type: 'custom', name: 'x', namespace: 'x' }`) are outside the namespace-group lowering plan and retain the conservative conflict guard.

## 6. Native-Namespace Schema Repair (`namespaceTools: 'native'`)

- When `namespaceTools === 'native'` and `repairFunctionArguments === true`:
  - Tool declarations are NOT flattened (the request body passes through unchanged).
  - Function argument repair schemas key on exact `(namespace, name)` coordinates rather than concatenated `ns__name` strings, so bare `files__read` (e.g., `value: number`) and namespaced `(files, read)` (e.g., `value: string`) each apply their own schema independently.
  - Integral floats (`2.0`) in `integer` fields coerce to integers (`2`); safe bare integers (`3`) in `string`-only fields coerce to strings (`"3"`); non-integral floats (`1.5`) remain untouched.
