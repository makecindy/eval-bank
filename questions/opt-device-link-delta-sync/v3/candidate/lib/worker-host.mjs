import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

const [srcDir, optionsJson] = process.argv.slice(2);
const options = optionsJson ? JSON.parse(optionsJson) : {};

const modUrl = pathToFileURL(path.join(srcDir, 'sync-protocol.mjs')).href;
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
