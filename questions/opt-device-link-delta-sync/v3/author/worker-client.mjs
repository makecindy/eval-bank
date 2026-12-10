import module from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [srcDir, optionsJson] = process.argv.slice(2);
const allowedRoot = path.resolve(srcDir);
const rawOptions = optionsJson ? JSON.parse(optionsJson) : {};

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
if (typeof mod.createClientSyncEndpoint !== 'function') {
  throw new Error('sync-protocol.mjs must export createClientSyncEndpoint');
}

let client = null;

function initClient(initOpts = {}) {
  const opts = { ...rawOptions, ...initOpts };
  if (typeof opts.persistentBase64 === 'string') {
    const buf = Buffer.from(opts.persistentBase64, 'base64');
    opts.persistentState = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    delete opts.persistentBase64;
  }
  client = mod.createClientSyncEndpoint(opts);
}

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
    if (req.op === 'init') {
      initClient(req.options || {});
      process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }) + '\n');
    } else if (req.op === 'beginRead') {
      if (!client) initClient();
      const out = client.beginRead({
        readId: req.readId,
        channel: req.channel,
        argsKey: req.argsKey,
      });
      if (!(out instanceof Uint8Array)) {
        throw new Error('client.beginRead must return a Uint8Array');
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        requestBase64: Buffer.from(out.buffer, out.byteOffset, out.byteLength).toString('base64'),
      }) + '\n');
    } else if (req.op === 'receiveResponse') {
      if (!client) throw new Error('Client not initialized');
      const respBuf = Buffer.from(req.responseBase64, 'base64');
      const res = client.receiveResponse({
        readId: req.readId,
        channel: req.channel,
        argsKey: req.argsKey,
        responseBytes: new Uint8Array(respBuf.buffer, respBuf.byteOffset, respBuf.byteLength),
        round: req.round,
      });
      if (!res || typeof res !== 'object' || typeof res.done !== 'boolean') {
        throw new Error('client.receiveResponse must return { done: true, value } or { done: false, nextRequestBytes }');
      }
      if (res.done) {
        process.stdout.write(JSON.stringify({ ok: true, done: true, value: res.value }) + '\n');
      } else {
        if (!(res.nextRequestBytes instanceof Uint8Array)) {
          throw new Error('client.receiveResponse with done:false must return nextRequestBytes as Uint8Array');
        }
        process.stdout.write(JSON.stringify({
          ok: true,
          done: false,
          nextRequestBase64: Buffer.from(
            res.nextRequestBytes.buffer,
            res.nextRequestBytes.byteOffset,
            res.nextRequestBytes.byteLength,
          ).toString('base64'),
        }) + '\n');
      }
    } else if (req.op === 'exportPersistentState') {
      if (!client) initClient();
      const persisted = client.exportPersistentState();
      if (!(persisted instanceof Uint8Array)) {
        throw new Error('client.exportPersistentState must return a Uint8Array');
      }
      process.stdout.write(JSON.stringify({
        ok: true,
        persistentBase64: Buffer.from(persisted.buffer, persisted.byteOffset, persisted.byteLength).toString('base64'),
        byteLength: persisted.byteLength,
      }) + '\n');
    } else if (req.op === 'simulateColdReconnect') {
      if (!client) initClient();
      client.simulateColdReconnect();
      process.stdout.write(JSON.stringify({ ok: true }) + '\n');
    } else {
      throw new Error(`Unknown client op: ${req.op}`);
    }
  } catch (err) {
    process.stdout.write(JSON.stringify({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    }) + '\n');
  }
});
