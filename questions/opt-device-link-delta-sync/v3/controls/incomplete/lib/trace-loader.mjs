import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * Load a recorded RPC workload (brotli-compressed JSON: { name, meta, steps }).
 * Steps: { type: 'rpc', id, channel, argsKey, groundTruthValue }
 *      | { type: 'concurrent_rpc', reads: [read, read] }
 *      | { type: 'cold_reconnect' } | { type: 'client_restart' } | { type: 'host_evict' }
 */
export function loadTrace(file) {
  return JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(file)).toString('utf8'));
}

export const PUBLIC_TRACE_PATH = path.resolve(HERE, '../corpus/public-trace.json.br');

export function loadPublicTrace() {
  return loadTrace(PUBLIC_TRACE_PATH);
}
