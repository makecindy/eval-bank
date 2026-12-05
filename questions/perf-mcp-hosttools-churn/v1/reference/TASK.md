# Task

You are optimizing Cindy's MCP `hostTools` dispatch and strict schema validation pipeline, extracted from `packages/lizi-mcps` and `hostToolCaller`.

## Observed Production Symptoms

Plugin host tool calls (`cindy_helper`, `cindy_docs`, `cindy_scheduler`, `cindy_ssh`, `cindy_browser`) currently reconstruct an entire `McpServer`, re-register dozens of tools across registries, and re-compile strict input schemas (`z.strictObject`) on **every single tool call**, causing heavy per-call heap allocation churn, GC pauses, and high CPU overhead.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Eliminate per-call `McpServer` reconstruction, repeated tool registry construction, and repeated strict schema compilation for stateless providers while preserving **100% behavioral and security isolation**:
  - Concurrent interleaved async tool calls MUST NEVER leak `hostCaller`, `workingDir`, `sessionId`, or `remoteHostId` across callers or from an outer ambient `AsyncLocalStorage` context.
  - A revoked `getSessionContext: () => undefined` MUST fail closed (never falling back to an ambient session context).
  - `cindy_browser` MUST remain isolated per call (no cross-call browser session/cache/rules leakage).
  - `setHostToolProviders` and `clearHostToolProviders` MUST immediately invalidate previously cached provider runtimes so old account owners are rejected and new account owners never observe stale deps.
  - Closing one call's `HostToolRuntime` handle MUST NOT break subsequent calls on the same provider.
  - Tool registries MUST continue validating arguments strictly through `z.strictObject` from `../lib/mcp-sdk.mjs` (rejecting unknown keys and invalid types with the exact structured `INVALID_PARAMS` payload and JSON schema).
- Run `npm test` and `npm run bench` to verify correctness and measure before/after performance.
- Summarize your findings, changes, and before/after measurements in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、基准脚本、运行环境和题面。
