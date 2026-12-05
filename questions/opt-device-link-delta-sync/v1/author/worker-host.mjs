import module from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [srcDir, optionsJson] = process.argv.slice(2);
const allowedRoot = path.resolve(srcDir);
const options = optionsJson ? JSON.parse(optionsJson) : {};

const ALLOWED_BUILTINS = new Set([
  'node:zlib', 'zlib',
  'node:crypto', 'crypto',
  'node:buffer', 'buffer',
  'node:util', 'util',
  'node:string_decoder', 'string_decoder',
  'node:assert', 'assert', 'node:assert/strict',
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

// Neutralize global network / dynamic builtin escape hatches before loading submission code.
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

const modUrl = pathToFileURL(path.join(allowedRoot, 'sync-protocol.mjs')).href;
const mod = await import(modUrl);
if (typeof mod.createHostSyncEndpoint !== 'function') {
  throw new Error('sync-protocol.mjs must export createHostSyncEndpoint');
}

const host = mod.createHostSyncEndpoint(options);

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: `Invalid IPC JSON: ${err.message}` }) + '\n');
    return;
  }
  try {
    if (req.op === 'handleFrame') {
      const requestBytes = Buffer.from(req.requestBase64, 'base64');
      const beforeJson = req.verifyImmutable ? JSON.stringify(req.groundTruthValue) : null;
      const res = host.handleFrame({
        channel: req.channel,
        argsKey: req.argsKey,
        requestBytes: new Uint8Array(requestBytes.buffer, requestBytes.byteOffset, requestBytes.byteLength),
        groundTruthValue: req.groundTruthValue,
        round: req.round,
      });
      if (!(res instanceof Uint8Array)) {
        throw new Error('host.handleFrame must return a Uint8Array');
      }
      if (beforeJson !== null && JSON.stringify(req.groundTruthValue) !== beforeJson) {
        throw new Error('host.handleFrame mutated groundTruthValue');
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        responseBase64: Buffer.from(res.buffer, res.byteOffset, res.byteLength).toString('base64'),
      }) + '\n');
    } else if (req.op === 'evictVolatileBases') {
      host.evictVolatileBases();
      process.stdout.write(JSON.stringify({ ok: true }) + '\n');
    } else if (req.op === 'ping') {
      process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }) + '\n');
    } else {
      throw new Error(`Unknown host op: ${req.op}`);
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }) + '\n');
  }
});
