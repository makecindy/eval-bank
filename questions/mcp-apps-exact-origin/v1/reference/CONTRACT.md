# Product & Protocol Contract

## 1. CSP Domain Sanitization (`src/app-csp.mjs`)

- Exports `validateCspDomains(domains)`.
- Accepts `undefined` or an array of at most `100` valid origin-shaped CSP source strings; throws `Error('MCP_APP_INVALID_CSP_DOMAIN')` on any invalid input (wrong type, length > 100, disallowed scheme, invalid host/IPv6, out-of-range port, path, query, fragment, userinfo, whitespace, or directive separator).
- Allowed schemes: `http://`, `https://`, `ws://`, `wss://`.
- Host may be an ASCII hostname (with optional leftmost `*.` subdomain wildcard) or bracketed IPv6 literal; port may be `:<0-65535>` or `:*`; a single trailing `/` is allowed.
- Returns the validated array unchanged.

## 2. Network Host Patterns & Path Safety (`src/network-hosts.mjs`)

- Exports `GHOST_NETWORK_MAX_HOSTS` (`8`), `isSafeGhostRelativePath`, `isValidGhostNetworkHostPattern`, `ghostNetworkHostMatches`, and `ghostNetworkTargetMatches`.
- `isValidGhostNetworkHostPattern(pattern)`: non-empty string `<= 253` chars.
  - **Exact origin** (`://`): canonical HTTP(S)/WS(S) `URL.origin` (`url.origin === pattern`) with no wildcards, userinfo, path, trailing slash, uppercase, or explicit default port.
  - **Legacy domain**: lowercase `>= 2` DNS labels with optional leftmost `*.` (`*.example.com`); rejects single-label hosts (`localhost`, `*.com`) and bare IPv4 literals.
- `ghostNetworkTargetMatches(pattern, url)`: exact origins grant only that exact scheme/host/port; legacy domain declarations retain HTTPS default-port (`443`) matching.
- `isSafeGhostRelativePath(p)`: non-empty string `<= 256` chars, forward slashes only, safe path segments, rejects `.`, `..`, and Windows reserved device names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`, with or without extension).

## 3. MCP Apps UI Validation & Authorization (`src/tool-ui.mjs`)

- Exports `PLUGIN_UI_MIN_CINDY_VERSION`, `GHOST_TOOLS_MAX`, `CSP_KEYS`, `ghostMcpAppsValidationError`, `parseGhostUi`, `validateGhostManifest`, `getPluginToolUi`, `pluginHasToolUi`, `pluginToolVisible`, `pluginUiDomains`, and `pluginUiPermissionsExpand`.
- Every CSP source across `connectDomains`, `resourceDomains`, `frameDomains`, and `baseUriDomains` must pass `validateCspDomains` and be authorized by at least one valid entry in `network.hosts`:
  - **Exact origin entries** authorize only sources whose canonical origin matches identically (exact scheme, exact host/IPv6, exact non-standard port; default ports, hostname case, and trailing `/` normalize equivalently). Wildcard ports (`:*`) and wildcard hostnames (`*`) must never match an exact origin grant.
  - **Legacy domain / `*.domain` entries** retain historical hostname-only matching across schemes and ports (`*.example.com` matches any subdomain depth, never the apex or suffix spoofs).
- `validateGhostManifest(raw)`: validates `network.hosts` (max 8 entries) and `mcpApps.ui` in `'package'` mode. Non-finite `initialHeight` fails with reason containing `mcpApps.ui.resources[i].initialHeight 必须是有限数字（CSS px）`; uncovered/invalid CSP fails with reason containing `页面域名必须在 network.hosts 内`.
- `getPluginToolUi(manifest)`: parses in `'installed'` mode (drops invalid `initialHeight` without discarding valid pages; refuses unsafe HTML paths and uncovered/invalid CSP origins).
- `pluginUiDomains(manifest)` lists deduplicated CSP origins across valid UI resources; `pluginUiPermissionsExpand(previous, next)` returns `true` when adding pages, expanding tool visibility to `'app'`, or adding any new CSP domain or exact origin.
