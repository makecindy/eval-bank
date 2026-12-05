import { validateCspDomains } from './app-csp.mjs';
import {
  GHOST_NETWORK_MAX_HOSTS,
  isSafeGhostRelativePath,
  isValidGhostNetworkHostPattern,
} from './network-hosts.mjs';

export const PLUGIN_UI_MIN_CINDY_VERSION = '0.1.122-beta';
export const GHOST_TOOLS_MAX = 64;
export const CSP_KEYS = ['connectDomains', 'resourceDomains', 'frameDomains', 'baseUriDomains'];

const object = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const safeKey = (key) =>
  /^[a-z][a-z0-9_-]{0,63}$/.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
const invalidInitialHeight = (value) => value !== undefined && !Number.isFinite(value);

export function ghostMcpAppsValidationError(raw) {
  if (object(raw) && object(raw.ui) && Array.isArray(raw.ui.resources) && raw.ui.resources.length <= 16) {
    const index = raw.ui.resources.findIndex(
      (resource) => object(resource) && invalidInitialHeight(resource.initialHeight),
    );
    if (index >= 0) return `mcpApps.ui.resources[${index}].initialHeight 必须是有限数字（CSS px）`;
  }
  return 'mcpApps.ui 页面或工具声明无效，页面域名必须在 network.hosts 内';
}

export function parseGhostUi(
  raw,
  tools,
  hosts,
  safePath = isSafeGhostRelativePath,
  source = 'package',
) {
  if (
    !object(raw) ||
    !Array.isArray(raw.resources) ||
    !object(raw.tools) ||
    (!raw.resources.length && !Object.keys(raw.tools).length) ||
    raw.resources.length > 16 ||
    Object.keys(raw.tools).length > GHOST_TOOLS_MAX
  ) {
    return null;
  }

  const uris = new Set();
  let resources = raw.resources;

  for (const [index, resource] of raw.resources.entries()) {
    if (
      !object(resource) ||
      typeof resource.uri !== 'string' ||
      !resource.uri.startsWith('ui://') ||
      resource.uri.length <= 5 ||
      /[\s\x00-\x1f\x7f]/.test(resource.uri) ||
      uris.has(resource.uri) ||
      !safePath(resource.file) ||
      typeof resource.file !== 'string' ||
      !/\.html?$/i.test(resource.file) ||
      (resource.prefersBorder !== undefined && typeof resource.prefersBorder !== 'boolean') ||
      (resource.hostFullscreenButton !== undefined &&
        typeof resource.hostFullscreenButton !== 'boolean') ||
      (resource.domain !== undefined && typeof resource.domain !== 'string')
    ) {
      return null;
    }

    if (invalidInitialHeight(resource.initialHeight)) {
      if (source === 'package') return null;
      if (resources === raw.resources) resources = raw.resources.slice();
      const { initialHeight: _ignored, ...page } = resource;
      resources[index] = page;
    }

    uris.add(resource.uri);

    if (
      resource.permissions !== undefined &&
      (!object(resource.permissions) ||
        Object.entries(resource.permissions).some(
          ([key, value]) =>
            !['camera', 'microphone', 'geolocation', 'clipboardWrite'].includes(key) ||
            !object(value) ||
            Object.keys(value).length > 0,
        ))
    ) {
      return null;
    }

    if (resource.csp !== undefined) {
      if (!object(resource.csp)) return null;
      for (const key of CSP_KEYS) {
        const domains = resource.csp[key];
        if (domains !== undefined && (!Array.isArray(domains) || domains.some((v) => typeof v !== 'string'))) {
          return null;
        }
        try {
          const origins = validateCspDomains(domains);
          for (const origin of origins) {
            const wildcardPort = /:\*\/?$/.test(origin);
            const url = new URL(origin.replace(/:\*(\/?)$/, ':443$1'));
            const hostname = url.hostname.toLowerCase();
            if (
              !hosts.some((pattern) => {
                // network.hosts validates exact origins in canonical URL.origin form.
                // Do not let the wildcard-port placeholder match an exact grant.
                if (pattern.includes('://')) {
                  return !wildcardPort && !hostname.includes('*') && pattern === url.origin;
                }
                // Keep historical hostname-only matching for domain declarations.
                return (
                  hostname === pattern ||
                  (pattern.startsWith('*.') &&
                    hostname.endsWith(pattern.slice(1)) &&
                    hostname.length > pattern.length - 1)
                );
              })
            ) {
              return null;
            }
          }
        } catch {
          return null;
        }
      }
    }
  }

  const names = new Set(tools.map((tool) => tool.name));
  for (const [name, link] of Object.entries(raw.tools)) {
    if (
      !safeKey(name) ||
      !names.has(name) ||
      !object(link) ||
      (link.resourceUri !== undefined &&
        (typeof link.resourceUri !== 'string' || !uris.has(link.resourceUri))) ||
      (link.visibility !== undefined &&
        (!Array.isArray(link.visibility) ||
          !link.visibility.length ||
          link.visibility.some((v) => v !== 'model' && v !== 'app')))
    ) {
      return null;
    }
  }

  return resources === raw.resources ? raw : { ...raw, resources };
}

export function validateGhostManifest(raw) {
  if (!object(raw)) return { ok: false, reason: 'manifest 必须是对象' };
  if (raw.schemaVersion !== undefined && raw.schemaVersion !== 3) {
    return { ok: false, reason: '仅支持 schemaVersion 3' };
  }
  const tools = raw.tools ?? [];
  if (!Array.isArray(tools) || tools.some((t) => !object(t) || typeof t.name !== 'string')) {
    return { ok: false, reason: 'tools 声明无效' };
  }
  let hosts = [];
  if (raw.network !== undefined) {
    if (!object(raw.network)) return { ok: false, reason: 'network 声明无效' };
    if (raw.network.hosts !== undefined) {
      if (
        !Array.isArray(raw.network.hosts) ||
        raw.network.hosts.length > GHOST_NETWORK_MAX_HOSTS ||
        raw.network.hosts.some((h) => !isValidGhostNetworkHostPattern(h))
      ) {
        return { ok: false, reason: 'network.hosts 包含无效域名或 origin' };
      }
      hosts = raw.network.hosts;
    }
  }
  if (raw.mcpApps !== undefined) {
    if (!object(raw.mcpApps)) return { ok: false, reason: ghostMcpAppsValidationError(raw.mcpApps) };
    if (raw.mcpApps.ui !== undefined) {
      const ui = parseGhostUi(raw.mcpApps.ui, tools, hosts, isSafeGhostRelativePath, 'package');
      if (!ui) return { ok: false, reason: ghostMcpAppsValidationError(raw.mcpApps) };
    }
  }
  return { ok: true, manifest: raw };
}

/** Only valid declarations grant page authority, including on historical read paths. */
export function getPluginToolUi(manifest) {
  if (!object(manifest)) return undefined;
  if ((manifest.schemaVersion !== undefined && manifest.schemaVersion !== 3) || !object(manifest.mcpApps)) {
    return undefined;
  }
  const tools = manifest.tools ?? [];
  const hosts = object(manifest.network) ? manifest.network.hosts ?? [] : [];
  if (
    !Array.isArray(tools) ||
    tools.some((tool) => !object(tool) || typeof tool.name !== 'string') ||
    !Array.isArray(hosts) ||
    hosts.some((host) => typeof host !== 'string')
  ) {
    return undefined;
  }
  return parseGhostUi(manifest.mcpApps.ui, tools, hosts, isSafeGhostRelativePath, 'installed') ?? undefined;
}

export function pluginHasToolUi(manifest) {
  return Boolean(getPluginToolUi(manifest));
}

export function pluginToolVisible(manifest, name, audience) {
  const link = getPluginToolUi(manifest)?.tools[name];
  return link ? !link.visibility || link.visibility.includes(audience) : audience === 'model';
}

export function pluginUiDomains(manifest) {
  return [
    ...new Set(
      (getPluginToolUi(manifest)?.resources ?? []).flatMap((resource) =>
        CSP_KEYS.flatMap((key) => resource.csp?.[key] ?? []),
      ),
    ),
  ];
}

export function pluginUiPermissionsExpand(previous, next) {
  const previousUi = getPluginToolUi(previous);
  const nextUi = getPluginToolUi(next);
  const remaining = [...(previousUi?.resources ?? [])];
  for (const resource of [...(nextUi?.resources ?? [])].sort(
    (a, b) =>
      Number(previousUi?.resources.some((old) => old.uri === b.uri)) -
      Number(previousUi?.resources.some((old) => old.uri === a.uri)),
  )) {
    let index = remaining.findIndex((old) => old.uri === resource.uri);
    if (index < 0) index = remaining.findIndex((old) => old.file === resource.file);
    const before = remaining[index];
    if (
      !before ||
      CSP_KEYS.some((key) => resource.csp?.[key]?.some((domain) => !before.csp?.[key]?.includes(domain)))
    ) {
      return true;
    }
    remaining.splice(index, 1);
  }
  return Object.keys(nextUi?.tools ?? {}).some(
    (name) => pluginToolVisible(next, name, 'app') && !pluginToolVisible(previous, name, 'app'),
  );
}
