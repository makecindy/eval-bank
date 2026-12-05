export const GHOST_NETWORK_MAX_HOSTS = 8;

const GHOST_PATH_SEGMENT_RE = /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,63}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const GHOST_NETWORK_LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

export function isSafeGhostRelativePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 256) return false;
  if (p.includes('\\')) return false;
  const segments = p.split('/');
  return segments.every(
    (seg) =>
      GHOST_PATH_SEGMENT_RE.test(seg) &&
      seg !== '.' &&
      seg !== '..' &&
      !WINDOWS_RESERVED_NAME_RE.test(seg),
  );
}

/**
 * Valid network.hosts entry:
 * - Legacy domain: lowercase >=2 DNS labels, optional leftmost `*.` (`*.example.com`), no bare IPs.
 * - Exact origin: canonical HTTP(S)/WS(S) `URL.origin` without wildcards, userinfo, path, or trailing slash.
 */
export function isValidGhostNetworkHostPattern(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 253) return false;
  if (p.includes('://')) {
    try {
      const url = new URL(p);
      return (
        ['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) &&
        url.origin === p &&
        !url.hostname.includes('*') &&
        !url.username &&
        !url.password
      );
    } catch {
      return false;
    }
  }
  const bare = p.startsWith('*.') ? p.slice(2) : p;
  const labels = bare.split('.');
  if (labels.length < 2) return false;
  if (labels.every((l) => /^\d+$/.test(l))) return false;
  return labels.every((l) => GHOST_NETWORK_LABEL_RE.test(l));
}

export function ghostNetworkHostMatches(pattern, hostname) {
  if (pattern.startsWith('*.')) {
    return hostname.endsWith(pattern.slice(1)) && hostname.length > pattern.length - 1;
  }
  return hostname === pattern;
}

/** Existing domain declarations retain HTTPS:443; an origin grants exactly one protocol/host/port. */
export function ghostNetworkTargetMatches(pattern, url) {
  return pattern.includes('://')
    ? pattern === url.origin
    : url.protocol === 'https:' && url.port === '' && ghostNetworkHostMatches(pattern, url.hostname);
}
