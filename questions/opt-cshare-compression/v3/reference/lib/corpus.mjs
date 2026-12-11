import fs from 'node:fs';
import zlib from 'node:zlib';

/**
 * Loads a packed corpus of real `.cshare` bundles.
 *
 * Each bundle is the exact entry list that Cindy's desktop exporter writes into one session
 * archive (session.json, messages.jsonl, native transcripts, codex-state, media-map.json,
 * manifest.json), rebuilt from real sessions and de-identified (see CONTRACT.md §5).
 *
 * Returns { suiteName, bundles: [{ name, agentKind, model, headerVersion: 1,
 *   entries: [{ path, content: Uint8Array }] }] }.
 */
export function loadCorpus(file) {
  const json = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(file)).toString('utf8'));
  return {
    suiteName: json.suite,
    bundles: json.bundles.map((b) => ({
      name: b.name,
      agentKind: b.agentKind,
      model: b.model,
      headerVersion: 1,
      entries: b.entries.map((e) => {
        const buf = Buffer.from(e.text, 'utf8');
        return { path: e.path, content: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
      }),
    })),
  };
}

export function loadPublicCorpus() {
  return loadCorpus(new URL('../corpus/public.json.br', import.meta.url));
}

export function measureBundleRawBytes(bundle) {
  return bundle.entries.reduce((sum, e) => sum + e.content.byteLength, 0);
}
