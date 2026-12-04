# Product & Protocol Contract

This document defines the authoritative Smart Routing (`expiring` / Auto) three-tier rules and public module contracts in `src/`.

## 1. Three-Tier Static Default Classification (`src/provider-quota-source.mjs`)

- Tiers are `MODEL_GROUP_TIERS = ['primary', 'secondary', 'fallback']`, ranked `0` (`primary`), `1` (`secondary`), `2` (`fallback`) via `modelGroupTierRank(tier)`.
- `defaultModelGroupSourceTier({ agentKind?, providerId, agentDeviceId?, provider?, accountPayAsYouGo? })` determines a source's default tier solely from static source attributes (never jumping tiers due to a transient quota timeout):
  1. If `accountPayAsYouGo` is truthy → `'fallback'` (merged pay-as-you-go API key inside an account pool).
  2. If `agentDeviceId` is a provider share (`share:*`) → `'secondary'`.
  3. If `provider` is organization-managed (`provider.source === 'organization'`) OR `isByokProviderId(providerId)` (`/^byok-[a-z0-9][a-z0-9-]{0,185}$/`) → `'secondary'`.
  4. If `agentKind === 'acp'` OR `pluginEngineKeyFromProviderId(providerId) !== null` (`acp-plugin:<namespace>:<harness>`) → `'primary'`.
  5. When `provider` view is present:
     - Map `agentKind === 'cc'` → `'claude-code'`, otherwise pass `agentKind` (`'codex' | 'pi' | undefined`) as `agent`.
     - If `isKimiCodingProviderView(provider, agent)` OR `isOpenCodeGoProviderView(provider, agent)` OR `isZhipuCodingPlanProviderView(provider, agent)` → `'primary'`.
     - If `provider.auth?.method === 'none'` (local no-auth model such as Ollama) → `'primary'`.
     - If `isPayAsYouGoProvider(provider)` (`provider.access?.kind === 'api'` or `provider.id === 'xd'`) → `'fallback'`.
     - If `provider.access?.kind === 'subscription'` or `provider.auth?.method === 'oauth'` → `'primary'`.
     - If `provider.access?.kind === 'managed'` → `'secondary'`.
     - Otherwise → `'primary'`.
  6. Without `provider` view: if `providerId === 'xd'` → `'fallback'`, otherwise `'primary'`.

### Per-Engine Zhipu / GLM Coding Plan Detection (`isZhipuCodingPlanProviderView(view, agent?)`)

- Requires `view?.auth?.method === 'apiKey'`.
- If `view.zhipuCodingPlanUsageAgents` is a non-empty array whose elements are all valid runtime agents (`'claude-code' | 'codex' | 'pi'`):
  - Returns `agent ? agents.includes(agent) : true`.
- Otherwise, if `agent` is omitted (provider-wide summary):
  - Returns `view.zhipuCodingPlanUsage === true || Object.values(view.routing ?? {}).some(isZhipuCodingPlanRoute)`.
- Otherwise (`agent` is specified):
  - If `isZhipuCodingPlanRoute(view.routing?.[agent])` → `true`.
  - Legacy redacted fallback (old host that sent boolean `zhipuCodingPlanUsage: true` without `zhipuCodingPlanUsageAgents`): returns `true` ONLY when `view.zhipuCodingPlanUsage === true`, there is **exactly one** enabled route entry in `view.routing`, that single enabled entry is `agent`, AND `view.routing[agent]` has no explicit `upstream`. Multi-engine legacy redacted views MUST NOT assume every engine has a coding plan.

## 2. Six-Level 5h-Tight Placement Order & Trace Reasons (`src/pick.mjs`, `src/model-groups.mjs`)

For `strategy === 'expiring'`:

1. **Candidate facts & effective tier**:
   - `payAsYouGo = fact?.payAsYouGo === true && quota === null && !fact?.inner`.
   - `defaultTier = fact?.defaultTier ?? (payAsYouGo ? 'fallback' : 'primary')`.
   - `innerTier = candidate.tier ?? defaultTier`.
   - `outerTier = candidate.via?.tier ?? innerTier`.
   - Same-tier neutral score for unknown quota windows is `AUTO_UNKNOWN_QUOTA_SCORE = 0.78`.
2. **Strict 6-level placement order** among `ready` (usable & not quota-limited) candidates:
   1. `primary` not 5h-tight → `pickWithinTier(primaryRoomy)`
   2. `secondary` not 5h-tight → `pickWithinTier(secondaryRoomy)`; if any **enabled** (`!candidate.off`) peer in the pool has `tier === 'primary'` (even if disconnected/`available: false` or limited), winner `why` is `'secondaryFallback'`
   3. `primary` 5h-tight → `pickTightPool(primary)` (keeps burning non-exhausted primary before falling back to PAYG!)
   4. `secondary` 5h-tight → `pickTightPool(secondary)`; if any enabled peer has `tier === 'primary'`, winner `why` is `'secondaryFallback'`
   5. `fallback` not 5h-tight → `pickWithinTier(fallbackRoomy)`; if any enabled peer has `tier !== 'fallback'`, winner `why` is `picked.payAsYouGo ? 'paygFallback' : 'tierFallback'`
   6. `fallback` 5h-tight → `pickTightPool(fallback)`; if any enabled peer has `tier !== 'fallback'`, winner `why` is `picked.payAsYouGo ? 'paygFallback' : 'tierFallback'`
3. **Within-tier scoring (`pickWithinTier`)**:
   - Expiring surplus urgency `>= 2.0×` (adjusted by `effectiveRemainingTimeFactor`) sprints ahead of non-expiring peers within the same tier.
   - Otherwise scores `quotaScore + usageBonus - running * 0.30` and soft-rotates within `0.06`.
4. **Trace `state` and `why` for non-picked ready candidates** (under `strategy === 'expiring'`):
   - If `rowTier === 'fallback'` and any ready peer has `tier !== 'fallback'` → `{ state: 'standby', why: row.payAsYouGo ? 'paygReserve' : 'tierReserve' }`.
   - Else if `rowTier === 'secondary'` and any ready peer has `tier === 'primary' && !other.tight` → `{ state: 'standby', why: 'secondaryReserve' }`.
   - Else if `row.tight` and any ready peer has `!other.tight && (rowTier === 'fallback' || tierOf(other) !== 'fallback')` → `{ state: 'skipped', why: 'tight' }`.
   - Else if `rowTier === 'secondary'` and any ready peer has `tier === 'primary'` → `{ state: 'standby', why: 'secondaryReserve' }`.
   - Else → `{ state: 'standby', why: 'standby' }`.
5. **Config normalization & remote compatibility (`src/model-groups.mjs`)**:
   - `normalizeModelGroupsConfig` validates and retains `tier` (`'primary' | 'secondary' | 'fallback'`) on route `candidates`, `sourceRoutes[].sources`, and `autoSources[id]`.
   - `modelGroupResolveResultForRemote` maps new reasons for older peers while storing the true reason in `pickWhy`:
     - `secondaryFallback` → `'order'`
     - `secondaryReserve` → `'standby'`
     - `tierFallback` → `'order'`
     - `tierReserve` → `'standby'`
     - (alongside existing mappings such as `paygFallback` → `'order'`, `paygReserve` → `'standby'`).
   - `modelGroupResolveResultFromRemote` restores `why` from recognized `pickWhy` and removes `pickWhy`.

## 3. Merged-Provider Follow-Source vs Fixed-Tier Penetration (`src/model-groups.mjs`, `src/pick.mjs`)

- `expandMergedSources(route, config)` propagates the outer row's explicit `row.tier` onto `via.tier` (when defined).
- Two-stage selection for a merged row (`candidate.via`):
  1. **Inner stage**: selects one representative among the row's members using each member's `innerTier` (against inner enabled members). Non-winning members are benched.
  2. **Outer stage**: the representative competes in the outer route using `outerTier = candidate.via?.tier ?? innerTier`:
     - When `via.tier` is omitted ("follow source"), the row inherits the representative's effective `innerTier`.
     - When `via.tier` is set ("fixed tier"), the outer row competes at that fixed tier regardless of the representative's `innerTier`.
- **Benched-member reserve-rank inheritance**:
  - Reserve ranks: `paygReserve` / `tierReserve` = `2`, `secondaryReserve` = `1`, others = `0`.
  - If a benched inner member's inner outcome is `state: 'standby'`, the outer route uses `'expiring'`, and the row's representative was NOT picked and has an outer `standby` reason with strictly higher reserve rank than the benched member's inner `why`, the benched member inherits that outer reserve reason (converting `'paygReserve'` to `'tierReserve'` when `!row.payAsYouGo`) so previews never display a benched member ranked ahead of its row representative.

## 4. Per-Engine Tiering & Mixed PAYG Override Preservation (`src/resolver.mjs`, `src/provider-quota-source.mjs`)

1. **Per-candidate resolution (`createModelGroupResolver`)**:
   - For ACP plugin candidates, computes `defaultTier = defaultModelGroupSourceTier({ agentKind: 'acp', providerId, agentDeviceId })`.
   - For standard provider candidates, computes `defaultTier = defaultModelGroupSourceTier({ agentKind: candidate.agentKind, providerId, agentDeviceId, provider: view, accountPayAsYouGo: accountFact?.payAsYouGo })` and sets `payAsYouGo = defaultTier === 'fallback'`, passing `defaultTier` in candidate facts.
   - Thus a mixed provider with a coding plan on `claude-code` and PAYG on `pi` routes `cc` candidates as `'primary'` and `pi` candidates as `'fallback'` (even though the provider-wide summary is `'primary'`).
2. **Mixed-billing source tier control (`src/provider-quota-source.mjs`)**:
   - `resolveSourceDefaultTier(source, provider)`:
     - When `provider` has `agents` (e.g., `['claude-code', 'pi']`), computes `defaultModelGroupSourceTier` for each agent (`'claude-code'` → `'cc'`).
     - If all engines yield the same tier, returns that single uniform tier (falling back to provider-wide `defaultModelGroupSourceTier` if `agents` is empty/missing).
     - If engines yield **different** default tiers (mixed coding-plan + PAYG), returns `undefined` (representing "follow source").
   - `resolveTierControlState({ value, defaultTier })`:
     - `effective = value ?? defaultTier ?? 'follow'`.
     - `showFollow = defaultTier === undefined || value === defaultTier` (note: when catalog changes make `defaultTier` catch up to an existing saved override `value`, `showFollow` remains `true` so the override is preserved and an explicit `'follow'` option remains available to clear it).
     - `options = showFollow ? ['follow', 'primary', 'secondary', 'fallback'] : ['primary', 'secondary', 'fallback']`.
   - `applyTierControlSelection({ value, defaultTier }, next)`:
     - If `next === effective` → returns `value` unchanged.
     - If `next === 'follow'` OR (`!showFollow && next === defaultTier`) → returns `undefined` (clears override).
     - Otherwise → returns `next` (`'primary' | 'secondary' | 'fallback'`).
   - `retargetCandidateWithTier(previous, selected)`:
     - Preserves `previous.tier` ONLY when `selected.providerId === previous.providerId`, `(selected.agentDeviceId ?? undefined) === (previous.agentDeviceId ?? undefined)`, and `(selected.accountId ?? undefined) === (previous.accountId ?? undefined)`. Switching to another source drops `tier`.

## 5. Auto-Route Tier Sorting & Legacy Pool Tier Isolation (`src/source-routes.mjs`)

1. **Default tier sorting in `buildAutoSourceRoutes`**:
   - Before applying saved `autoSources`, stably sort own members by `modelGroupTierRank(defaultModelGroupSourceTier({ providerId: member.id, agentDeviceId: member.agentDeviceId, provider: member.view, accountPayAsYouGo: Boolean(member.account?.apiConnectionId) }))`, preserving original relative order within the same tier.
   - Saved `autoSources[id]` order, `off`, `weight`, and `tier` take precedence over the default order.
2. **Legacy whole-provider `tier` isolation in multi-account pools**:
   - When a saved `autoSources[id]` entry matches a flattened local account by **exact** `(providerId, accountId)`, apply its `tier` even if the account is a merged PAYG API key (`account.apiConnectionId` set).
   - When a legacy whole-provider entry (`{ providerId, tier }` without `accountId`) is inherited onto flattened local accounts — in BOTH `buildAutoSourceRoutes` AND `flattenManualSourceRoute` — inherit `tier` ONLY onto subscription accounts (`!account.apiConnectionId`). NEVER inherit a whole-provider `tier` onto a merged PAYG API key pool account (`account.apiConnectionId` truthy).
3. **Expansion propagation**:
   - `expandSourceRouteDetail` / `runnableProviderModels` propagates `source.tier` onto expanded `ModelGroupCandidate.tier`.

## 6. Remote Catalog Redaction (`src/remote-catalog.mjs`)

`redactProviderCatalogForTunnel(result, { sameAccountController, readZhipuCodingPlanAccountUsage })`:

- Always deletes incoming untrusted hints before recomputing: `zhipuCodingPlanUsage`, `zhipuCodingPlanUsageAgents`, `kimiCodingUsageAgents`, `opencodeGoUsageAgents`.
- For Zhipu/Z.AI GLM Coding Plan: ONLY when `sameAccountController && readZhipuCodingPlanAccountUsage && view.remoteInvocationEnabled === true && view.connected && !view.suspended && !view.removed && view.auth?.method === 'apiKey'`, filters `['claude-code', 'codex', 'pi']` with `isZhipuCodingPlanRoute(view.routing?.[agent])`; if non-empty, sets BOTH `rest.zhipuCodingPlanUsage = true` AND `rest.zhipuCodingPlanUsageAgents = zhipuAgents`.
- For Kimi Coding and OpenCode Go: filters `['claude-code', 'codex', 'pi']` with `isKimiCodingProvider(view, agent)` / `isOpenCodeGoProvider(view, agent)`; emits `kimiCodingUsageAgents` / `opencodeGoUsageAgents` only when non-empty.
- Projects `rest.routing = projectRoutingForDisplay(p.routing)` so no `upstream` URLs or credentials are ever leaked.
