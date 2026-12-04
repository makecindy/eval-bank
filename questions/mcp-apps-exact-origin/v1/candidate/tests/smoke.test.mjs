import test from 'node:test';
import assert from 'node:assert/strict';

import { validateCspDomains } from '../src/app-csp.mjs';
import { isValidGhostNetworkHostPattern } from '../src/network-hosts.mjs';
import {
  getPluginToolUi,
  pluginUiDomains,
  pluginUiPermissionsExpand,
  validateGhostManifest,
} from '../src/tool-ui.mjs';

const baseManifest = {
  schemaVersion: 3,
  id: 'acme-planner',
  name: 'Acme Planner',
  version: '1.0.0',
  tools: [{ name: 'help', description: 'Open planner' }],
  network: { hosts: ['api.example.com', '*.cdn.example.com'] },
  mcpApps: {
    ui: {
      resources: [
        {
          uri: 'ui://planner',
          file: 'ui/planner.html',
          csp: {
            connectDomains: ['https://api.example.com'],
            resourceDomains: ['https://static.cdn.example.com'],
          },
        },
      ],
      tools: { help: { resourceUri: 'ui://planner', visibility: ['model', 'app'] } },
    },
  },
};

test('validates baseline domain and wildcard subdomain manifests', () => {
  const res = validateGhostManifest(baseManifest);
  assert.equal(res.ok, true);
  assert.deepEqual(pluginUiDomains(res.manifest), [
    'https://api.example.com',
    'https://static.cdn.example.com',
  ]);
  assert.equal(pluginUiPermissionsExpand(baseManifest, baseManifest), false);
});

test('validateCspDomains and isValidGhostNetworkHostPattern enforce strict syntax', () => {
  assert.deepEqual(validateCspDomains(['https://api.example.com:8443']), ['https://api.example.com:8443']);
  assert.throws(() => validateCspDomains(['javascript:alert(1)']), /MCP_APP_INVALID_CSP_DOMAIN/);
  assert.throws(() => validateCspDomains(['https://user:pass@api.example.com']), /MCP_APP_INVALID_CSP_DOMAIN/);
  assert.equal(isValidGhostNetworkHostPattern('ws://127.0.0.1:48731'), true);
  assert.equal(isValidGhostNetworkHostPattern('https://api.example.com:443'), false);
});

test('getPluginToolUi strips invalid initialHeight on installed manifests while rejecting unsafe paths', () => {
  const stored = structuredClone(baseManifest);
  stored.mcpApps.ui.resources[0].initialHeight = NaN;
  assert.equal(validateGhostManifest(stored).ok, false);
  const installed = getPluginToolUi(stored);
  assert.ok(installed);
  assert.equal('initialHeight' in installed.resources[0], false);

  const traversal = structuredClone(baseManifest);
  traversal.mcpApps.ui.resources[0].file = '../escape.html';
  assert.equal(getPluginToolUi(traversal), undefined);
});
