# Product & Protocol Contract

## 1. CSP Domain Sanitization (`src/app-csp.mjs`)

- Exports `validateCspDomains(domains)`.
- Accepts `undefined` or an array of at most `100` strings; throws `Error('MCP_APP_INVALID_CSP_DOMAIN')` otherwise.
- Every CSP source must strictly match an origin-shaped source:
  - Allowed schemes: `http://`, `https://`, `ws://`, `wss://` only (reject `javascript:`, `data:`, `file:`, `ftp:`, etc.).
  - Host: optional leftmost `*.` subdomain wildcard + ASCII hostname (`[a-zA-Z0-9.-]+`) or bracketed IPv6 literal (`[[a-fA-F0-9:]+]`).
  - Port: optional `:<0-65535>` or `:*`.
  - Optional single trailing `/`.
  - Rejects paths (`/api`), query strings (`?a=1`), fragments (`#top`), userinfo (`user:pass@`), whitespace, quotes, CSP directives (`;`), or invalid ports (`> 65535`).
- Returns the validated array of strings unchanged.

## 2. Network Host Patterns & Path Safety (`src/network-hosts.mjs`)

- Exports `GHOST_NETWORK_MAX_HOSTS` (`8`), `isSafeGhostRelativePath`, `isValidGhostNetworkHostPattern`, `ghostNetworkHostMatches`, and `ghostNetworkTargetMatches`.
- `isValidGhostNetworkHostPattern(pattern)`:
  - Non-empty string `<= 253` chars.
  - **Exact origin** (`pattern.includes('://')`):
    - Must parse as a `URL` with `protocol` in `['http:', 'https:', 'ws:', 'wss:']`.
    - Must already be in canonical `URL.origin` form (`url.origin === pattern`) — rejecting uppercase, trailing `/`, paths, query/fragment, explicit default ports (`:443` for `https:`/`wss:`, `:80` for `http:`/`ws:`), wildcard ports (`:*`), wildcard hosts (`*`), and userinfo (`username`/`password`).
  - **Legacy domain pattern** (`!pattern.includes('://')`):
    - Lowercase DNS labels (`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`), optional leftmost `*.` (`*.example.com`).
    - At least 2 labels after stripping optional `*.` (rejects bare TLDs and single-label hosts like `localhost` or `*.com`).
    - Rejects all-numeric labels (bare IPv4 addresses without scheme).
- `isSafeGhostRelativePath(p)`:
  - Non-empty string `<= 256` chars, no backslashes (`\`), segments match `^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$`, rejects `.`, `..`, and Windows reserved names (`con`, `prn`, `aux`, `nul`, `com1`–`com9`, `lpt1`–`lpt9`, with or without extension).

## 3. MCP Apps UI Validation & Exact Origin Matching (`src/tool-ui.mjs`)

- Exports `PLUGIN_UI_MIN_CINDY_VERSION`, `GHOST_TOOLS_MAX`, `CSP_KEYS`, `ghostMcpAppsValidationError`, `parseGhostUi`, `validateGhostManifest`, `getPluginToolUi`, `pluginHasToolUi`, `pluginToolVisible`, `pluginUiDomains`, and `pluginUiPermissionsExpand`.
- **CSP Origin vs `network.hosts` Authorization (`parseGhostUi`)**:
  - Every origin across `csp.connectDomains`, `csp.resourceDomains`, `csp.frameDomains`, and `csp.baseUriDomains` is first validated by `validateCspDomains` and then must match at least one pattern in `network.hosts`:
  - **When `pattern` is an exact origin (`pattern.includes('://')`)**:
    - Must reject wildcard ports (`:*`, with or without trailing `/`) — e.g. `wss://stream.example.com:*`, `https://api.example.com:*`, `ws://127.0.0.1:*`, `http://127.0.0.1:*` must **never** match an exact origin grant even if a `:443` placeholder is used during URL parsing.
    - Must reject wildcard hostnames (`hostname.includes('*')`, e.g. `https://*.example.com`).
    - Must match canonical `url.origin === pattern`:
      - Exact scheme (`ws://` does NOT match `http://`).
      - Exact host (`127.0.0.1` does NOT match `localhost`; IPv6 literals canonicalize via `URL.origin`, e.g. `http://[::1]:8080`).
      - Exact port preservation: non-standard ports must match identically (`:8443` matches `:8443`, NOT `:8444` or default port; `:48731` does NOT match `:48732`; `[::1]:8080` does NOT match `[::1]:8081`).
      - Default port & case/trailing-slash equivalence: `wss://stream.example.com` matches `wss://stream.example.com`, `wss://stream.example.com:443`, and `wss://STREAM.example.com/`; `http://127.0.0.1` matches `http://127.0.0.1:80`.
  - **When `pattern` is a legacy domain or `*.domain` (`!pattern.includes('://')`)**:
    - Preserves historical hostname-only matching:
      - Bare domain (`api.example.com`): matches exact lowercase hostname regardless of scheme/port (`https://api.example.com`, `wss://api.example.com:9999`, `https://api.example.com:*`).
      - Wildcard domain (`*.example.com`): matches any depth of subdomain (`https://a.example.com`, `https://a.b.example.com`, `https://*.example.com`), while rejecting the bare apex (`https://example.com`) and suffix spoofs (`https://evil-example.com`).
- **Manifest, Historical Read & Consent-Diff Invariants**:
  - `validateGhostManifest(raw)`: validates `network.hosts` (max 8 entries via `isValidGhostNetworkHostPattern`) and `mcpApps.ui` in `'package'` mode. Invalid `initialHeight` (non-finite number) fails with `mcpApps.ui.resources[i].initialHeight 必须是有限数字（CSS px）`; invalid UI/CSP fails with reason containing `页面域名必须在 network.hosts 内`.
  - `getPluginToolUi(manifest)`: parses `mcpApps.ui` in `'installed'` mode (strips invalid `initialHeight` hint without discarding the page; refuses unsafe relative HTML paths and uncovered CSP origins).
  - `pluginUiDomains(manifest)`: returns deduplicated list of all CSP origins across valid UI resources.
  - `pluginUiPermissionsExpand(previous, next)`: returns `true` when adding a new page, adding a new CSP domain or exact origin (even when `network.hosts` already contains that exact origin), or expanding tool visibility to `'app'`.
