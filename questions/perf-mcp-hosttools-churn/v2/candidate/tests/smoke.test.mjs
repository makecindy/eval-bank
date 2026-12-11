import test from 'node:test';
import assert from 'node:assert/strict';

import { createLiziMcpProviders } from '../src/providers.mjs';
import {
  clearHostToolProviders,
  createHostToolRuntime,
  setHostToolProviders,
} from '../src/host-tool-caller.mjs';
import { runWithLiziMcpSessionContext } from '../src/session-context.mjs';

function parsePayload(result) {
  return JSON.parse(result.content[0].text);
}

test('concurrent async hostTool calls remain isolated per caller and workingDir', async () => {
  let releaseA;
  let enteredA;
  const enteredPromise = new Promise((resolve) => { enteredA = resolve; });
  const gateA = new Promise((resolve) => { releaseA = resolve; });

  const providers = createLiziMcpProviders({
    xdtHelper: {
      storage: {
        call: async (ctx, req) => {
          if (req.request?.key === 'a') {
            enteredA();
            await gateA;
          }
          return { ok: true, value: `${ctx.hostCaller?.pluginId}@${ctx.workingDir}` };
        },
      },
    },
    docs: {
      readSheet: async (ctx, args) => ({ ok: true, path: `${ctx.workingDir}/${args.path}` }),
    },
  });

  const helper = providers.find((p) => p.name === 'cindy_helper');
  const docs = providers.find((p) => p.name === 'cindy_docs');

  const ctxA = {
    agentKind: 'claude-code',
    workingDir: '/tmp/root-a',
    hostCaller: { kind: 'plugin', pluginId: 'plugin-a', dataOwnerId: 'o1', ownerGeneration: 1 },
  };
  ctxA.getSessionContext = () => ctxA;

  const ctxB = {
    agentKind: 'claude-code',
    workingDir: '/tmp/root-b',
    hostCaller: { kind: 'plugin', pluginId: 'plugin-b', dataOwnerId: 'o1', ownerGeneration: 1 },
  };
  ctxB.getSessionContext = () => ctxB;

  const [resA, resB, docA, docB] = await runWithLiziMcpSessionContext(
    { agentKind: 'codex', workingDir: '/tmp/ambient', sessionId: 'ambient-sess' },
    async () => {
      const rtA = helper.toHostTools(ctxA);
      const rtB = helper.toHostTools(ctxB);
      const dA = docs.toHostTools(ctxA);
      const dB = docs.toHostTools(ctxB);

      const pA = rtA.call('storage_request', { op: 'call', provider: 'kv', request: { key: 'a' } });
      await enteredPromise;
      const pB = rtB.call('storage_request', { op: 'call', provider: 'kv', request: { key: 'b' } });
      const pDocA = dA.call('read_sheet', { path: 'data.csv' });
      const pDocB = dB.call('read_sheet', { path: 'data.csv' });
      releaseA();

      const out = await Promise.all([pA, pB, pDocA, pDocB]);
      await Promise.all([rtA.close(), rtB.close(), dA.close(), dB.close()]);
      return out.map(parsePayload);
    },
  );

  assert.equal(resA.value, 'plugin-a@/tmp/root-a');
  assert.equal(resB.value, 'plugin-b@/tmp/root-b');
  assert.equal(docA.path, '/tmp/root-a/data.csv');
  assert.equal(docB.path, '/tmp/root-b/data.csv');
});

test('cindy_browser stays isolated per call and strict schema rejects unknown keys', async () => {
  const providers = createLiziMcpProviders({
    browser: {},
  });
  const browser = providers.find((p) => p.name === 'cindy_browser');
  const ctx = { agentKind: 'claude-code', workingDir: '/tmp/b', sessionId: 's-1' };

  const rt1 = browser.toHostTools(ctx);
  await rt1.call('browser_set_rules_backend', { backend: 'cdp' });
  await rt1.call('browser_open', { url: 'https://example.test', cacheKey: 'k1' });
  assert.equal(parsePayload(await rt1.call('browser_read_cache', { cacheKey: 'k1' })).hit, true);

  // Strict schema rejects unknown keys.
  const invalid = parsePayload(await rt1.call('browser_open', { url: 'https://example.test', extraBadKey: 1 }));
  assert.equal(invalid.ok, false);
  assert.equal(invalid.errorCode, 'INVALID_PARAMS');
  await rt1.close();

  // Second call gets a clean isolated browser registry.
  const rt2 = browser.toHostTools(ctx);
  const miss = parsePayload(await rt2.call('browser_read_cache', { cacheKey: 'k1' }));
  assert.equal(miss.hit, false);
  assert.equal(miss.rulesBackend, 'all');
  await rt2.close();
});

test('setHostToolProviders and clearHostToolProviders invalidate cached runtimes immediately', async () => {
  const makeProviders = (label) => createLiziMcpProviders({
    xdtHelper: { storage: { call: async () => ({ ok: true, value: label }) } },
  });
  const owner1 = { dataOwnerId: 'owner-1', ownerGeneration: 1 };
  const owner2 = { dataOwnerId: 'owner-2', ownerGeneration: 2 };
  const caller1 = { kind: 'plugin', pluginId: 'p1', ...owner1 };
  const caller2 = { kind: 'plugin', pluginId: 'p1', ...owner2 };

  try {
    setHostToolProviders(makeProviders('from-owner-1'), owner1);
    const rt1 = createHostToolRuntime('cindy_helper', caller1, '/tmp/1');
    assert.ok(rt1);
    assert.equal(parsePayload(await rt1.call('storage_request', { op: 'providers' })).value, 'from-owner-1');
    await rt1.close();

    setHostToolProviders(makeProviders('from-owner-2'), owner2);
    assert.equal(createHostToolRuntime('cindy_helper', caller1, '/tmp/1'), null);
    const rt2 = createHostToolRuntime('cindy_helper', caller2, '/tmp/2');
    assert.ok(rt2);
    assert.equal(parsePayload(await rt2.call('storage_request', { op: 'providers' })).value, 'from-owner-2');
    await rt2.close();

    clearHostToolProviders();
    assert.equal(createHostToolRuntime('cindy_helper', caller2, '/tmp/2'), null);
  } finally {
    clearHostToolProviders();
  }
});
