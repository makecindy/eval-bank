/**
 * Records every remote RPC the phone controller sends during Cindy's transfer-baseline
 * scenario, served by the real Desktop handlers over the real relay, with the host database
 * filled from real de-identified tasks (realFixture.ts). Output (O2_CAPTURE_OUT):
 *  - capture.jsonl: one line per RPC as the host handler returned it
 *    { seq, stage, channel, args, t0, t1, result }
 *  - product-wire.json: the product protocol's own wire bytes per stage and channel for the
 *    same run (WireMeter rows), i.e. what today's Cindy spends on this workload.
 * Copied into apps/desktop/src/test/transfer-baseline only for the run (see run-capture.sh).
 */
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import { ipcMain } from 'electron';
import { installInvokeCapture } from '../../main/device-link/invoke-registry';
import { buildFixture } from './realFixture';
import { startBaselineHost } from './hostHarness';
import { PROFILES } from './profiles';
import { startBaselineRelay } from './relay';
import { runListRepeat, runProfile, runV4, type ScenarioEnv } from './realScenarios';
import { applyCapabilitySwitches, readCapabilitySwitches } from './switches';
import { WireMeter } from './wireMeter';

const HOST_ID = 'baseline-host';
const outDir = process.env.O2_CAPTURE_OUT;
let currentMeter: WireMeter | null = null;
let seq = 0;
const pending: string[] = [];

function installRecorder(): void {
  installInvokeCapture();
  const registered = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = ((channel: string, listener: (...a: unknown[]) => unknown) => registered(channel, async (event: unknown, ...args: unknown[]) => {
    const n = ++seq;
    const stage = currentMeter?.currentStage ?? null;
    const t0 = Date.now();
    // history-view-delta-v1 is encoded inside the handler. Read the same page once without the
    // delta option first (no base is named or stored, so the product's own delta state is
    // untouched) and record that complete page as the value the controller ends up holding.
    let full: unknown;
    const opts = args[1];
    if (channel === 'local-db:messages:view' && opts && typeof opts === 'object' && 'historyDelta' in opts) {
      const { historyDelta: _omit, ...plain } = opts as Record<string, unknown>;
      full = await listener(event, args[0], plain, ...args.slice(2));
    }
    const result = await listener(event, ...args);
    const recorded = full !== undefined ? full : result;
    pending.push(JSON.stringify({ seq: n, stage, channel, args, t0, t1: Date.now(), result: recorded === undefined ? null : recorded,
      ...(full !== undefined ? { productDeltaBytes: Buffer.byteLength(JSON.stringify(result)) } : {}) }));
    return result;
  })) as typeof ipcMain.handle;
}

async function flush(): Promise<void> {
  if (!pending.length) return;
  const lines = pending.splice(0).join('\n') + '\n';
  await appendFile(path.join(outDir!, 'capture.jsonl'), lines);
}

it('captures the phone RPC workload on real task content', async () => {
  if (!outDir) throw new Error('O2_CAPTURE_OUT is required');
  await mkdir(outDir, { recursive: true });
  await writeFile(path.join(outDir, 'capture.jsonl'), '');
  installRecorder();
  const fixture = buildFixture();
  const base = PROFILES.find((p) => p.id === (process.env.TRANSFER_BASELINE_PROFILE ?? 'phone'))!;
  const switches = readCapabilitySwitches(base.id);
  const profile = applyCapabilitySwitches(base, switches);
  const runs: Array<[string, (env: ScenarioEnv) => Promise<void>]> = [
    ['profile', (env) => runProfile(env, profile, {})],
    ['lists', (env) => runListRepeat(env, profile)],
    ['v4', (env) => runV4(env, profile)],
  ];
  const wire: unknown[] = [];
  for (const [name, run] of runs) {
    const meter = new WireMeter(new Set());
    currentMeter = meter;
    const relay = await startBaselineRelay(HOST_ID, PROFILES.map((p) => ({ deviceId: p.deviceId, deviceName: p.deviceName, platform: p.platform })));
    try {
      const host = await startBaselineHost({ wsUrl: relay.wsUrl, deviceId: HOST_ID, credential: relay.credentials.get(HOST_ID)!, meter, fixture });
      try {
        await expect.poll(() => host.client.getStatus(), { timeout: 15_000, interval: 20 }).toBe('online');
        await run({ host, meter, wsUrl: relay.wsUrl, credentials: relay.credentials, dropTransfer: switches.dropTransfer });
      } finally {
        await host.close();
      }
    } finally {
      await relay.close();
    }
    pending.push(JSON.stringify({ marker: 'run-end', run: name }));
    await flush();
    wire.push({ run: name, ...meter.finish() });
    currentMeter = null;
  }
  let commit: string | null = null;
  try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a checkout */ }
  await writeFile(path.join(outDir, 'product-wire.json'), `${JSON.stringify({ commit, profile: profile.id, runs: wire })}\n`);
});
