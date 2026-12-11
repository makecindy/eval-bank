/**
 * Isolated child-process runner for `opt-orca-dag-scheduler@v1` candidate schedulers.
 * Spawned under Node's `--permission` + `--frozen-intrinsics` with read access restricted
 * strictly to `<subSrcDir>` and this generic worker script (zero access to `author/` or
 * scenario definitions).
 */
import module from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [srcDir] = process.argv.slice(2);
const allowedRoot = path.resolve(srcDir || '');

// Capture trusted stdio/JSON/timer handles before loading any submission code.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const rawStderrWrite = process.stderr.write.bind(process.stderr);
const jsonStringify = JSON.stringify;
const jsonParse = JSON.parse;
const perfNow = performance.now.bind(performance);
const isArray = Array.isArray;

const ALLOWED_BUILTINS = new Set([
  'node:assert', 'assert', 'node:assert/strict',
  'node:buffer', 'buffer',
  'node:crypto', 'crypto',
  'node:util', 'util',
]);

if (typeof module.registerHooks === 'function') {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('file://')) {
        const resolved = nextResolve(specifier, context);
        if (resolved?.url?.startsWith('file://')) {
          const targetPath = path.resolve(fileURLToPath(resolved.url));
          if (targetPath !== allowedRoot && !targetPath.startsWith(allowedRoot + path.sep)) {
            throw new Error(`Forbidden import outside src/: ${specifier}`);
          }
        }
        return resolved;
      }
      if (!ALLOWED_BUILTINS.has(specifier)) {
        throw new Error(`Forbidden built-in or external import: ${specifier}`);
      }
      return nextResolve(specifier, context);
    },
  });
}

for (const key of ['fetch', 'WebSocket', 'XMLHttpRequest']) {
  try { delete globalThis[key]; } catch { /* ignore */ }
}
for (const key of ['getBuiltinModule', 'dlopen', 'binding']) {
  try {
    Object.defineProperty(process, key, {
      value: () => { throw new Error(`Forbidden process.${key}`); },
      configurable: false,
      writable: false,
    });
  } catch { /* ignore */ }
}

// Redirect candidate stdout/console output to stderr so stray logging cannot corrupt NDJSON IPC.
try {
  process.stdout.write = (...args) => rawStderrWrite(...args);
} catch { /* ignore */ }
for (const method of ['log', 'info', 'warn', 'debug']) {
  try {
    console[method] = (...args) => console.error(...args);
  } catch { /* ignore */ }
}

let ipcNonce = null;
let createDagScheduler = null;
let scheduler = null;

function sendIpc(obj, onFlushed) {
  const line = `IPC ${ipcNonce} ${jsonStringify(obj)}\n`;
  if (onFlushed) {
    rawStdoutWrite(line, onFlushed);
  } else {
    rawStdoutWrite(line);
  }
}

function normalizeResponse(raw) {
  if (isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    const out = { dispatches: isArray(raw.dispatches) ? raw.dispatches : [] };
    if (raw.wakeAtMs !== undefined) out.wakeAtMs = raw.wakeAtMs;
    if (raw.wakeAfterMs !== undefined) out.wakeAfterMs = raw.wakeAfterMs;
    return out;
  }
  return [];
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

async function handleFirstLine(line) {
  ipcNonce = line.trim();
  if (!ipcNonce) {
    process.exit(2);
  }
  try {
    const modUrl = pathToFileURL(path.join(allowedRoot, 'scheduler.mjs')).href;
    const mod = await import(modUrl);
    if (typeof mod.createDagScheduler !== 'function') {
      sendIpc(
        { ok: false, op: 'ready', error: 'src/scheduler.mjs does not export function createDagScheduler' },
        () => process.exit(0),
      );
      return;
    }
    createDagScheduler = mod.createDagScheduler;
    sendIpc({ ok: true, op: 'ready', pid: process.pid });
  } catch (err) {
    sendIpc(
      { ok: false, op: 'ready', error: `Failed to load src/scheduler.mjs: ${String(err?.stack || err)}` },
      () => process.exit(0),
    );
  }
}

let readyPromise = null;
const queuedLines = [];

function processRequestLine(line) {
  if (!line.trim()) return;
  let req;
  try {
    req = jsonParse(line);
  } catch (err) {
    sendIpc({ ok: false, error: `Invalid IPC JSON: ${err.message}` });
    return;
  }
  try {
    if (req.op === 'init') {
      const t0 = perfNow();
      const inst = createDagScheduler(req.clusterConfig, req.dagSummary);
      const cpuMs = perfNow() - t0;
      if (!inst || typeof inst.onEvent !== 'function') {
        throw new Error('createDagScheduler must return an object with onEvent(state)');
      }
      scheduler = inst;
      sendIpc({ ok: true, cpuMs });
    } else if (req.op === 'onEvent') {
      if (!scheduler) throw new Error('Scheduler not initialized');
      const t0 = perfNow();
      const raw = scheduler.onEvent(req.state);
      const cpuMs = perfNow() - t0;
      sendIpc({ ok: true, response: normalizeResponse(raw), cpuMs });
    } else if (req.op === 'quit') {
      sendIpc({ ok: true }, () => process.exit(0));
    } else {
      throw new Error(`Unknown worker op: ${req.op}`);
    }
  } catch (err) {
    sendIpc({ ok: false, error: String(err?.stack || err) });
  }
}

rl.on('line', (line) => {
  if (readyPromise === null) {
    readyPromise = handleFirstLine(line).then(() => {
      while (queuedLines.length > 0) {
        processRequestLine(queuedLines.shift());
      }
    });
    return;
  }
  if (!createDagScheduler) {
    queuedLines.push(line);
    return;
  }
  processRequestLine(line);
});
