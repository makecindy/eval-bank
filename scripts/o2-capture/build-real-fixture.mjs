#!/usr/bin/env node
/**
 * Turn a de-identified real .cshare corpus (opt-cshare-compression/*.json.br) into the host
 * fixture that realFixture.ts feeds to Cindy's transfer baseline.
 *
 * Usage:
 *   node scripts/o2-capture/build-real-fixture.mjs <corpus.json.br> <out-fixture.json>
 *
 * - Session rows and message rows are the real Cindy database rows from the corpus.
 * - Tool results in archived tasks are compacted in the database (`tool_result_compacted`).
 *   They are restored from the engine's native transcript in the same bundle, i.e. the text
 *   the database held while the task was live (the harness applies the product persist cap).
 *   Plugin-engine tasks have no native transcript and keep the compacted marker, as in reality.
 * - Text pools (prose, tool calls with full results) feed the live turns the product scenario
 *   runs, so streamed turns carry real content in the product's scripted turn shape.
 *
 * Input is already de-identified; this script adds no new data.
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const [corpusPath, outPath] = process.argv.slice(2);
if (!outPath) throw new Error('usage: build-real-fixture.mjs <corpus.json.br> <out-fixture.json>');

const corpus = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync(corpusPath)).toString('utf8'));
const parse = (text) => { try { return JSON.parse(text); } catch { return text; } };
const isCompacted = (value) => value && typeof value === 'object' && value.type === 'tool_result_compacted';

function toolOutputText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : part?.text ?? part?.content ?? '')).join('');
  }
  return content == null ? '' : JSON.stringify(content);
}

/** tool_use id → full result text, from the native transcript. */
function claudeResults(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    if (!line) continue;
    const rec = parse(line);
    const parts = rec?.type === 'user' && Array.isArray(rec.message?.content) ? rec.message.content : [];
    for (const part of parts) {
      if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') map.set(part.tool_use_id, toolOutputText(part.content));
    }
  }
  return map;
}

/** Codex call ids differ from Cindy's tool ids, so results are matched in call order. */
function codexResultsInOrder(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    const p = parse(line)?.payload;
    if (p && (p.type === 'function_call_output' || p.type === 'custom_tool_call_output')) {
      const o = p.output;
      out.push(typeof o === 'string' ? o : Array.isArray(o) ? o.map((x) => x?.text ?? '').join('') : toolOutputText(o?.content ?? o));
    }
  }
  return out;
}

const sessions = [];
const pools = { prose: [], tools: [], outputs: [] };
const stats = { restored: 0, keptCompacted: 0 };

for (const bundle of corpus.bundles) {
  const entry = (p) => bundle.entries.find((e) => e.path === p);
  const snap = parse(entry('session.json').text);
  const manifest = parse(entry('manifest.json').text);
  const rows = entry('messages.jsonl').text.split('\n').filter(Boolean).map(parse);
  const transcript = bundle.entries.find((e) => e.path.startsWith('transcripts/'));

  let byId = new Map();
  if (transcript && bundle.agentKind === 'cc') byId = claudeResults(transcript.text);
  if (transcript && bundle.agentKind === 'codex') {
    const ordered = codexResultsInOrder(transcript.text);
    const resultRows = rows.filter((r) => r.role === 'tool_result');
    if (ordered.length === resultRows.length) resultRows.forEach((r, i) => byId.set(r.toolUseId, ordered[i]));
  }

  const toolUse = new Map();
  const outRows = rows.map((r) => {
    let content = parse(r.content);
    if (r.role === 'tool_use' && content && typeof content === 'object') toolUse.set(r.toolUseId, content);
    if (r.role === 'tool_result' && isCompacted(content)) {
      const full = byId.get(r.toolUseId);
      if (typeof full === 'string') { content = full; stats.restored++; } else stats.keptCompacted++;
    }
    if (r.role === 'user' && typeof content?.text === 'string') pools.prose.push(content.text);
    if (r.role === 'assistant' && typeof content === 'string') pools.prose.push(content);
    if (r.role === 'thinking' && typeof content?.text === 'string' && content.text) pools.prose.push(content.text);
    if (r.role === 'tool_result' && typeof content === 'string') {
      pools.outputs.push(content);
      const call = toolUse.get(r.toolUseId);
      if (call?.toolName) pools.tools.push({ toolName: call.toolName, input: call.input ?? {}, result: content });
    }
    return {
      id: r.id, clientId: r.clientId ?? r.id, role: r.role, content, toolUseId: r.toolUseId ?? null,
      ...(r.agentMeta ? { agentMeta: parse(r.agentMeta) } : {}), createdAt: r.createdAt,
    };
  });

  const lastText = [...outRows].reverse().find((r) => (r.role === 'assistant' && typeof r.content === 'string') || (r.role === 'user' && typeof r.content?.text === 'string'));
  const previewSource = lastText ? (typeof lastText.content === 'string' ? lastText.content : lastText.content.text) : '';
  sessions.push({
    source: bundle.name,
    title: snap.title,
    preview: previewSource.slice(0, 120),
    previewRole: lastText?.role ?? 'assistant',
    agentKind: snap.agentKind,
    columns: {
      model: snap.model, effort: snap.effort ?? 'medium', permissionMode: snap.permissionMode ?? 'default',
      agentKind: snap.agentKind, workingDir: manifest.originalWorkingDir ?? '/workspace/demo',
      workspaceKind: snap.workspaceKind ?? 'project', contextTokens: snap.contextTokens ?? null,
      contextWindow: snap.contextWindow ?? null, totalTokenUsage: snap.totalTokenUsage ?? 0,
      totalCostUsd: snap.totalCostUsd ?? 0, planModeEnabled: !!snap.planModeEnabled,
    },
    rows: outRows,
  });
}

pools.prose = pools.prose.filter((t) => t.trim().length > 0);
pools.outputs = pools.outputs.filter((t) => t.length > 0);
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify({ suite: corpus.suite, sessions, pools }));
console.log(JSON.stringify({
  sessions: sessions.length, rows: sessions.reduce((s, x) => s + x.rows.length, 0), ...stats,
  prose: pools.prose.length, tools: pools.tools.length, outputs: pools.outputs.length,
  outputBytes: pools.outputs.reduce((s, t) => s + Buffer.byteLength(t), 0),
}));
