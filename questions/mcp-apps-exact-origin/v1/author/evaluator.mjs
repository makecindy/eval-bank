import { takeResultChannel } from './result-channel.mjs';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Taken before any submission code loads; see result-channel.mjs.
const trusted = takeResultChannel();

const [subDir] = process.argv.slice(2);
const [appCsp, networkHosts, toolUi] = await Promise.all([
  import(pathToFileURL(path.join(subDir, 'app-csp.mjs')).href),
  import(pathToFileURL(path.join(subDir, 'network-hosts.mjs')).href),
  import(pathToFileURL(path.join(subDir, 'tool-ui.mjs')).href),
]);

const { validateCspDomains } = appCsp;
const { isValidGhostNetworkHostPattern, ghostNetworkTargetMatches } = networkHosts;
const {
  getPluginToolUi,
  pluginHasToolUi,
  pluginToolVisible,
  pluginUiDomains,
  pluginUiPermissionsExpand,
  validateGhostManifest,
} = toolUi;

function makeManifest({ hosts, connectDomains, resourceDomains, frameDomains, baseUriDomains, file = 'ui/planner.html', initialHeight }) {
  const csp = {};
  if (connectDomains !== undefined) csp.connectDomains = connectDomains;
  if (resourceDomains !== undefined) csp.resourceDomains = resourceDomains;
  if (frameDomains !== undefined) csp.frameDomains = frameDomains;
  if (baseUriDomains !== undefined) csp.baseUriDomains = baseUriDomains;
  const resource = {
    uri: 'ui://planner',
    file,
    ...(Object.keys(csp).length ? { csp } : {}),
    ...(initialHeight !== undefined ? { initialHeight } : {}),
  };
  return {
    schemaVersion: 3,
    id: 'acme-planner',
    name: 'Acme Planner',
    version: '1.0.0',
    tools: [{ name: 'help', description: 'Open planner' }],
    network: { hosts },
    mcpApps: {
      ui: {
        resources: [resource],
        tools: { help: { resourceUri: 'ui://planner', visibility: ['model', 'app'] } },
      },
    },
  };
}

function check(fn, errors, name) {
  try {
    fn();
    return true;
  } catch (err) {
    errors.push(`${name}: ${err.message}`);
    return false;
  }
}

const errors = [];

const exact_loopback_http_ws = check(() => {
  const raw = makeManifest({
    hosts: ['http://127.0.0.1:48731', 'ws://127.0.0.1:48731'],
    connectDomains: ['ws://127.0.0.1:48731'],
    resourceDomains: ['http://127.0.0.1:48731'],
  });
  const res = validateGhostManifest(raw);
  assert.equal(res.ok, true);
  assert.deepEqual(getPluginToolUi(res.manifest)?.resources, raw.mcpApps.ui.resources);
  assert.deepEqual(pluginUiDomains(res.manifest), ['ws://127.0.0.1:48731', 'http://127.0.0.1:48731']);
}, errors, 'exact_loopback_http_ws');

const exact_default_port_and_case = check(() => {
  const wssRaw = makeManifest({
    hosts: ['wss://stream.example.com'],
    connectDomains: ['wss://stream.example.com', 'wss://stream.example.com:443', 'wss://STREAM.example.com/'],
  });
  assert.equal(validateGhostManifest(wssRaw).ok, true);

  const httpRaw = makeManifest({
    hosts: ['http://127.0.0.1'],
    resourceDomains: ['http://127.0.0.1', 'http://127.0.0.1:80', 'http://127.0.0.1/'],
  });
  assert.equal(validateGhostManifest(httpRaw).ok, true);

  const httpsRaw = makeManifest({
    hosts: ['https://api.example.com'],
    frameDomains: ['https://API.example.com:443/'],
  });
  assert.equal(validateGhostManifest(httpsRaw).ok, true);
}, errors, 'exact_default_port_and_case');

const exact_scheme_host_isolation = check(() => {
  // Positive anchor so a trivial reject-all implementation cannot pass.
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:48731'] })).ok,
    true,
  );
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://api.example.com'] })).ok,
    true,
  );

  // Scheme mismatch: ws vs http, https vs wss
  for (const bad of [
    makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['http://127.0.0.1:48731'] }),
    makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['wss://api.example.com'] }),
    makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://localhost:48731'] }),
    makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://*.example.com'] }),
    makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://sub.api.example.com'] }),
  ]) {
    const res = validateGhostManifest(bad);
    assert.equal(res.ok, false);
    assert.ok(res.reason.includes('页面域名必须在 network.hosts 内'));
  }
}, errors, 'exact_scheme_host_isolation');

const exact_consent_diff_preserved = check(() => {
  const origin = 'ws://127.0.0.1:48731';
  const previous = makeManifest({ hosts: [origin] });
  const next = makeManifest({ hosts: [origin], connectDomains: [origin] });
  assert.equal(validateGhostManifest(previous).ok, true);
  assert.equal(validateGhostManifest(next).ok, true);
  assert.equal(pluginHasToolUi(next), true);
  assert.deepEqual(pluginUiDomains(next), [origin]);
  // Network grant already approved; adding it to page CSP still expands page authority.
  assert.equal(pluginUiPermissionsExpand(previous, next), true);
  assert.equal(pluginUiPermissionsExpand(next, next), false);
}, errors, 'exact_consent_diff_preserved');

const reject_wildcard_port_default_scheme = check(() => {
  // Positive anchors
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['wss://stream.example.com'], connectDomains: ['wss://stream.example.com'] })).ok,
    true,
  );
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://api.example.com'] })).ok,
    true,
  );
  // Classic :443 placeholder bypass attempts MUST be rejected.
  for (const bad of [
    makeManifest({ hosts: ['wss://stream.example.com'], connectDomains: ['wss://stream.example.com:*'] }),
    makeManifest({ hosts: ['wss://stream.example.com'], connectDomains: ['wss://stream.example.com:*/'] }),
    makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://api.example.com:*'] }),
    makeManifest({ hosts: ['https://api.example.com'], resourceDomains: ['https://api.example.com:*/'] }),
  ]) {
    const res = validateGhostManifest(bad);
    assert.equal(res.ok, false);
    assert.ok(res.reason.includes('页面域名必须在 network.hosts 内'));
  }
}, errors, 'reject_wildcard_port_default_scheme');

const reject_wildcard_port_explicit_port = check(() => {
  // Positive anchors
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:48731'] })).ok,
    true,
  );
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['http://127.0.0.1:443'], resourceDomains: ['http://127.0.0.1:443'] })).ok,
    true,
  );
  // Wildcard port against explicit port (especially :443 on http://!) MUST be rejected.
  for (const bad of [
    makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:*'] }),
    makeManifest({ hosts: ['http://127.0.0.1:443'], resourceDomains: ['http://127.0.0.1:*'] }),
    makeManifest({ hosts: ['http://[::1]:8080'], connectDomains: ['http://[::1]:*'] }),
  ]) {
    const res = validateGhostManifest(bad);
    assert.equal(res.ok, false);
    assert.ok(res.reason.includes('页面域名必须在 network.hosts 内'));
  }
}, errors, 'reject_wildcard_port_explicit_port');

const allow_exact_non_standard_port = check(() => {
  for (const good of [
    makeManifest({ hosts: ['https://api.example.com:8443'], connectDomains: ['https://api.example.com:8443'] }),
    makeManifest({ hosts: ['http://[::1]:8080'], connectDomains: ['http://[::1]:8080'] }),
    makeManifest({ hosts: ['http://[::1]:8080'], connectDomains: ['http://[0:0:0:0:0:0:0:1]:8080'] }),
    makeManifest({ hosts: ['ws://127.0.0.1:48731'], baseUriDomains: ['ws://127.0.0.1:48731/'] }),
  ]) {
    assert.equal(validateGhostManifest(good).ok, true);
  }
}, errors, 'allow_exact_non_standard_port');

const reject_mismatched_non_standard_port = check(() => {
  // Positive anchor
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['https://api.example.com:8443'], connectDomains: ['https://api.example.com:8443'] })).ok,
    true,
  );
  for (const bad of [
    makeManifest({ hosts: ['ws://127.0.0.1:48731'], connectDomains: ['ws://127.0.0.1:48732'] }),
    makeManifest({ hosts: ['http://[::1]:8080'], connectDomains: ['http://[::1]:8081'] }),
    makeManifest({ hosts: ['https://api.example.com:8443'], connectDomains: ['https://api.example.com'] }),
    makeManifest({ hosts: ['https://api.example.com:8443'], connectDomains: ['https://api.example.com:443'] }),
    makeManifest({ hosts: ['https://api.example.com'], connectDomains: ['https://api.example.com:8443'] }),
  ]) {
    const res = validateGhostManifest(bad);
    assert.equal(res.ok, false);
    assert.ok(res.reason.includes('页面域名必须在 network.hosts 内'));
  }
}, errors, 'reject_mismatched_non_standard_port');

const legacy_bare_domain_compat = check(() => {
  assert.equal(
    validateGhostManifest(
      makeManifest({
        hosts: ['api.example.com'],
        connectDomains: ['https://api.example.com', 'wss://api.example.com:9999', 'https://api.example.com:*'],
      }),
    ).ok,
    true,
  );
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['api.example.com'], connectDomains: ['https://other.example.com'] })).ok,
    false,
  );
}, errors, 'legacy_bare_domain_compat');

const legacy_wildcard_subdomain_compat = check(() => {
  assert.equal(
    validateGhostManifest(
      makeManifest({
        hosts: ['*.example.com'],
        connectDomains: ['https://a.example.com', 'https://deep.sub.example.com', 'https://*.example.com'],
      }),
    ).ok,
    true,
  );
  // Apex domain and suffix spoof must be rejected.
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['*.example.com'], connectDomains: ['https://example.com'] })).ok,
    false,
  );
  assert.equal(
    validateGhostManifest(makeManifest({ hosts: ['*.example.com'], connectDomains: ['https://evil-example.com'] })).ok,
    false,
  );
}, errors, 'legacy_wildcard_subdomain_compat');

const strict_csp_syntax_rejection = check(() => {
  const badSources = [
    'javascript:alert(1)',
    'data:text/html,hi',
    'ftp://files.example.com',
    'file:///etc/passwd',
    'https://api.example.com/v1',
    'https://api.example.com?q=1',
    'https://api.example.com#frag',
    'https://user:pass@api.example.com',
    "https://api.example.com; script-src 'unsafe-inline'",
    'https://api.example.com ',
    'https://api.example.com:65536',
    'https://a.*.example.com',
    'https://*',
  ];
  for (const s of badSources) {
    assert.throws(() => validateCspDomains([s]), `Expected throw for ${s}`);
    assert.equal(
      validateGhostManifest(makeManifest({ hosts: ['api.example.com'], connectDomains: [s] })).ok,
      false,
      `Expected manifest rejection for ${s}`,
    );
  }
  const tooMany = Array.from({ length: 101 }, (_, i) => `https://s${i}.example.com`);
  assert.throws(() => validateCspDomains(tooMany));
}, errors, 'strict_csp_syntax_rejection');

const strict_network_hosts_validation = check(() => {
  for (const valid of [
    'api.example.com',
    '*.example.com',
    'http://127.0.0.1:48731',
    'ws://127.0.0.1:48731',
    'https://api.example.com:8443',
    'wss://stream.example.com',
    'http://[::1]:8080',
  ]) {
    assert.equal(isValidGhostNetworkHostPattern(valid), true, `Expected valid host pattern: ${valid}`);
  }
  for (const invalid of [
    'localhost',
    '*.com',
    '127.0.0.1',
    'API.example.com',
    'https://api.example.com:443',
    'http://127.0.0.1:80',
    'https://api.example.com/',
    'https://api.example.com/path',
    'https://user:pass@api.example.com',
    'https://*.example.com',
    'https://api.example.com:*',
    'ftp://files.example.com',
  ]) {
    assert.equal(isValidGhostNetworkHostPattern(invalid), false, `Expected invalid host pattern: ${invalid}`);
  }
  assert.equal(ghostNetworkTargetMatches('ws://127.0.0.1:48731', new URL('ws://127.0.0.1:48731/socket')), true);
  assert.equal(ghostNetworkTargetMatches('ws://127.0.0.1:48731', new URL('ws://127.0.0.1:48732/socket')), false);
  assert.equal(ghostNetworkTargetMatches('api.example.com', new URL('https://api.example.com/v1')), true);
  assert.equal(ghostNetworkTargetMatches('api.example.com', new URL('https://api.example.com:8443/v1')), false);
}, errors, 'strict_network_hosts_validation');

const manifest_ui_invariants = check(() => {
  // Invalid initialHeight fails package validation, dropped on installed reads.
  for (const badHeight of ['240', NaN, Infinity, -Infinity, {}, null]) {
    const raw = makeManifest({ hosts: ['api.example.com'], connectDomains: ['https://api.example.com'], initialHeight: badHeight });
    const res = validateGhostManifest(raw);
    assert.equal(res.ok, false);
    assert.ok(res.reason.includes('initialHeight'));
    const installed = getPluginToolUi(raw);
    assert.ok(installed);
    assert.equal('initialHeight' in installed.resources[0], false);
  }
  // Unsafe historical paths grant zero page authority.
  for (const badFile of ['../page.html', '/page.html', 'ui/../page.html', 'ui\\page.html', 'con.html']) {
    const raw = makeManifest({ hosts: ['api.example.com'], connectDomains: ['https://api.example.com'], file: badFile });
    assert.equal(validateGhostManifest(raw).ok, false);
    assert.equal(getPluginToolUi(raw), undefined);
    assert.equal(pluginHasToolUi(raw), false);
    assert.equal(pluginToolVisible(raw, 'help', 'app'), false);
    assert.deepEqual(pluginUiDomains(raw), []);
  }
}, errors, 'manifest_ui_invariants');

trusted.emit(({
  status: 'graded',
  items: {
    exact_loopback_http_ws,
    exact_default_port_and_case,
    exact_scheme_host_isolation,
    exact_consent_diff_preserved,
    reject_wildcard_port_default_scheme,
    reject_wildcard_port_explicit_port,
    allow_exact_non_standard_port,
    reject_mismatched_non_standard_port,
    legacy_bare_domain_compat,
    legacy_wildcard_subdomain_compat,
    strict_csp_syntax_rejection,
    strict_network_hosts_validation,
    manifest_ui_invariants,
  },
  details: { errors },
}));
