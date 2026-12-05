#!/usr/bin/env node
/**
 * Pack scrubbed real .cshare bundles (output of scrub-real-cshare-corpus.py) into one
 * brotli-compressed corpus file for the opt-cshare-compression question.
 *
 * Usage:
 *   node scripts/pack-cshare-corpus.mjs <scrubbed-dir> <raw-index.json> <suite-name> <out.json.br>
 *
 * Corpus format (after brotli decompression): UTF-8 JSON
 *   { suite, bundles: [{ name, agentKind, model, entries: [{ path, text }] }] }
 * Every entry is UTF-8 text; the loader turns `text` back into bytes.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';

const [dir, indexPath, suite, out] = process.argv.slice(2);
if (!out) throw new Error('usage: pack-cshare-corpus.mjs <scrubbed-dir> <raw-index.json> <suite-name> <out.json.br>');

const index = new Map(JSON.parse(fs.readFileSync(indexPath, 'utf8')).map((x) => [x.label, x]));
const bundles = [];
for (const label of fs.readdirSync(dir).filter((d) => /^b\d+$/.test(d)).sort()) {
  const meta = index.get(label);
  const order = JSON.parse(fs.readFileSync(path.join(dir, label, 'order.json'), 'utf8'));
  const entries = order.map((p) => {
    const buf = fs.readFileSync(path.join(dir, label, 'files', p));
    const text = buf.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buf)) throw new Error(`${label}/${p} is not valid UTF-8`);
    return { path: p, text };
  });
  // The name comes from the scrubbed session title (never the raw index); the raw index only
  // supplies the engine kind and model id, which must be plain identifiers.
  const scrubbedTitle = JSON.parse(fs.readFileSync(path.join(dir, label, 'files', 'session.json'), 'utf8')).title ?? '';
  const tail = String(scrubbedTitle).split('·').pop().trim() || label;
  for (const [field, value] of [['agentKind', meta.agentKind], ['model', meta.model], ['name', tail]]) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(value ?? '')) throw new Error(`${label}: ${field} is not a plain identifier`);
  }
  bundles.push({ name: `${tail}-${meta.agentKind}`, agentKind: meta.agentKind, model: meta.model, entries });
}
const json = Buffer.from(JSON.stringify({ suite, bundles }), 'utf8');
const packed = zlib.brotliCompressSync(json, {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_LGWIN]: 24 },
});
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, packed);
const raw = bundles.reduce((s, b) => s + b.entries.reduce((t, e) => t + Buffer.byteLength(e.text), 0), 0);
console.log(JSON.stringify({
  suite, bundles: bundles.length, rawBytes: raw, fileBytes: packed.length,
  sha256: crypto.createHash('sha256').update(packed).digest('hex'),
  names: bundles.map((b) => b.name),
}));
