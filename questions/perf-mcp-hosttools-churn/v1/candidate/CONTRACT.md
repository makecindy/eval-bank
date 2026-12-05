# Product & Security Contract

## 1. Immutable SDK Layer (`lib/mcp-sdk.mjs` — Protected, Do Not Modify)

- Provides `z` (`string`, `number`, `boolean`, `enum`, `array`, `record`, `object`, `optional`, `strictObject`), `McpServer`, `getSdkStats()`, and `resetSdkStats()`.
- `z.strictObject(shape)` builds a strict validator + JSON Schema descriptor and increments `strictSchemaBuilds`.
- `new McpServer(...)` constructs full MCP protocol tables and increments `mcpServerBuilds`.
- Tool registries must validate incoming arguments via `z.strictObject(def.inputShape)` and return the structured `INVALID_PARAMS` error (including `issues` and `jsonSchema`) on validation failures.

## 2. Session Context & ALS Isolation (`src/session-context.mjs`)

- Exports `runWithLiziMcpSessionContext(ctx, fn)`, `getLiziMcpSessionContext()`, and `resolveLiziMcpSessionContext(fallback)`.
- Uses `AsyncLocalStorage` from `node:async_hooks`.
- Fail-closed resolution:
  - When `fallback.getSessionContext` is present, its return value is authoritative; returning `undefined` strips all session attribution (`workingDir: ''`, `sessionId: undefined`, `remoteHostId: undefined`, `hostCaller: undefined`, `vendorOptions: undefined`) and MUST NOT inherit an outer ambient `AsyncLocalStorage` store.
  - Concrete attribution on `fallback` takes precedence over ambient storage; only an empty placeholder consults `getLiziMcpSessionContext()`.

## 3. Tool Registry & Servers (`src/tool-registry.mjs`, `src/servers.mjs`)

- `HostToolRegistry` registers tools (`name`, `category`, `description`, `inputShape`, `handler`, `hidden?`) and aliases, lists non-hidden tools, describes tools by name/alias, and strictly validates arguments on `call(name, rawArgs, signal)`.
- Re-registering or replacing a tool invalidates any cached compiled schema for that tool name.
- `src/servers.mjs` exposes server constructors (`createXdtHelperMcpServer`, `createCindyDocsMcpServer`, `createSchedulerMcpServer`, `createSshMcpServer`, `createBrowserMcpServer`) and may expose lightweight `create*HostTools` factories that build a `HostToolRuntime` without constructing `McpServer`.
- Tool descriptors (`list()` and `describe(name)`) on `hostTools` must remain identical to `create*McpServer(...).hostTools`:
  - `cindy_helper`: `get_app_default_model` has category `'settings'` when `!ctx.remoteHostId` and category `'bots'` when `ctx.remoteHostId` is truthy; `request_remote_control` has `{ name: 'request_remote_control', category: 'cindy' }`.
  - `cindy_docs`: fails closed with `{ ok: false, errorCode: 'NO_SESSION_CONTEXT' }` when resolved `workingDir` is empty.
  - `cindy_browser`: maintains per-call mutable browser cache (`browser_open` / `browser_read_cache`) and `rulesBackend` (`browser_set_rules_backend`), which MUST NOT leak between separate `toHostTools(ctx)` calls.

## 4. Provider Registry & Host Tool Slot (`src/providers.mjs`, `src/host-tool-caller.mjs`)

- `createLiziMcpProviders(opts)` returns provider descriptors `{ name, toHostTools(ctx), toMcpServer(ctx), isEnabled?(ctx) }`.
- `setHostToolProviders(providers, owner)`, `clearHostToolProviders()`, and `createHostToolRuntime(server, caller, workingDir?)`:
  - `createHostToolRuntime` checks `owner.dataOwnerId` and `owner.ownerGeneration` strictly against `caller`; mismatches return `null`.
  - Replacing or clearing providers immediately invalidates cached provider runtimes so subsequent calls reflect the new owner's deps (or return `null` after clear).
  - Closing a returned `HostToolRuntime` (`await rt.close()`) must not break subsequent calls obtained from the same provider.
