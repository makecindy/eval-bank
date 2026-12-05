# Product & Protocol Contract

This contract defines the authoritative three-tier Smart Routing (`expiring` / Auto) semantics and public interfaces across `src/`.

## 1. Static Three-Tier Default Classification (`src/provider-quota-source.mjs`)

- Exports `MODEL_GROUP_TIERS = ['primary', 'secondary', 'fallback']`, `modelGroupTierRank(tier)` (`0`/`1`/`2`), `defaultModelGroupSourceTier({ agentKind?, providerId, agentDeviceId?, provider?, accountPayAsYouGo? })`, and `isZhipuCodingPlanProviderView(view, agent?)`.
- Static default tier rules (never changing tier due to transient quota timeouts):
  - Merged pay-as-you-go API key accounts (`accountPayAsYouGo`) → `'fallback'`.
  - Shared providers (`agentDeviceId` starting with `share:`) → `'secondary'`.
  - Organization-managed providers (`provider.source === 'organization'`) or BYOK IDs (`byok-*`) → `'secondary'`.
  - ACP plugin engines (`agentKind === 'acp'` or `acp-plugin:*` provider IDs) → `'primary'`.
  - Standard providers (evaluated per engine when `agentKind` is given, mapping `'cc'` → `'claude-code'`; when `agentKind` is omitted, a provider is treated as a coding plan if any configured engine uses an official coding plan):
    - Official coding plans (Kimi Coding, OpenCode Go, Zhipu/Z.AI GLM Coding Plan) or local no-auth (`auth.method === 'none'`) → `'primary'`.
    - Pay-as-you-go (`access.kind === 'api'` or `providerId === 'xd'`) → `'fallback'`.
    - Subscriptions (`access.kind === 'subscription'` or `auth.method === 'oauth'`) → `'primary'`.
    - Managed (`access.kind === 'managed'`) → `'secondary'`; otherwise `'primary'`.
- `isZhipuCodingPlanProviderView(view, agent?)`: requires `auth.method === 'apiKey'`; prefers per-engine `zhipuCodingPlanUsageAgents` when present, falls back to per-engine routing inspection, and honors legacy boolean `zhipuCodingPlanUsage` for a specific `agent` ONLY when that agent is the sole enabled route without an explicit `upstream` (never promoting multi-engine redacted views blindly).

## 2. Six-Level Auto Selection & Wire Compatibility (`src/pick.mjs`, `src/model-groups.mjs`)

- Neutral unknown-quota score within a tier is `AUTO_UNKNOWN_QUOTA_SCORE = 0.78`.
- For `strategy === 'expiring'`, pick among ready candidates in strict 6-level priority order:
  1. `primary` roomy → 2. `secondary` roomy → 3. `primary` 5h-tight → 4. `secondary` 5h-tight → 5. `fallback` roomy → 6. `fallback` 5h-tight.
- Within a tier, preserve expiring-surplus sprint (`>= 2.0×`), `quotaScore + usageBonus - running * 0.30`, and `0.06` soft rotation.
- **Trace reasons (`state` / `why`)**:
  - When a `secondary` winner is chosen while any enabled (`!off`) `primary` peer exists (even disconnected or limited) → `why: 'secondaryFallback'`.
  - When a `fallback` winner is chosen while any enabled non-`fallback` peer exists → `why: 'paygFallback'` (if PAYG) or `'tierFallback'` (otherwise).
  - Non-picked ready candidates report `standby` (`paygReserve` / `tierReserve` for `fallback` below non-`fallback`; `secondaryReserve` for `secondary` below `primary`; otherwise `standby`) or `skipped` (`why: 'tight'` when 5h-tight and a roomy peer with higher priority in the 6-level order is ready — e.g. `secondary` roomy over `primary` 5h-tight, or `fallback` roomy over `fallback` 5h-tight).
- `normalizeModelGroupsConfig` validates and retains `tier` on route candidates, `sourceRoutes[].sources`, and `autoSources[id]`.
- `modelGroupResolveResultForRemote` downgrades new reasons for older peers while storing the true reason in `pickWhy`: `secondaryFallback` / `tierFallback` → `'order'`, `secondaryReserve` / `tierReserve` → `'standby'` (alongside existing `payg*` mappings); `modelGroupResolveResultFromRemote` restores `why` from recognized `pickWhy` and deletes `pickWhy`.

## 3. Merged-Provider Routes (`src/model-groups.mjs`, `src/pick.mjs`)

- `expandMergedSources` preserves an outer row's explicit `tier` on `via.tier`.
- Merged rows select an inner representative using each member's effective tier, then compete in the outer route at `via.tier` (fixed tier) if set or the representative's effective tier ("follow source") otherwise.
- When the row's representative is not picked in an `'expiring'` outer route and receives an outer `standby` reserve reason ranked higher (`paygReserve`/`tierReserve` = 2, `secondaryReserve` = 1) than a benched inner member's `standby` reason, the benched member inherits the outer reserve reason (mapping `paygReserve` → `tierReserve` for non-PAYG members).

## 4. Per-Engine Tiering & Tier Controls (`src/resolver.mjs`, `src/provider-quota-source.mjs`)

- `createModelGroupResolver` computes `defaultTier` per candidate using its `agentKind` (and sets `payAsYouGo = defaultTier === 'fallback'`), so mixed coding-plan/PAYG providers route each engine at its own tier.
- `resolveSourceDefaultTier(source, provider)`: returns the uniform default tier across `provider.agents`, or `undefined` ("follow source") when engines disagree.
- `resolveTierControlState({ value, defaultTier })`: returns `{ effective, showFollow, options }`; shows `'follow'` whenever `defaultTier === undefined` OR an explicit saved override `value` now equals `defaultTier` (preserving an explicit clear path).
- `applyTierControlSelection({ value, defaultTier }, next)`: no-op if `next === effective`; returns `undefined` when clearing to `'follow'` or matching default without `'follow'` shown; otherwise returns `next`.
- `retargetCandidateWithTier(previous, selected)`: preserves `previous.tier` only when `providerId`, `agentDeviceId`, and `accountId` are all unchanged; otherwise clears `tier`.

## 5. Source Routes & Multi-Account Pool Isolation (`src/source-routes.mjs`)

- `buildAutoSourceRoutes` stably orders default members by default tier rank before applying saved `autoSources` overrides.
- Exact `(providerId, accountId)` saved overrides apply to that exact account (including merged PAYG keys). Legacy whole-provider `{ providerId, tier }` overrides inherit ONLY onto subscription accounts (`!account.apiConnectionId`) in both `buildAutoSourceRoutes` and `flattenManualSourceRoute` — never onto merged PAYG API key pool members.
- `expandSourceRouteDetail` / `runnableProviderModels` propagates `source.tier` onto expanded candidates.

## 6. Remote Catalog Redaction (`src/remote-catalog.mjs`)

- `redactProviderCatalogForTunnel(result, { sameAccountController, readZhipuCodingPlanAccountUsage })`:
  - Always strips untrusted incoming `zhipuCodingPlanUsage`, `zhipuCodingPlanUsageAgents`, `kimiCodingUsageAgents`, `opencodeGoUsageAgents` before recomputing.
  - Emits `zhipuCodingPlanUsage: true` and per-engine `zhipuCodingPlanUsageAgents` ONLY when `sameAccountController && readZhipuCodingPlanAccountUsage` and the provider is active, remote-enabled, connected, API-key authenticated, and has at least one official GLM coding-plan engine route.
  - Emits `kimiCodingUsageAgents` / `opencodeGoUsageAgents` per engine when non-empty, and projects `routing` for display without leaking `upstream` URLs or credentials.
