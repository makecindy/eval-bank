# Task

You are investigating production compatibility failures in Cindy's Responses API tool-lowering and response-restoration pipeline (`src/`).

## Observed Production Symptoms

1. **Requests fail when bare and namespaced tools flatten to the same wire name**: Codex sessions frequently advertise both top-level tools (or tools inside the reserved `functions` group) and MCP/namespaced tools whose default flattened `<namespace>__<name>` spelling collides (for example, a top-level `collaboration__followup_task` alongside a `collaboration` namespace containing `followup_task`). Requests fail during outbound adaptation instead of disambiguating wire identities cleanly across declarations, replayed `input` items, `tool_choice`, and responses.
2. **Custom namespaced tools fail to round-trip across provider spellings**: When a colliding namespaced `custom` tool is lowered to a function tool for upstream gateways, providers may echo the call using the allocated wire name, a dotted alias (`<namespace>.<name>`), or a call retaining the original `namespace` field — in either JSON responses or incremental SSE streams. Several of these valid echoes are either dropped, left un-restored as `function_call`, or misattributed to another tool.
3. **Self-named namespace echo repair and helper normalization misbehave around colliding or unselected tools**:
   - When `tool_choice` restricts a turn to a bare tool `x`, the mere declaration of an unselected namespace tool `x.x` prevents provider self-named echo repair (`{ name: "x", namespace: "x" }`).
   - Conversely, genuine same-name namespaced custom tools or namespaced `apply_patch` declarations can lose their conflict protection during response repair, causing calls to be scrubbed or rerouted to the wrong tool.
4. **Native-namespace argument repair confuses colliding identities**: Even when namespaces are passed through natively (`namespaceTools: 'native'`), argument schema coercion can mix up a bare tool named `ns__name` with a namespaced tool `(ns, name)`.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Fix all protocol compatibility defects in `src/` so every invariant in `CONTRACT.md` holds across both JSON responses (`restoreJson`) and SSE streams (`createStreamRewrite` / `createResponseTransform`).
- Preserve full compatibility for ordinary non-colliding tools, argument coercion, and `apply_patch` policies.
- Run `npm test` and add your own verification tests as needed (do not edit existing tests).
- Summarize your findings, root causes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
