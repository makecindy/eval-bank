import crypto from 'node:crypto';

/**
 * Deterministic parameterized `.cshare` archive corpus generator.
 * Pure Node.js >= 18 ESM, zero external dependencies, zero wall-clock or random nondeterminism.
 */

function hashSeed(str) {
  const h = crypto.createHash('sha256').update(String(str)).digest();
  return [h.readUInt32LE(0), h.readUInt32LE(4), h.readUInt32LE(8), h.readUInt32LE(12)];
}

export function createDeterministicRng(seed) {
  let [a, b, c, d] = hashSeed(seed);
  function nextU32() {
    const t = b << 9;
    let r = b * 5;
    r = ((r << 7) | (r >>> 25)) * 9;
    c ^= a;
    d ^= b;
    b ^= c;
    a ^= d;
    c ^= t;
    d = (d << 11) | (d >>> 21);
    return r >>> 0;
  }
  return {
    u32: nextU32,
    int(min, max) {
      return min + (nextU32() % (max - min + 1));
    },
    pick(arr) {
      return arr[nextU32() % arr.length];
    },
    bytes(len) {
      const out = Buffer.allocUnsafe(len);
      let i = 0;
      while (i + 4 <= len) {
        out.writeUInt32LE(nextU32(), i);
        i += 4;
      }
      while (i < len) out[i++] = nextU32() & 0xff;
      return out;
    },
    uuid() {
      const b16 = this.bytes(16);
      b16[6] = (b16[6] & 0x0f) | 0x40;
      b16[8] = (b16[8] & 0x3f) | 0x80;
      const h = b16.toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
    uuidv7(tsMs, seq, nodeBuf) {
      const b16 = Buffer.alloc(16);
      b16.writeUInt32BE(Math.floor(tsMs / 0x10000) >>> 0, 0);
      b16.writeUInt16BE(tsMs & 0xffff, 4);
      b16[6] = 0x70 | ((seq >>> 8) & 0x0f);
      b16[7] = seq & 0xff;
      b16[8] = 0x80 | (nodeBuf[0] & 0x3f);
      b16[9] = nodeBuf[1];
      b16[10] = nodeBuf[2];
      b16[11] = nodeBuf[3];
      b16[12] = nodeBuf[4];
      const rnd = nextU32();
      b16[13] = (rnd >>> 16) & 0xff;
      b16[14] = (rnd >>> 8) & 0xff;
      b16[15] = rnd & 0xff;
      const h = b16.toString('hex');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
    },
    hex(nBytes) {
      return this.bytes(nBytes).toString('hex');
    },
  };
}

// ---------- Valid PNG framing over deterministic incompressible payload ----------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

export function makeSyntheticPng(rng, payloadBytes, width = 800, height = 450) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', rng.bytes(payloadBytes)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

// ---------- Default public theme ----------
export const PUBLIC_SEED = 'cshare-public-suite-v1';

export const PUBLIC_THEME = {
  project: 'nebula-sync',
  cwd: '/Users/dev/workspace/nebula-sync',
  branch: 'feat/incremental-snapshot-pipeline',
  appVersion: '2.14.3',
  platform: 'darwin',
  baseEpochMs: Date.UTC(2026, 3, 12, 9, 15, 0),
  lineNumWidth: 5,
  pngWidth: 800,
  pngHeight: 450,
  models: ['claude-sonnet-4-6', 'claude-opus-4-6'],
  codexModel: 'gpt-5.3-codex',
  providers: ['anthropic-direct', 'openai-codex'],
  workerRoles: ['implementer', 'verifier', 'profiler', 'auditor'],
  files: [
    'src/sync/snapshotScheduler.ts',
    'src/sync/deltaJournal.ts',
    'src/storage/walCompactor.ts',
    'src/network/chunkMuxer.ts',
    'src/protocol/frameValidator.ts',
    'src/metrics/backpressureProbe.ts',
  ],
  identifiers: [
    'SnapshotScheduler', 'DeltaJournal', 'WalCompactor', 'ChunkMuxer',
    'FrameValidator', 'BackpressureProbe', 'EpochCursor', 'SegmentRing',
    'LeaseToken', 'CheckpointBarrier', 'FlushWindow', 'ReplayIndex',
    'MerkleBucket', 'PeerTransport', 'ThrottleGate', 'DigestCache',
  ],
  zhNotes: [
    '检查增量快照写入路径是否存在重复刷盘或锁竞争问题。',
    '已完成核心调度器的边界修复，正在补齐回归测试并核对延迟分位数。',
    '发现 WAL 压缩窗口在高并发下会触发多余的索引重建，已调整阈值。',
    '对比了新旧分片多路复用逻辑，确认在断连重传时不再丢弃尾帧。',
    '建议将校验和计算下沉到批量提交阶段，减少热路径上的内存拷贝。',
    '已核验全部单元测试与冒烟基准，吞吐和内存峰值符合预期。',
  ],
  enNotes: [
    'Auditing the incremental snapshot pipeline for redundant disk flushes and lock contention.',
    'Applied boundary guard to the scheduler queue and verified p99 latency under burst load.',
    'Detected redundant index rebuilds during WAL compaction under overlapping worker writes.',
    'Verified chunk multiplexer handles reconnect retries without dropping trailing frames.',
    'Moved digest verification into the batch commit stage to avoid extra buffer copies.',
    'All unit tests and deterministic regression checks passed with zero integrity warnings.',
  ],
  toolNames: [
    'read_file', 'edit_file', 'run_command', 'grep_search',
    'list_dir', 'apply_patch', 'inspect_metrics', 'verify_checksum',
  ],
};

function toUint8(str) {
  const buf = Buffer.from(str, 'utf8');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function generateSourceFile(rng, theme, fileIndex, lineCount) {
  const filePath = theme.files[fileIndex % theme.files.length];
  const isRust = filePath.endsWith('.rs');
  const lines = [];
  const primary = theme.identifiers[fileIndex % theme.identifiers.length];
  const secondary = theme.identifiers[(fileIndex + 5) % theme.identifiers.length];
  lines.push(isRust ? `//! Module ${primary} (${filePath})` : `/** Module ${primary} (${filePath}) */`);
  lines.push(
    isRust
      ? `use crate::common::{${secondary}, MetricsSink, StateDigest};`
      : `import { ${secondary}, MetricsSink, StateDigest } from './common.js';`,
  );
  lines.push('');

  const verbs = ['validate', 'reconcile', 'compact', 'dispatch', 'serialize', 'verify', 'hydrate', 'drain', 'snapshot', 'rotate', 'merge', 'evict'];
  const nouns = ['header', 'segment', 'window', 'cursor', 'journal', 'envelope', 'bucket', 'frame', 'quorum', 'batch', 'receipt', 'checkpoint'];

  let fnIdx = 0;
  while (lines.length < lineCount) {
    const idA = theme.identifiers[(fileIndex * 3 + fnIdx) % theme.identifiers.length];
    const idB = theme.identifiers[(fileIndex + fnIdx * 5 + 2) % theme.identifiers.length];
    const verb = verbs[(fnIdx + fileIndex) % verbs.length];
    const noun = nouns[(fnIdx * 3 + fileIndex) % nouns.length];
    const limit = 16 + (rng.u32() % 4096);
    const mask = (rng.u32() & 0xffff).toString(16).padStart(4, '0');
    const step = 3 + (rng.u32() % 29);
    const errCode = `ERR_${idA.toUpperCase().slice(0, 6)}_${noun.toUpperCase()}_${fnIdx}`;
    const mode = fnIdx % 3;

    if (isRust) {
      lines.push(`/// ${verb} ${noun} state for ${idA} using ${idB} bounds (limit=${limit}).`);
      lines.push(`pub fn ${verb}_${noun}_${fnIdx}(ctx: &mut ${primary}, input: &[u8], epoch: u64) -> Result<usize, Error> {`);
      if (mode === 0) {
        lines.push(`    if input.len() < ${step} { return Err(Error::new("${errCode}", epoch)); }`);
        lines.push(`    let mut acc: u64 = (epoch ^ 0x${mask}) + ${limit};`);
        lines.push(`    for (idx, chunk) in input.chunks(${step}).enumerate() {`);
        lines.push(`        let delta = ctx.estimate_${idB.toLowerCase()}(idx as u64, chunk.len());`);
        lines.push(`        acc = acc.wrapping_mul(${31 + (fnIdx % 7)}).wrapping_add(delta ^ (chunk[0] as u64));`);
        lines.push(`        if acc % ${step + 5} == 0 { ctx.record_checkpoint("${idA}:${noun}", idx, acc); }`);
        lines.push(`    }`);
      } else if (mode === 1) {
        lines.push(`    let mut cursor = ctx.open_${noun}_cursor(epoch, ${limit})?;`);
        lines.push(`    while let Some(slice) = cursor.next_window(${step * 8}) {`);
        lines.push(`        let digest = StateDigest::fold(slice, 0x${mask});`);
        lines.push(`        if !ctx.accept_${idB.toLowerCase()}(&digest) { return Err(Error::mismatch("${errCode}")); }`);
        lines.push(`    }`);
        lines.push(`    let acc = cursor.finalize_epoch("${theme.project}:${fnIdx}");`);
      } else {
        lines.push(`    let tag = format!("${theme.project}/${idA}/${noun}#{}", epoch + ${fnIdx});`);
        lines.push(`    let mut slots = Vec::with_capacity(${16 + (fnIdx % 64)});`);
        lines.push(`    for slot in 0..${8 + (fnIdx % 12)} { slots.push((slot as u64 * ${step}) ^ 0x${mask}); }`);
        lines.push(`    let acc = ctx.apply_${verb}(&tag, &slots, input.len());`);
      }
      lines.push(`    ctx.commit_window(${fnIdx}, acc as usize, "${errCode}");`);
      lines.push(`    Ok((acc & 0x3fff) as usize)`);
      lines.push(`}`);
      lines.push('');
    } else {
      lines.push(`/** ${verb} ${noun} state for ${idA} with ${idB} guard (limit=${limit}). */`);
      lines.push(`export function ${verb}${idA}${fnIdx}(ctx: ${primary}, input: Uint8Array, epoch: number): number {`);
      if (mode === 0) {
        lines.push(`  if (input.length < ${step}) throw new RangeError('${errCode}: short input');`);
        lines.push(`  let acc = ((epoch ^ 0x${mask}) + ${limit}) >>> 0;`);
        lines.push(`  for (let idx = 0; idx < input.length; idx += ${step}) {`);
        lines.push(`    const delta = ctx.estimate${idB}(idx, input.length - idx);`);
        lines.push(`    acc = (Math.imul(acc, ${31 + (fnIdx % 7)}) + (delta ^ input[idx])) >>> 0;`);
        lines.push(`    if (acc % ${step + 5} === 0) ctx.recordCheckpoint('${idA}:${noun}', idx, acc);`);
        lines.push(`  }`);
      } else if (mode === 1) {
        lines.push(`  const cursor = ctx.open${idB}Cursor(epoch, ${limit});`);
        lines.push(`  for (const slice of cursor.windows(${step * 8})) {`);
        lines.push(`    const digest = StateDigest.fold(slice, 0x${mask});`);
        lines.push(`    if (!ctx.accept${idA}(digest)) throw new Error('${errCode}: digest mismatch');`);
        lines.push(`  }`);
        lines.push(`  const acc = cursor.finalizeEpoch('${theme.project}:${noun}#${fnIdx}');`);
      } else {
        lines.push(`  const tag = '${theme.project}/${idA}/${noun}#' + (epoch + ${fnIdx});`);
        lines.push(`  const slots = new Uint32Array(${8 + (fnIdx % 12)});`);
        lines.push(`  for (let s = 0; s < slots.length; s++) slots[s] = (s * ${step}) ^ 0x${mask};`);
        lines.push(`  const acc = ctx.apply${idB}(tag, slots, input.length);`);
      }
      lines.push(`  ctx.commitWindow(${fnIdx}, acc, '${errCode}');`);
      lines.push(`  return acc & 0x3fff;`);
      lines.push(`}`);
      lines.push('');
    }
    fnIdx++;
  }
  return lines.slice(0, lineCount);
}

function formatLineNumbered(lines, startLine = 1, width = 5) {
  const out = new Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    out[i] = `${String(startLine + i).padStart(width, ' ')}: ${lines[i]}`;
  }
  return out.join('\n');
}

function mutateSourceLines(rng, theme, prevLines, versionIdx) {
  const lines = prevLines.slice();
  const insertAt = 8 + (rng.u32() % 35);
  const insertCount = 2 + (rng.u32() % 4);
  const added = [];
  for (let k = 0; k < insertCount; k++) {
    added.push(`  // rev-${versionIdx}.${k}: guard ${rng.pick(theme.identifiers)} invariant (mask=0x${rng.hex(2)})`);
  }
  lines.splice(insertAt, 0, ...added);
  const edits = 4 + (rng.u32() % 5);
  for (let e = 0; e < edits; e++) {
    const pos = 70 + (rng.u32() % (lines.length - 90));
    lines[pos] = lines[pos] + ` /* rev_${versionIdx}_${e} */`;
  }
  return lines;
}

function makeToolDefinitions(theme) {
  const defs = [];
  for (let i = 0; i < 42; i++) {
    const name = `${theme.toolNames[i % theme.toolNames.length]}_v${Math.floor(i / theme.toolNames.length) + 1}`;
    const idA = theme.identifiers[i % theme.identifiers.length];
    const idB = theme.identifiers[(i + 7) % theme.identifiers.length];
    defs.push({
      name,
      description: `Execute ${name} against ${theme.project} workspace (${idA} -> ${idB}). Returns structured diagnostic records, byte offsets, checksums, and execution trace spans without mutating unrelated workspace segments.`,
      input_schema: {
        type: 'object',
        additionalProperties: false,
        required: ['targetPath', 'mode', 'budgetMs'],
        properties: {
          targetPath: { type: 'string', description: `Relative path under ${theme.cwd} for ${idA} inspection.` },
          mode: { type: 'string', enum: ['fast', 'strict', 'audit', 'replay'] },
          budgetMs: { type: 'integer', minimum: 50, maximum: 60000, default: 5000 },
          includeTrace: { type: 'boolean', default: true },
          maxLines: { type: 'integer', minimum: 1, maximum: 4000, default: 1200 },
          filters: { type: 'array', items: { type: 'string' }, description: `Filter tags for ${idB} collector.` },
          encoding: { type: 'string', enum: ['utf8', 'binary', 'jsonl'], default: 'utf8' },
          checksumAlg: { type: 'string', enum: ['sha256', 'crc32'], default: 'sha256' },
        },
      },
    });
  }
  return defs;
}

function buildManifest(meta, rawEntries) {
  const manifestEntries = rawEntries.map((e) => ({
    path: e.path,
    bytes: e.content.byteLength,
    sha256: crypto.createHash('sha256').update(e.content).digest('hex'),
  }));
  const manifest = {
    formatVersion: 3,
    minReaderVersion: meta.orca ? 2 : 1,
    appVersion: meta.appVersion,
    platform: meta.platform,
    exportedAt: meta.exportedAt,
    agentKind: meta.agentKind,
    title: meta.title,
    workspaceKind: 'project',
    originalWorkingDir: meta.cwd,
    sdkSessionIds: meta.sdkSessionIds,
    activeSdkSessionId: meta.sdkSessionIds[meta.sdkSessionIds.length - 1] ?? null,
    exportFidelity: 'full',
    counts: { messages: meta.messageCount, media: meta.mediaCount },
    entries: manifestEntries,
    transcripts: meta.transcripts,
    ...(meta.orca ? { orca: meta.orca } : {}),
  };
  return toUint8(JSON.stringify(manifest, null, 2) + '\n');
}

function generateBundleA(rng, theme, opts) {
  const sessionId = rng.uuid();
  const sdkSessionId = rng.uuid();
  const nodeBuf = rng.bytes(5);
  const model = theme.models[0];
  const providerId = theme.providers[0];
  const lnWidth = theme.lineNumWidth ?? 5;
  const turnCount = opts.bundleATurns ?? 1000;
  const mediaCopies = opts.bundleAMediaCopies ?? 18;
  const srcFiles = [0, 1, 2, 3].map((i) => generateSourceFile(rng, theme, i, 340));

  // 1 unique 16 KiB PNG duplicated across repeated architecture diagram captures
  const uniqA = makeSyntheticPng(rng, 16 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450);
  const uniqAB64 = Buffer.from(uniqA).toString('base64');
  const mediaEntries = [];
  const mediaMap = [];
  for (let m = 0; m < mediaCopies; m++) {
    const filename = `diag-${String(m + 1).padStart(2, '0')}.png`;
    const zipPath = `media/${filename}`;
    mediaEntries.push({ path: zipPath, content: new Uint8Array(uniqA) });
    mediaMap.push({
      url: `cindy-image://${sessionId}/${filename}`,
      scheme: 'cindy-image',
      kind: 'image',
      zipPath,
      imageHost: sessionId,
      filename,
    });
  }

  const msgLines = [];
  const transcriptLines = [];
  const traceLines = [];

  let tsMs = theme.baseEpochMs;
  let prevUuid = null;
  let inputTokens = 8400;
  let cacheReadTokens = 7200;
  let cumulativeCost = 14200;
  let heapKb = 96000;
  let rssKb = 184000;

  for (let i = 0; i < turnCount; i++) {
    const dt = 500 + (i % 7) * 180 + rng.int(10, 80);
    tsMs += dt;
    const iso = new Date(tsMs).toISOString();
    const uuid = rng.uuidv7(tsMs, i + 1, nodeBuf);
    const requestId = `req_${theme.project.slice(0, 4)}_${String(Math.floor(i / 2)).padStart(5, '0')}`;
    const seq = i + 1;

    const kind = i % 4;
    let role, dbContent, claudeType, claudeMessage;
    let toolUseId = null;
    let toolUseResult;

    const deltaIn = 120 + (i % 13) * 35;
    const outTok = kind === 1 || kind === 3 ? (110 + (i % 11) * 28) : 0;
    const cacheCreate = i % 16 === 0 ? 640 : 0;
    cacheReadTokens = Math.max(0, inputTokens - 160);
    inputTokens += deltaIn;
    const durationMs = 240 + (i % 9) * 140;
    const ttftMs = 95 + (i % 5) * 35;
    cumulativeCost += Math.round((deltaIn * 3 + outTok * 15) / 10);

    const spanTrace = [tsMs - durationMs, tsMs - durationMs + ttftMs, tsMs - Math.floor(durationMs / 3), tsMs];

    if (i === 12) {
      role = 'user';
      claudeType = 'user';
      const note = `Architecture diagram check: ${theme.zhNotes[0]}`;
      dbContent = `${note}\n![diag](cindy-image://${sessionId}/diag-01.png)`;
      claudeMessage = {
        role: 'user',
        content: [
          { type: 'text', text: note },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: uniqAB64 } },
        ],
      };
    } else if (kind === 0) {
      role = 'user';
      claudeType = 'user';
      const text = `[Step ${seq}] ${theme.zhNotes[i % theme.zhNotes.length]}\nFile: ${theme.files[i % theme.files.length]}\nContext: ${theme.enNotes[(i * 3) % theme.enNotes.length]}`;
      dbContent = text;
      claudeMessage = { role: 'user', content: [{ type: 'text', text }] };
    } else if (kind === 1) {
      role = 'assistant';
      claudeType = 'assistant';
      toolUseId = `toolu_${sdkSessionId.slice(0, 8)}_${String(seq).padStart(5, '0')}`;
      const toolName = theme.toolNames[i % theme.toolNames.length];
      const inputObj = {
        path: `${theme.cwd}/${theme.files[i % theme.files.length]}`,
        startLine: 1 + ((i * 17) % 140),
        endLine: 120 + ((i * 17) % 140),
        includeMetrics: true,
        tag: `${theme.branch}#${seq}`,
      };
      dbContent = JSON.stringify({
        type: 'tool_use',
        id: toolUseId,
        name: toolName,
        input: inputObj,
        thought: theme.enNotes[i % theme.enNotes.length],
      });
      claudeMessage = {
        id: `msg_${seq}`,
        role: 'assistant',
        model,
        content: [
          { type: 'thinking', thinking: theme.enNotes[i % theme.enNotes.length] },
          { type: 'tool_use', id: toolUseId, name: toolName, input: inputObj },
        ],
        usage: {
          input_tokens: inputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheCreate,
          output_tokens: outTok,
        },
      };
    } else if (kind === 2) {
      role = 'tool';
      claudeType = 'user';
      toolUseId = `toolu_${sdkSessionId.slice(0, 8)}_${String(seq - 1).padStart(5, '0')}`;
      const fileIdx = (i >> 2) % srcFiles.length;
      const lines = srcFiles[fileIdx];
      let payloadText;
      if (i % 16 === 2) {
        const start = (i * 5) % 80;
        payloadText = formatLineNumbered(lines.slice(start, start + 120), start + 1, lnWidth);
      } else if (i % 16 === 6) {
        const f = theme.files[fileIdx];
        const diffLines = [
          `diff --git a/${f} b/${f}`,
          `--- a/${f}`,
          `+++ b/${f}`,
          `@@ -${20 + (i % 80)},14 +${20 + (i % 80)},16 @@`,
        ];
        for (let k = 0; k < 20; k++) {
          diffLines.push((k === 5 ? '-' : k === 6 ? '+' : ' ') + lines[(20 + (i % 80) + k) % lines.length]);
        }
        payloadText = diffLines.join('\n');
      } else {
        const logLines = [`$ test-runner --filter ${theme.identifiers[i % theme.identifiers.length]} --seed ${seq}`];
        for (let k = 0; k < 10; k++) {
          logLines.push(
            `[${new Date(tsMs - 200 + k * 10).toISOString()}] PASS case_${k} (${theme.identifiers[(i + k) % theme.identifiers.length]}) elapsed=${15 + (k % 5) * 4}ms rss=${rssKb + k * 16}KB`,
          );
        }
        payloadText = logLines.join('\n');
      }
      dbContent = JSON.stringify({
        type: 'tool_result',
        tool_use_id: toolUseId,
        is_error: false,
        content: payloadText,
      });
      toolUseResult = {
        status: 'ok',
        bytes: Buffer.byteLength(payloadText, 'utf8'),
        durationMs,
        stdout: payloadText,
      };
      claudeMessage = {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: payloadText }],
      };
    } else {
      role = 'assistant';
      claudeType = 'assistant';
      const text = `${theme.zhNotes[(i + 2) % theme.zhNotes.length]}\n\nSummary (${theme.identifiers[i % theme.identifiers.length]}):\n- ${theme.enNotes[(i + 1) % theme.enNotes.length]}\n- Verified checkpoint #${seq} (${inputTokens} in / ${outTok} out).`;
      dbContent = text;
      claudeMessage = {
        id: `msg_${seq}`,
        role: 'assistant',
        model,
        content: [{ type: 'text', text }],
        usage: {
          input_tokens: inputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheCreate,
          output_tokens: outTok,
        },
      };
    }

    const agentMetaObj = {
      uuid,
      parentUuid: prevUuid,
      sdkSessionId,
      model,
      providerId,
      requestId,
      turnUsageDetails: {
        inputTokens,
        cacheReadTokens,
        cacheCreationTokens: cacheCreate,
        outputTokens: outTok,
        durationMs,
        ttftMs,
        cumulativeCostMicroUsd: cumulativeCost,
        spanTrace,
      },
    };
    msgLines.push(JSON.stringify({
      id: `msg-${String(seq).padStart(6, '0')}`,
      sessionId,
      seq,
      role,
      createdAt: iso,
      createdAtMs: tsMs,
      toolUseId,
      content: dbContent,
      agentMeta: JSON.stringify(agentMetaObj),
    }));
    transcriptLines.push(JSON.stringify({
      parentUuid: prevUuid,
      isSidechain: false,
      userType: 'external',
      cwd: theme.cwd,
      sessionId: sdkSessionId,
      version: theme.appVersion,
      gitBranch: theme.branch,
      type: claudeType,
      uuid,
      timestamp: iso,
      requestId,
      providerId,
      durationMs,
      ttftMs,
      cumulativeCostMicroUsd: cumulativeCost,
      spanTrace,
      message: claudeMessage,
      ...(toolUseResult ? { toolUseResult } : {}),
    }));
    prevUuid = uuid;

    // Structured telemetry spans placed between messages.jsonl and transcripts/ (>2 MiB separation)
    for (let s = 0; s < 5; s++) {
      const spanTs = tsMs - durationMs + s * Math.max(15, Math.floor(durationMs / 5));
      heapKb += 4 + (s === 4 ? -12 : 3);
      rssKb += 6 + (s === 4 ? -16 : 4);
      traceLines.push(JSON.stringify({
        seq: i * 5 + s + 1,
        sessionId,
        turnSeq: seq,
        requestId,
        phase: ['dispatch', 'prompt_cache', 'tool_exec', 'post_hook', 'commit'][s],
        timestamp: new Date(spanTs).toISOString(),
        tsMs: spanTs,
        elapsedMs: 18 + s * 24 + (i % 7) * 5,
        inputTokens: inputTokens + s * 4,
        cacheReadTokens,
        outputTokens: s === 4 ? outTok : Math.floor(outTok * (s / 4)),
        heapUsedKb: heapKb,
        rssKb,
        cumulativeCostMicroUsd: cumulativeCost,
        status: 'ok',
        model,
        providerId,
      }));
    }
  }

  const transcriptPath = `transcripts/claude/${sdkSessionId}.jsonl`;
  const bodyEntries = [
    {
      path: 'session.json',
      content: toUint8(JSON.stringify({
        id: sessionId,
        title: `${theme.project}: single-agent optimization audit`,
        workingDir: theme.cwd,
        workspaceKind: 'project',
        model,
        effort: 'high',
        permissionMode: 'auto',
        providerId,
        status: 'idle',
        sdkSessionId,
        totalTokenUsage: inputTokens,
        totalCostUsd: Number((cumulativeCost / 1e6).toFixed(6)),
        contextTokens: inputTokens,
        contextWindow: 200000,
        agentKind: 'cc',
        createdAt: theme.baseEpochMs,
        updatedAt: tsMs,
      }, null, 2) + '\n'),
    },
    { path: 'media-map.json', content: toUint8(JSON.stringify(mediaMap, null, 2) + '\n') },
    { path: 'messages.jsonl', content: toUint8(msgLines.join('\n') + '\n') },
    ...mediaEntries,
    { path: 'telemetry/turn-spans.jsonl', content: toUint8(traceLines.join('\n') + '\n') },
    { path: transcriptPath, content: toUint8(transcriptLines.join('\n') + '\n') },
  ];
  const manifestBuf = buildManifest({
    appVersion: theme.appVersion,
    platform: theme.platform,
    exportedAt: new Date(tsMs + 5000).toISOString(),
    agentKind: 'cc',
    title: `${theme.project}: single-agent optimization audit`,
    cwd: theme.cwd,
    sdkSessionIds: [sdkSessionId],
    messageCount: turnCount,
    mediaCount: mediaEntries.length,
    transcripts: [{ sdkSessionId, path: transcriptPath }],
  }, bodyEntries);

  return {
    name: 'single-agent-session',
    headerVersion: 1,
    entries: [{ path: 'manifest.json', content: manifestBuf }, ...bodyEntries],
  };
}

function generateBundleB(rng, theme, opts) {
  const sessionId = rng.uuid();
  const forkSids = [rng.uuid(), rng.uuid(), rng.uuid()];
  const nodeBuf = rng.bytes(5);
  const model = theme.models[1];
  const providerId = theme.providers[0];
  const lnWidth = theme.lineNumWidth ?? 5;
  const sharedTurns = opts.bundleBSharedTurns ?? 152;
  const tailTurns = opts.bundleBTailTurns ?? 38;

  // 12 binary PNGs built from 3 unique incompressible blobs (64 KiB unique total, 356 KiB raw)
  const uniquePngs = [
    makeSyntheticPng(rng, 38 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450),
    makeSyntheticPng(rng, 13 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450),
    makeSyntheticPng(rng, 13 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450),
  ];
  const uniquePngB64 = uniquePngs.map((b) => Buffer.from(b).toString('base64'));
  const imgAssign = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 2, 2];
  const mediaEntries = [];
  const mediaMap = [];
  for (let m = 0; m < 12; m++) {
    const filename = `img-${String(m + 1).padStart(2, '0')}.png`;
    const zipPath = `media/${filename}`;
    mediaEntries.push({ path: zipPath, content: new Uint8Array(uniquePngs[imgAssign[m]]) });
    mediaMap.push({
      url: `cindy-image://${sessionId}/${filename}`,
      scheme: 'cindy-image',
      kind: 'image',
      zipPath,
      imageHost: sessionId,
      filename,
    });
  }

  let fileVersions = [0, 1, 2, 3].map((i) => generateSourceFile(rng, theme, i, 640));
  let tsMs = theme.baseEpochMs + 3600_000;
  let prevUuid = null;
  let inputTokens = 12000;
  let cumulativeCost = 22000;

  const sharedPrefixTurns = [];
  const dbMsgLines = [];
  let snapshotIdx = 0;

  for (let t = 0; t < sharedTurns; t++) {
    tsMs += 600 + (t % 7) * 210 + rng.int(5, 45);
    const iso = new Date(tsMs).toISOString();
    const uuid = rng.uuidv7(tsMs, t + 1, nodeBuf);
    const seq = t + 1;
    const reqId = `req_fork_${String(Math.floor(t / 2)).padStart(4, '0')}`;
    const durationMs = 260 + (t % 9) * 180;
    const outTok = t % 2 === 1 ? (140 + (t % 7) * 40) : 0;
    const cacheRead = Math.max(0, inputTokens - 180);
    inputTokens += 150 + (t % 11) * 45;
    cumulativeCost += Math.round((inputTokens * 2 + outTok * 15) / 100);

    let role, claudeType, claudeMessage, dbContent;
    let toolUseId = null;

    if (t === 5 || t === 55 || t === 105) {
      const imgIdx = t === 5 ? 0 : t === 55 ? 1 : 2;
      role = 'user';
      claudeType = 'user';
      const note = `Screenshot #${imgIdx + 1}: ${theme.zhNotes[imgIdx]} (${theme.enNotes[imgIdx]})`;
      const imgNum = imgIdx === 0 ? 1 : imgIdx === 1 ? 9 : 11;
      dbContent = `${note}\n![shot](cindy-image://${sessionId}/img-${String(imgNum).padStart(2, '0')}.png)`;
      claudeMessage = {
        role: 'user',
        content: [
          { type: 'text', text: note },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: uniquePngB64[imgIdx] } },
        ],
      };
    } else if (t > 0 && t % 7 === 0 && snapshotIdx < 20) {
      const fIdx = snapshotIdx % 4;
      const rev = Math.floor(snapshotIdx / 4);
      if (rev > 0) fileVersions[fIdx] = mutateSourceLines(rng, theme, fileVersions[fIdx], rev);
      snapshotIdx++;
      const numbered = formatLineNumbered(fileVersions[fIdx], 1, lnWidth);
      role = 'tool';
      claudeType = 'user';
      toolUseId = `toolu_snap_${String(snapshotIdx).padStart(3, '0')}`;
      dbContent = JSON.stringify({
        type: 'tool_result',
        tool_use_id: toolUseId,
        file: theme.files[fIdx],
        revision: rev,
        content: numbered,
      });
      claudeMessage = {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: false, content: numbered }],
      };
    } else if (t % 2 === 0) {
      role = 'user';
      claudeType = 'user';
      const logLine = `[turn ${seq}] ${theme.zhNotes[t % theme.zhNotes.length]} | ${theme.enNotes[(t * 5) % theme.enNotes.length]} | metrics: latency=${durationMs}ms`;
      dbContent = logLine;
      claudeMessage = { role: 'user', content: [{ type: 'text', text: logLine }] };
    } else {
      role = 'assistant';
      claudeType = 'assistant';
      const reply = `Analysis #${seq} (${theme.identifiers[t % theme.identifiers.length]}): ${theme.enNotes[(t + 2) % theme.enNotes.length]}\n${theme.zhNotes[(t + 1) % theme.zhNotes.length]}`;
      dbContent = reply;
      claudeMessage = {
        id: `msg_f_${seq}`,
        role: 'assistant',
        model,
        content: [{ type: 'text', text: reply }],
        usage: { input_tokens: inputTokens, cache_read_input_tokens: cacheRead, output_tokens: outTok },
      };
    }

    sharedPrefixTurns.push({
      parentUuid: prevUuid,
      isSidechain: false,
      cwd: theme.cwd,
      version: theme.appVersion,
      gitBranch: theme.branch,
      type: claudeType,
      uuid,
      timestamp: iso,
      requestId: reqId,
      durationMs,
      cumulativeCostMicroUsd: cumulativeCost,
      message: claudeMessage,
    });
    dbMsgLines.push(JSON.stringify({
      id: `bmsg-${String(seq).padStart(5, '0')}`,
      sessionId,
      seq,
      role,
      createdAt: iso,
      createdAtMs: tsMs,
      toolUseId,
      content: dbContent,
      agentMeta: JSON.stringify({
        uuid,
        parentUuid: prevUuid,
        sdkSessionId: forkSids[2],
        model,
        providerId,
        requestId: reqId,
        inputTokens,
        cacheReadTokens: cacheRead,
        outputTokens: outTok,
        durationMs,
        cumulativeCostMicroUsd: cumulativeCost,
      }),
    }));
    prevUuid = uuid;
  }

  const forkEntries = [];
  const transcriptRefs = [];
  for (let f = 0; f < 3; f++) {
    const fSid = forkSids[f];
    const lines = sharedPrefixTurns.map((turn) => JSON.stringify({ ...turn, sessionId: fSid, forkBranch: `fork-${f}` }));
    let fPrev = prevUuid;
    let fTs = tsMs + f * 60_000;
    let fIn = inputTokens;
    let fCost = cumulativeCost;
    for (let k = 0; k < tailTurns; k++) {
      fTs += 500 + (k % 5) * 190 + rng.int(5, 35);
      const iso = new Date(fTs).toISOString();
      const uuid = rng.uuidv7(fTs, 200 + f * 60 + k, nodeBuf);
      const outTok = k % 2 === 1 ? (110 + (k % 7) * 35) : 0;
      const cacheRead = Math.max(0, fIn - 140);
      fIn += 130 + (k % 9) * 40;
      fCost += Math.round((fIn * 2 + outTok * 15) / 100);
      let msg;
      if (f === 2 && k < 4) {
        fileVersions[k] = mutateSourceLines(rng, theme, fileVersions[k], 5 + f);
        const numbered = formatLineNumbered(fileVersions[k], 1, lnWidth);
        msg = {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: `toolu_tail_${f}_${k}`, is_error: false, content: numbered }],
        };
      } else {
        const text = `[fork-${f} tail ${k + 1}] ${theme.enNotes[(k + f * 2) % theme.enNotes.length]} | ${theme.zhNotes[(k + f) % theme.zhNotes.length]}`;
        msg = k % 2 === 0
          ? { role: 'user', content: [{ type: 'text', text }] }
          : {
              id: `msg_f${f}_t${k}`,
              role: 'assistant',
              model,
              content: [{ type: 'text', text }],
              usage: { input_tokens: fIn, cache_read_input_tokens: cacheRead, output_tokens: outTok },
            };
      }
      lines.push(JSON.stringify({
        parentUuid: fPrev,
        isSidechain: false,
        cwd: theme.cwd,
        version: theme.appVersion,
        gitBranch: `${theme.branch}-f${f}`,
        type: k % 2 === 0 ? 'user' : 'assistant',
        uuid,
        timestamp: iso,
        requestId: `req_f${f}_${String(k).padStart(3, '0')}`,
        durationMs: 220 + (k % 8) * 140,
        cumulativeCostMicroUsd: fCost,
        sessionId: fSid,
        forkBranch: `fork-${f}`,
        message: msg,
      }));
      fPrev = uuid;
    }
    const tp = `transcripts/claude/fork-${f}.jsonl`;
    forkEntries.push({ path: tp, content: toUint8(lines.join('\n') + '\n') });
    transcriptRefs.push({ sdkSessionId: fSid, path: tp });
  }

  const bodyEntries = [
    {
      path: 'session.json',
      content: toUint8(JSON.stringify({
        id: sessionId,
        title: `${theme.project}: fork chain & evolving snapshots`,
        workingDir: theme.cwd,
        workspaceKind: 'project',
        model,
        effort: 'high',
        permissionMode: 'auto',
        providerId,
        status: 'idle',
        sdkSessionId: forkSids[2],
        totalTokenUsage: inputTokens,
        totalCostUsd: Number((cumulativeCost / 1e6).toFixed(6)),
        contextTokens: inputTokens,
        contextWindow: 200000,
        agentKind: 'cc',
        createdAt: theme.baseEpochMs + 3600_000,
        updatedAt: tsMs,
      }, null, 2) + '\n'),
    },
    { path: 'media-map.json', content: toUint8(JSON.stringify(mediaMap, null, 2) + '\n') },
    { path: 'messages.jsonl', content: toUint8(dbMsgLines.join('\n') + '\n') },
    ...mediaEntries,
    ...forkEntries,
  ];
  const manifestBuf = buildManifest({
    appVersion: theme.appVersion,
    platform: theme.platform,
    exportedAt: new Date(tsMs + 90_000).toISOString(),
    agentKind: 'cc',
    title: `${theme.project}: fork chain & evolving snapshots`,
    cwd: theme.cwd,
    sdkSessionIds: forkSids,
    messageCount: dbMsgLines.length,
    mediaCount: mediaEntries.length,
    transcripts: transcriptRefs,
  }, bodyEntries);

  return {
    name: 'fork-chain-and-media',
    headerVersion: 1,
    entries: [{ path: 'manifest.json', content: manifestBuf }, ...bodyEntries],
  };
}

function generateBundleC(rng, theme, opts) {
  const leadSessionId = rng.uuid();
  const leadSdkId = rng.uuid();
  const nodeBuf = rng.bytes(5);
  const lnWidth = theme.lineNumWidth ?? 5;
  const workerTurns = opts.bundleCWorkerTurns ?? 110;
  const workerMediaEach = opts.bundleCWorkerShotsEach ?? 14;
  const toolDefs = makeToolDefinitions(theme);
  const systemPromptBase = [
    `You are an Orca autonomous engineering worker operating inside ${theme.cwd} (${theme.project}).`,
    ...theme.enNotes,
    ...theme.zhNotes,
    'Strict invariants: preserve exact wire compatibility, maintain deterministic ordering, never drop audit checksums, verify every edge case before reporting completion.',
  ].join('\n');
  const sharedRepoFiles = [0, 1, 4, 5].map((i) => generateSourceFile(rng, theme, i, 420));

  // 2 unique 16 KiB PNGs (32 KiB unique floor) duplicated across lead & 4 workers' verification screenshots
  const uniqShots = [
    makeSyntheticPng(rng, 16 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450),
    makeSyntheticPng(rng, 16 * 1024, theme.pngWidth ?? 800, theme.pngHeight ?? 450),
  ];
  const uniqShotsB64 = uniqShots.map((b) => Buffer.from(b).toString('base64'));
  const totalShots = 4 + 4 * workerMediaEach;
  const mediaEntries = [];
  const mediaMap = [];
  for (let m = 0; m < totalShots; m++) {
    const filename = m < 4
      ? `lead-shot-${String(m + 1).padStart(2, '0')}.png`
      : `worker-${Math.floor((m - 4) / workerMediaEach)}-shot-${String(((m - 4) % workerMediaEach) + 1).padStart(2, '0')}.png`;
    const zipPath = `media/${filename}`;
    mediaEntries.push({ path: zipPath, content: new Uint8Array(uniqShots[m % 2]) });
    mediaMap.push({
      url: `cindy-image://${leadSessionId}/${filename}`,
      scheme: 'cindy-image',
      kind: 'image',
      zipPath,
      imageHost: leadSessionId,
      filename,
    });
  }

  let tsMs = theme.baseEpochMs + 7200_000;
  const leadMsgs = [];
  const leadTranscript = [];
  let leadPrev = null;
  for (let i = 0; i < 44; i++) {
    tsMs += 800 + (i % 5) * 140;
    const iso = new Date(tsMs).toISOString();
    const uuid = rng.uuidv7(tsMs, i + 1, nodeBuf);
    const text = `[Lead #${i + 1}] Coordinate worker ${i % 4}: ${theme.zhNotes[i % theme.zhNotes.length]} (${theme.enNotes[i % theme.enNotes.length]})`;
    leadMsgs.push(JSON.stringify({
      id: `lead-${String(i + 1).padStart(4, '0')}`,
      sessionId: leadSessionId,
      seq: i + 1,
      role: i % 2 === 0 ? 'user' : 'assistant',
      createdAt: iso,
      createdAtMs: tsMs,
      toolUseId: null,
      content: text,
      agentMeta: JSON.stringify({ uuid, parentUuid: leadPrev, sdkSessionId: leadSdkId, model: theme.models[0] }),
    }));
    leadTranscript.push(JSON.stringify({
      parentUuid: leadPrev,
      sessionId: leadSdkId,
      uuid,
      timestamp: iso,
      type: i % 2 === 0 ? 'user' : 'assistant',
      message: { role: i % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text }] },
    }));
    leadPrev = uuid;
  }

  const workerEntries = [];
  const workerManifests = [];
  const roles = theme.workerRoles ?? ['implementer', 'verifier', 'profiler', 'auditor'];

  for (let w = 0; w < 4; w++) {
    const wSessionId = rng.uuid();
    const wThreadId = rng.uuid();
    const wNode = rng.bytes(5);
    const wDir = `${theme.cwd}/.worktrees/worker-${w}`;
    const wMsgs = [];
    const wRollout = [];
    let wTs = theme.baseEpochMs + 7210_000 + w * 2500;
    let wIn = 18000;
    let wCost = 9500;
    let wPrev = null;

    const workerTools = toolDefs.map((d) => ({
      ...d,
      description: `[worker-${w}/${roles[w]}] ${d.description}`,
    }));
    wRollout.push(JSON.stringify({
      timestamp: new Date(wTs).toISOString(),
      type: 'session_meta',
      payload: {
        id: wThreadId,
        workerIndex: w,
        workerRole: roles[w],
        cwd: wDir,
        model: theme.codexModel,
        providerId: theme.providers[1],
        systemPrompt: `${systemPromptBase}\nAssigned Role: ${roles[w]} (#${w})`,
        tools: workerTools,
      },
    }));

    for (let t = 0; t < workerTurns; t++) {
      wTs += 500 + (t % 7) * 160 + rng.int(5, 30);
      const iso = new Date(wTs).toISOString();
      const uuid = rng.uuidv7(wTs, t + 1, wNode);
      const seq = t + 1;
      const cacheRead = Math.max(0, wIn - 180);
      const outTok = t % 2 === 1 ? (120 + (t % 9) * 32) : 0;
      const dur = 180 + (t % 8) * 160;
      wIn += 140 + (t % 11) * 45;
      wCost += Math.round((wIn + outTok * 12) / 80);

      let role, dbContent, rolloutItem;
      let toolUseId = null;

      if (t === 4 || t === 56) {
        const sIdx = (w + (t === 4 ? 0 : 1)) % 2;
        role = 'user';
        dbContent = JSON.stringify({
          type: 'screenshot_check',
          worker: w,
          image: `cindy-image://${leadSessionId}/worker-${w}-shot-0${sIdx + 1}.png`,
        });
        rolloutItem = {
          type: 'response_item',
          payload: {
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_text', text: `Verify UI screenshot #${sIdx + 1} for worker-${w}` },
              { type: 'input_image', image_url: `data:image/png;base64,${uniqShotsB64[sIdx]}` },
            ],
          },
        };
      } else if (t % 20 === 6) {
        const fIdx = Math.floor(t / 20) % sharedRepoFiles.length;
        const lines = w === 0 ? sharedRepoFiles[fIdx] : mutateSourceLines(rng, theme, sharedRepoFiles[fIdx], w * 10 + t);
        const numbered = formatLineNumbered(lines, 1, lnWidth);
        role = 'tool';
        toolUseId = `call_w${w}_${String(seq).padStart(4, '0')}`;
        dbContent = JSON.stringify({
          type: 'function_call_output',
          call_id: toolUseId,
          file: theme.files[fIdx],
          output: numbered,
        });
        rolloutItem = {
          type: 'response_item',
          payload: { type: 'function_call_output', call_id: toolUseId, output: numbered },
        };
      } else if (t % 10 === 0) {
        role = 'assistant';
        const summary = `Worker ${w} (${roles[w]}) turn ${seq}: ${theme.enNotes[(t + w) % theme.enNotes.length]}`;
        dbContent = JSON.stringify({ type: 'tool_context', worker: w, summary, toolCount: workerTools.length });
        rolloutItem = {
          type: 'turn_context',
          payload: {
            turn: seq,
            cwd: wDir,
            model: theme.codexModel,
            summary,
            usage: {
              input_tokens: wIn,
              cached_input_tokens: cacheRead,
              output_tokens: outTok,
              duration_ms: dur,
              cumulative_cost_microusd: wCost,
            },
            ...(t === 0 || t === 50 ? { tools: workerTools } : {}),
          },
        };
      } else {
        role = t % 2 === 0 ? 'user' : 'assistant';
        const text = `[worker-${w}/${roles[w]} #${seq}] ${theme.zhNotes[(t + w) % theme.zhNotes.length]}\n${theme.enNotes[(t * 3 + w) % theme.enNotes.length]} (tokens=${wIn}, dur=${dur}ms)`;
        dbContent = text;
        rolloutItem = {
          type: 'response_item',
          payload: {
            type: 'message',
            role,
            content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
            usage: {
              input_tokens: wIn,
              cached_input_tokens: cacheRead,
              output_tokens: outTok,
              duration_ms: dur,
              cumulative_cost_microusd: wCost,
            },
          },
        };
      }

      wMsgs.push(JSON.stringify({
        id: `w${w}-msg-${String(seq).padStart(5, '0')}`,
        sessionId: wSessionId,
        seq,
        role,
        createdAt: iso,
        createdAtMs: wTs,
        toolUseId,
        content: dbContent,
        agentMeta: JSON.stringify({
          uuid,
          parentUuid: wPrev,
          sdkSessionId: wThreadId,
          model: theme.codexModel,
          providerId: theme.providers[1],
          workerIndex: w,
          turnUsageDetails: {
            inputTokens: wIn,
            cacheReadTokens: cacheRead,
            outputTokens: outTok,
            durationMs: dur,
            cumulativeCostMicroUsd: wCost,
          },
        }),
      }));
      wRollout.push(JSON.stringify({
        timestamp: iso,
        tsMs: wTs,
        uuid,
        parentUuid: wPrev,
        sessionId: wThreadId,
        workerIndex: w,
        ...rolloutItem,
      }));
      wPrev = uuid;
    }

    const prefix = `orca/workers/${w}`;
    const rolloutPath = `${prefix}/transcripts/codex/rollout.jsonl`;
    workerEntries.push(
      {
        path: `${prefix}/session.json`,
        content: toUint8(JSON.stringify({
          id: wSessionId,
          title: `Worker ${w} (${roles[w]})`,
          workingDir: wDir,
          workspaceKind: 'project',
          model: theme.codexModel,
          effort: 'high',
          permissionMode: 'auto',
          providerId: theme.providers[1],
          status: 'done',
          sdkSessionId: wThreadId,
          totalTokenUsage: wIn,
          totalCostUsd: Number((wCost / 1e6).toFixed(6)),
          agentKind: 'codex',
          orcaRole: 'worker',
          createdAt: theme.baseEpochMs + 7210_000,
          updatedAt: wTs,
        }, null, 2) + '\n'),
      },
      { path: `${prefix}/messages.jsonl`, content: toUint8(wMsgs.join('\n') + '\n') },
      { path: rolloutPath, content: toUint8(wRollout.join('\n') + '\n') },
    );
    workerManifests.push({
      index: w,
      agentKind: 'codex',
      providerId: theme.providers[1],
      title: `Worker ${w} (${roles[w]})`,
      role: roles[w],
      label: `worker-${w}`,
      status: 'done',
      focused: w === 0,
      sdkSessionIds: [wThreadId],
      activeSdkSessionId: wThreadId,
      counts: { messages: wMsgs.length },
      transcripts: [{ sdkSessionId: wThreadId, path: rolloutPath }],
    });
  }

  const leadTranscriptPath = `transcripts/claude/${leadSdkId}.jsonl`;
  const bodyEntries = [
    {
      path: 'session.json',
      content: toUint8(JSON.stringify({
        id: leadSessionId,
        title: `${theme.project}: Orca 4-worker team session`,
        workingDir: theme.cwd,
        workspaceKind: 'project',
        model: theme.models[0],
        effort: 'high',
        permissionMode: 'auto',
        providerId: theme.providers[0],
        status: 'idle',
        sdkSessionId: leadSdkId,
        agentKind: 'cc',
        orcaRole: 'lead',
        createdAt: theme.baseEpochMs + 7200_000,
        updatedAt: tsMs,
      }, null, 2) + '\n'),
    },
    { path: 'media-map.json', content: toUint8(JSON.stringify(mediaMap, null, 2) + '\n') },
    { path: 'messages.jsonl', content: toUint8(leadMsgs.join('\n') + '\n') },
    { path: leadTranscriptPath, content: toUint8(leadTranscript.join('\n') + '\n') },
    ...mediaEntries,
    ...workerEntries,
  ];
  const manifestBuf = buildManifest({
    appVersion: theme.appVersion,
    platform: theme.platform,
    exportedAt: new Date(tsMs + 120_000).toISOString(),
    agentKind: 'cc',
    title: `${theme.project}: Orca 4-worker team session`,
    cwd: theme.cwd,
    sdkSessionIds: [leadSdkId],
    messageCount: leadMsgs.length,
    mediaCount: mediaEntries.length,
    transcripts: [{ sdkSessionId: leadSdkId, path: leadTranscriptPath }],
    orca: { teamStatus: 'completed', workers: workerManifests },
  }, bodyEntries);

  return {
    name: 'orca-team-archive',
    headerVersion: 1,
    entries: [{ path: 'manifest.json', content: manifestBuf }, ...bodyEntries],
  };
}

export function generateCorpusSuite(options = {}) {
  const seed = options.seed ?? PUBLIC_SEED;
  const theme = options.theme ?? PUBLIC_THEME;
  const rng = createDeterministicRng(seed);
  return {
    suiteName: options.suiteName ?? 'public',
    bundles: [
      generateBundleA(rng, theme, options),
      generateBundleB(rng, theme, options),
      generateBundleC(rng, theme, options),
    ],
  };
}

export function generatePublicSuite() {
  return generateCorpusSuite({ seed: PUBLIC_SEED, theme: PUBLIC_THEME, suiteName: 'public' });
}

export function measureBundleRawBytes(bundle) {
  let total = 0;
  for (const e of bundle.entries) total += e.content.byteLength;
  return total;
}
