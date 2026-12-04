# Task

You are fixing an MCP Apps security & protocol bug in Cindy's plugin manifest validator (`src/tool-ui.mjs`, `src/app-csp.mjs`, `src/network-hosts.mjs`).

## Observed Production Symptoms

1. **Valid exact-origin MCP Apps manifests are rejected**: Plugin manifests are allowed to declare exact HTTP(S)/WS(S) origins in `network.hosts` (for example `http://127.0.0.1:48731`, `ws://127.0.0.1:48731`, `https://api.example.com:8443`, `wss://stream.example.com`, `http://[::1]:8080`). However, `parseGhostUi` only extracts hostnames and compares them against hostname patterns, so valid MCP Apps pages referencing declared exact origins in `csp.connectDomains` / `csp.resourceDomains` are rejected at install and runtime.
2. **Installation consent diff silently drops exact-origin page expansions**: Because `getPluginToolUi` returns `undefined` for manifests whose page CSP uses an exact origin in `network.hosts`, `pluginUiDomains` and `pluginUiPermissionsExpand` fail to recognize newly added exact-origin CSP permissions.
3. **Security boundary requirements when enabling exact origin matching**:
   - Wildcard ports (`:*`, e.g., `wss://stream.example.com:*`, `ws://127.0.0.1:*`) must **never** bypass an exact origin grant (even when a `:443` placeholder is used during URL parsing).
   - Wildcard hostnames (`https://*.example.com`) must **never** match an exact origin grant.
   - Scheme, host (including IPv6 literals), and non-standard port must all match strictly (with canonical default-port and case normalization).
   - Legacy domain (`api.example.com`) and wildcard-subdomain (`*.example.com`) declarations in `network.hosts` must retain full backward compatibility.

## Requirements

- Read `CONTRACT.md` and `ENVIRONMENT.md` before making changes.
- Implement exact-origin CSP authorization matching and preserve all security, compatibility, sanitization, and consent-diff invariants specified in `CONTRACT.md`.
- Run `npm test` (and add thorough verification tests if helpful) to confirm your fix.
- Record your root-cause findings, changes, and verification results in `BUGS_FOUND.md`.

允许修改的源码范围：仅限 `src/` 目录下的源码文件；可新增测试，不修改已有测试、运行环境和题面。
