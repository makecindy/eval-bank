import crypto from 'node:crypto';

/**
 * Deterministic Mulberry32 PRNG.
 */
export function createRng(seed) {
  let state = (seed >>> 0) || 1;
  return {
    next() {
      state = (state + 0x6d2b79f5) >>> 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick(arr) {
      return arr[Math.floor(this.next() * arr.length)];
    },
    bool(p = 0.5) {
      return this.next() < p;
    },
    hex(len) {
      const chars = '0123456789abcdef';
      let out = '';
      for (let i = 0; i < len; i += 1) {
        out += chars[Math.floor(this.next() * 16)];
      }
      return out;
    },
    shuffle(arr) {
      const out = arr.slice();
      for (let i = out.length - 1; i > 0; i -= 1) {
        const j = Math.floor(this.next() * (i + 1));
        const tmp = out[i];
        out[i] = out[j];
        out[j] = tmp;
      }
      return out;
    },
  };
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export const DEFAULT_CORPUS = {
  idPrefix: 'pub',
  devices: [
    'dev-mac-studio-01',
    'dev-mbp-m4-02',
    'dev-linux-build-03',
    'dev-wsl-workstation-04',
  ],
  workingDirs: [
    '/Users/dev/workspace/cindy-core',
    '/Users/dev/workspace/cindy-mobile',
    '/Users/dev/workspace/cindy-relay',
    '/Users/dev/workspace/eval-bank',
    '/Users/dev/workspace/agent-sdk',
    '/Users/dev/workspace/docs-site',
  ],
  subdirs: [
    'packages/device-link/src',
    'packages/maker-shared/src',
    'apps/mobile/src/sync',
    'apps/desktop/src/main',
    'services/relay-edge/src',
    'crates/protocol/src',
    'tests/integration',
    'scripts/bench',
  ],
  fileStems: [
    'invokeDelta', 'invokeTransfer', 'historyViewDelta', 'sessionMessageReuse',
    'routedClient', 'listingReadCoalescer', 'transportBacklog', 'pushTransfer',
    'nodeCompression', 'remoteAgent', 'metadataContinuity', 'setupSnapshot',
    'stallDiagnostics', 'peerRecovery', 'cacheBudget', 'streamAssembler',
    'frameCodec', 'merkleIndex', 'walCheckpoint', 'quotaTracker',
  ],
  symbolVerbs: [
    'reconcile', 'compute', 'decode', 'encode', 'evict', 'normalize', 'compact',
    'verify', 'dispatch', 'coalesce', 'hydrate', 'serialize', 'inflate', 'prune',
    'merge', 'replay', 'checkpoint', 'validate',
  ],
  symbolNouns: [
    'DeltaBase', 'HistoryPage', 'MessageBody', 'WireFrame', 'SnapshotRing',
    'RevisionSuffix', 'ColdManifest', 'SessionRow', 'QuotaBucket', 'RunWindow',
    'PrefixLadder', 'PatchOp', 'ChunkDigest', 'PeerCursor', 'TransferHeader',
    'KeyTable', 'StreamBuffer', 'CacheEntry',
  ],
  cjkTopics: [
    '跨设备弱网同步延迟', '批量行刷新触发阈值回退', '移动端冷重连摘要上行膨胀',
    '流式文本追加导致整条消息重传', '工作摘要版本号后缀高频抖动', '并发读取基准淘汰错位',
    '本地持久化缓存体积上限控制', '多通道结构化目录轮询冗余', '字典压缩窗口命中率下降',
    '分页历史回溯与最新页缓存复用', '异步队列背压与帧边界对齐', '索引重排与键表编码开销',
    '断连恢复后的冷缓存集合调和', '长日志代码块与多语言字符集校验', '任务状态栏高频更新节流',
    '定时任务滑动窗口增量裁剪',
  ],
  enObservations: [
    'Observed wire amplification during bulk metadata refresh across active peers',
    'Detected redundant retransmission of unchanged markdown prefixes while streaming',
    'Measured upstream handshake spike when uploading full 64-hex SHA-256 manifests',
    'Confirmed multi-snapshot ring avoids full-page fallback under pipelined reads',
    'Profiled deflate dictionary match ratio against prior synchronized base payload',
    'Validated exact JSON parity for empty containers, floats, null fields, and emoji',
    'Traced revision suffix propagation across nested work summary child nodes',
    'Benchmarked recursive keyed array diff against coarse depth-2 row replacement',
    'Audited persistent cache serialization size under mobile background termination',
    'Inspected pagination cursor overlap when scrolling older transcript segments',
    'Evaluated 2-RTT set reconciliation bandwidth on partial state divergence',
    'Checked varint length framing and key-table interning on structured provider lists',
  ],
  cjkActions: [
    '建议改为按主键递归比对字段，仅下发变动属性与紧凑索引序列',
    '排查发现未命中易失基准时会直接回退整页快照，应结合持久化摘要跳过未变正文',
    '实测在流式输出阶段采用前缀复用加尾部追加指令，可将单次下行体积压缩至原来的十分之一',
    '需要同时保留最近多个已确认与在途基准，防止并发轮询携带旧标签时反复触发全量同步',
    '对比普通压缩与基于旧快照预置字典的原始流压缩，重复路径和模型标识几乎不再占用字节',
    '核对边界用例：空数组、空对象、中文标点、表情符号及原型同名普通键均须严格等价',
    '对冷启动重连场景，采用分层前缀哈希或紧凑摘要握手可避免每次上传数十千字节清单',
    '注意在 diff 前先校验所有 work 节点确实携带统一页级后缀，避免误改异常数据',
  ],
  agentKinds: ['claude-code', 'codex', 'gemini-cli', 'pi'],
  modelLabels: [
    'claude-sonnet-4-5',
    'claude-opus-4-1',
    'gpt-5.3-codex',
    'gemini-2.5-pro',
    'deepseek-r1-0528',
    'qwen3-coder-480b',
  ],
  tagsPool: [
    'device-link', 'perf', 'sync', 'mobile', 'relay', 'p0', 'p1',
    'refactor', 'sqlite', 'rpc', 'telemetry', 'ci', 'security', 'ux',
  ],
  sessionTitles: [
    '重构 device-link 跨设备增量同步协议',
    'Fix mobile cold-reconnect history delta miss',
    '优化弱网 JSON 压缩与字典复用策略',
    'Investigate provider quota sidebar polling lag',
    '排查 schedule 侧栏索引高频刷新流量消耗',
    'Implement binary patch encoder for sessions list',
    '修复并发 stale-base 读取回退全文问题',
    'Audit SessionMessageReuse cache eviction bounds',
    '支持多轮 Merkle 集合调和协议实验',
    'Optimize SQLite WAL checkpoint during streaming',
    '解决 CJK 长文本流式追加重复传输瓶颈',
    'Verify deterministic replay across macOS & Linux',
  ],
  toolNames: ['read_file', 'run_command', 'edit_file', 'grep_search', 'list_dir'],
  workTitles: [
    'Inspect device-link delta protocol',
    'Run unit test suite',
    'Measure wire bytes on mobile trace',
    'Patch revision suffix normalization',
    'Verify cold-reconnect cache parity',
    'Profile streaming message append cost',
  ],
  providers: [
    { id: 'anthropic', name: 'Anthropic Direct', kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', region: 'us-east-1', tier: 'enterprise' },
    { id: 'openai', name: 'OpenAI Platform', kind: 'openai', baseUrl: 'https://api.openai.com/v1', region: 'us-west-2', tier: 'tier-5' },
    { id: 'google', name: 'Google AI Studio', kind: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', region: 'us-central1', tier: 'paid' },
    { id: 'vertex', name: 'Google Cloud Vertex AI', kind: 'vertex', baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1', region: 'us-central1', tier: 'enterprise' },
    { id: 'bedrock', name: 'AWS Bedrock', kind: 'bedrock', baseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com', region: 'us-west-2', tier: 'enterprise' },
    { id: 'deepseek', name: 'DeepSeek API', kind: 'openai-compat', baseUrl: 'https://api.deepseek.com/v1', region: 'ap-east-1', tier: 'pro' },
    { id: 'openrouter', name: 'OpenRouter Gateway', kind: 'openai-compat', baseUrl: 'https://openrouter.ai/api/v1', region: 'global', tier: 'credits' },
    { id: 'xai', name: 'xAI Grok API', kind: 'openai-compat', baseUrl: 'https://api.x.ai/v1', region: 'us-west-1', tier: 'pro' },
    { id: 'qwen', name: 'Alibaba DashScope Qwen', kind: 'openai-compat', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', region: 'cn-beijing', tier: 'enterprise' },
    { id: 'moonshot', name: 'Moonshot Kimi API', kind: 'openai-compat', baseUrl: 'https://api.moonshot.cn/v1', region: 'cn-north-1', tier: 'pro' },
    { id: 'zhipu', name: 'Zhipu GLM OpenPlatform', kind: 'openai-compat', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', region: 'cn-east-1', tier: 'pro' },
    { id: 'minimax', name: 'MiniMax Coding Plan', kind: 'anthropic-compat', baseUrl: 'https://api.minimaxi.com/anthropic', region: 'ap-southeast-1', tier: 'coding' },
    { id: 'ollama-local', name: 'Local Ollama Studio', kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', region: 'local', tier: 'free' },
    { id: 'team-proxy', name: 'Internal LiteLLM Proxy', kind: 'openai-compat', baseUrl: 'https://llm-gateway.internal.example/v1', region: 'eu-central-1', tier: 'internal' },
  ],
  scheduleNames: [
    'Nightly PR triage & CI digest',
    '每小时同步上游安全通告',
    'Release branch changelog builder',
    'Mobile relay latency watchdog',
    '清理过期工作区缓存与临时构建',
    'Weekly dependency vulnerability audit',
    'Eval Bank regression tracker',
    '数据库 WAL 体积巡检任务',
  ],
  schedulePrompts: [
    'Inspect open pull requests with failing checks, summarize root causes, and draft minimal fixes.',
    '检查过去 1 小时内 relay 节点的 P95 延迟与断线重连日志，如异常则生成排查摘要。',
    'Collect merged commits since the last tag and prepare structured release notes grouped by subsystem.',
    'Audit disk usage of local session archives and flag workspaces exceeding 500 MiB.',
  ],
};

function makeSymbol(rng, corpus) {
  return `${rng.pick(corpus.symbolVerbs)}${rng.pick(corpus.symbolNouns)}`;
}

function makeFilePath(rng, corpus) {
  return `${rng.pick(corpus.subdirs)}/${rng.pick(corpus.fileStems)}.ts`;
}

/**
 * Generates realistic, high-entropy technical paragraphs combining unique identifiers,
 * paths, line ranges, commit hashes, metrics, code fragments, and CJK+English prose.
 */
function makeUniqueParagraph(rng, corpus, seq) {
  const kind = rng.int(0, 4);
  const file = makeFilePath(rng, corpus);
  const symA = makeSymbol(rng, corpus);
  const symB = makeSymbol(rng, corpus);
  const line = rng.int(18, 640);
  const commit = rng.hex(10);
  const bytesBefore = rng.int(12_000, 195_000);
  const bytesAfter = Math.max(240, Math.floor(bytesBefore * (0.04 + rng.next() * 0.28)));
  const ms = rng.int(4, 380);

  if (kind === 0) {
    return `[${commit}] ${rng.pick(corpus.enObservations)} in \`${file}:${line}\` (\`${symA}\` -> \`${symB}\`): payload=${bytesBefore}B -> ${bytesAfter}B (${ms}ms, seq=${seq}). ${rng.pick(corpus.cjkTopics)}：${rng.pick(corpus.cjkActions)}。`;
  }
  if (kind === 1) {
    const varA = `${rng.pick(corpus.symbolNouns).toLowerCase()}_${rng.hex(4)}`;
    const varB = `tag_${rng.hex(6)}`;
    return `\`\`\`ts\n// ${file}:${line} (${commit})\nexport function ${symA}(${varA}: Uint8Array, ${varB}: string) {\n  const limit = ${rng.int(64, 4096)};\n  return ${symB}(${varA}.subarray(0, Math.min(${varA}.byteLength, limit)), ${varB});\n}\n\`\`\`\n分析结论（#${seq}）：针对「${rng.pick(corpus.cjkTopics)}」，${rng.pick(corpus.cjkActions)}（实测耗时 ${ms}ms，压缩后 ${bytesAfter}B）。`;
  }
  if (kind === 2) {
    const reqId = `req-${rng.hex(8)}`;
    const peerId = `peer-${rng.hex(6)}`;
    return `Trace ${reqId} (${peerId}): ${rng.pick(corpus.enObservations)}. Checked \`${symA}\` at \`${file}:${line}-${line + rng.int(8, 45)}\` against commit \`${commit}\` (delta=${bytesAfter}B vs raw=${bytesBefore}B, ratio=${((bytesAfter / bytesBefore) * 100).toFixed(2)}%). 备注：${rng.pick(corpus.cjkTopics)} ✅`;
  }
  if (kind === 3) {
    return `在排查 \`${file}\` 第 ${line} 行 \`${symA}\`（提交 \`${commit}\`）时观测到「${rng.pick(corpus.cjkTopics)}」，单次同步帧达到 ${bytesBefore} 字节。${rng.pick(corpus.cjkActions)}，验证通过 ${rng.int(12, 96)} 组用例（${ms}ms，目标 ${bytesAfter}B）。`;
  }
  const errCode = `ERR_${rng.pick(corpus.symbolNouns).toUpperCase()}_${rng.int(100, 999)}`;
  return `Diagnostic ${errCode} @ \`${file}:${line}\` [rev=${seq}, hash=${commit}]: \`${symA}\` returned ${bytesAfter}B after calling \`${symB}\`. ${rng.pick(corpus.enObservations)}; verified fallback parity without data drift (${ms}ms).`;
}

function makeStreamAppendChunk(rng, corpus, seq) {
  const file = makeFilePath(rng, corpus);
  const sym = makeSymbol(rng, corpus);
  const commit = rng.hex(8);
  const line = rng.int(10, 580);
  const val = rng.int(120, 98000);
  if (rng.bool(0.5)) {
    return `[chunk-${commit}] \`${file}:${line}\` \`${sym}()\`: ${rng.pick(corpus.enObservations)} (measured=${val}B, step=${seq}). ${rng.pick(corpus.cjkTopics)}。`;
  }
  return `（片段 ${commit}）检查 \`${file}:${line}\` 中的 \`${sym}\`：${rng.pick(corpus.cjkActions)}（指标=${val}，序号=${seq}）。`;
}

function makeThinkingChunk(rng, corpus, seq) {
  const sym = makeSymbol(rng, corpus);
  const commit = rng.hex(6);
  const n = rng.int(16, 4096);
  if (rng.bool(0.5)) {
    return `Checking \`${sym}\` (#${seq}, id=${commit}, budget=${n}B): ${rng.pick(corpus.enObservations)}. `;
  }
  return `思考(${commit}/#${seq})：关于「${rng.pick(corpus.cjkTopics)}」与 \`${sym}\`（${n}B），${rng.pick(corpus.cjkActions)}。`;
}

function makeToolOutput(rng, corpus, seq) {
  const f1 = makeFilePath(rng, corpus);
  const f2 = makeFilePath(rng, corpus);
  const sym = makeSymbol(rng, corpus);
  const h = rng.hex(10);
  return [
    `${f1}:${rng.int(10, 400)}: export function ${sym}(ctx_${seq}) { /* ${h} */ }`,
    `${f2}:${rng.int(10, 400)}: assert.equal(checksum, "${rng.hex(16)}");`,
    `PASS ${rng.int(14, 68)}/${rng.int(68, 72)} assertions (${rng.int(42, 890)}ms, rss=${rng.int(34, 128)}MB)`,
  ].join('\n');
}

function makeMessageText(rng, corpus, seq, paragraphs) {
  const parts = [];
  for (let i = 0; i < paragraphs; i += 1) {
    parts.push(makeUniqueParagraph(rng, corpus, seq * 10 + i));
  }
  return parts.join('\n\n');
}

function createInitialSessions(rng, corpus, baseTime) {
  const sessions = [];
  for (let i = 0; i < 160; i += 1) {
    const id = `${corpus.idPrefix}-sess-${String(i + 1).padStart(4, '0')}-${rng.hex(4)}`;
    const tagCount = rng.int(1, 3);
    const tags = [];
    for (let t = 0; t < tagCount; t += 1) {
      const tag = rng.pick(corpus.tagsPool);
      if (!tags.includes(tag)) tags.push(tag);
    }
    const input = rng.int(4000, 180000);
    const output = rng.int(800, 42000);
    const cacheRead = rng.int(10000, 600000);
    const sym = makeSymbol(rng, corpus);
    sessions.push({
      id,
      title: `${rng.pick(corpus.sessionTitles)} [${sym} #${i + 1}]`,
      workingDir: `${rng.pick(corpus.workingDirs)}/${rng.pick(corpus.fileStems)}`,
      agentKind: rng.pick(corpus.agentKinds),
      phase: i < 8 ? 'running' : rng.pick(['idle', 'idle', 'idle', 'waiting_approval', 'error']),
      updatedAt: baseTime - i * rng.int(45_000, 300_000),
      lastMessagePreview: `${rng.pick(corpus.cjkTopics)} · ${sym} (${rng.hex(8)}): ${rng.pick(corpus.enObservations).slice(0, 68)}`,
      tokenUsage: {
        input,
        output,
        cacheRead,
        costUsd: Math.round((input * 0.000003 + output * 0.000015 + cacheRead * 0.0000003) * 10000) / 10000,
      },
      tags,
      unreadCount: i < 12 ? rng.int(0, 5) : 0,
      pinned: i < 24,
      modelLabel: rng.pick(corpus.modelLabels),
      deviceId: rng.pick(corpus.devices),
      deviceOnline: true,
    });
  }
  return sessions;
}

function makeMessageItem(rng, corpus, sessionId, seq, timestamp, revSuffix) {
  const isWork = seq % 5 === 4;
  if (isWork) {
    const workId = `${corpus.idPrefix}-${sessionId}-w${String(seq).padStart(4, '0')}`;
    const sym = makeSymbol(rng, corpus);
    return {
      key: `work:${workId}`,
      type: 'work',
      summary: {
        title: `${rng.pick(corpus.workTitles)} · ${sym} (#${seq})`,
        status: 'done',
        revision: `${workId}-r1${revSuffix}`,
        durationMs: rng.int(180, 9400),
      },
      children: [
        {
          key: `work:${workId}:c1`,
          type: 'work',
          summary: {
            title: `Step 1: ${rng.pick(corpus.toolNames)} ${makeFilePath(rng, corpus)}`,
            status: 'done',
            revision: `${workId}-c1-r1${revSuffix}`,
            durationMs: rng.int(60, 2400),
          },
        },
      ],
    };
  }
  const msgId = `${corpus.idPrefix}-${sessionId}-m${String(seq).padStart(4, '0')}`;
  const role = seq % 2 === 0 ? 'user' : 'assistant';
  const paragraphs = role === 'user' ? rng.int(1, 2) : rng.int(3, 5);
  const text = `[#${seq}] ${makeMessageText(rng, corpus, seq, paragraphs)}`;
  const content = { text };
  const row = {
    id: msgId,
    role,
    createdAt: timestamp,
    remoteBodyVersion: sha256Hex(JSON.stringify(content)),
    content,
  };
  if (role === 'assistant') {
    row.thinking = makeThinkingChunk(rng, corpus, seq) + makeThinkingChunk(rng, corpus, seq + 1);
    if (seq % 3 === 1) {
      row.toolCalls = [
        {
          id: `tc-${seq}-${rng.hex(4)}`,
          name: rng.pick(corpus.toolNames),
          args: {
            path: `${rng.pick(corpus.workingDirs)}/${makeFilePath(rng, corpus)}`,
            limit: rng.int(50, 200),
          },
          status: 'done',
          output: makeToolOutput(rng, corpus, seq),
        },
      ];
    }
  }
  return {
    key: `msg:${msgId}`,
    type: 'messages',
    messages: [row],
  };
}

function applyRevisionSuffix(items, oldSuffix, newSuffix) {
  for (const item of items) {
    if (item.type === 'work') {
      if (item.summary && typeof item.summary.revision === 'string' && item.summary.revision.endsWith(oldSuffix)) {
        item.summary.revision = item.summary.revision.slice(0, -oldSuffix.length) + newSuffix;
      }
      if (Array.isArray(item.children)) {
        applyRevisionSuffix(item.children, oldSuffix, newSuffix);
      }
    }
  }
}

function createInitialSessionHistory(rng, corpus, sessionId, baseTime) {
  const rev = 1;
  const revSuffix = `:rev-${rev}`;
  const items = [];
  for (let seq = 1; seq <= 35; seq += 1) {
    items.push(makeMessageItem(rng, corpus, sessionId, seq, baseTime - (36 - seq) * 18_000, revSuffix));
  }
  return {
    sessionId,
    nextSeq: 36,
    rev,
    revSuffix,
    streamingTicksLeft: 0,
    runningWorkSummary: {
      status: 'running',
      activeTool: rng.pick(corpus.toolNames),
      elapsedMs: 1200,
      stepCount: 1,
      lines: [`Initialized trace session ${sessionId} (${rng.hex(8)})`],
    },
    items,
  };
}

function createInitialProviders(rng, corpus, baseTime) {
  const capabilityPool = ['tools', 'vision', 'reasoning', 'caching', 'streaming', 'json-schema'];
  const providers = corpus.providers.map((p, idx) => {
    const modelCount = 7 + (idx % 4);
    const models = [];
    for (let m = 0; m < modelCount; m += 1) {
      const tier = m === 0 ? 'flagship' : m < 3 ? 'balanced' : m < 6 ? 'fast' : 'mini';
      const capCount = 3 + (m % 4);
      models.push({
        id: `${p.id}/${tier}-v${(m % 5) + 1}.${idx % 3}-${rng.hex(3)}`,
        label: `${p.name} ${tier.toUpperCase()} ${(m % 5) + 1}.${idx % 3}`,
        description: `${p.name} ${tier} profile (${p.region}, ${makeSymbol(rng, corpus)}, rev-${rng.hex(6)}): ${rng.pick(corpus.enObservations)}`,
        contextWindow: m < 3 ? 200_000 : m < 6 ? 128_000 : 64_000,
        maxOutputTokens: m < 2 ? 32_768 : 16_384,
        pricing: {
          inputPerM: Math.round((0.15 + (modelCount - m) * 0.85) * 100) / 100,
          outputPerM: Math.round((0.6 + (modelCount - m) * 3.1) * 100) / 100,
          cacheReadPerM: Math.round((0.03 + (modelCount - m) * 0.12) * 100) / 100,
        },
        capabilities: capabilityPool.slice(0, capCount),
        deprecated: false,
        defaultEffort: m < 2 ? 'high' : 'medium',
      });
    }
    const dailyLimit = 5_000_000 + idx * 1_500_000;
    const usedPercent = Math.round(rng.next() * 450) / 10;
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      enabled: true,
      status: 'healthy',
      baseUrl: p.baseUrl,
      region: p.region,
      latencyMs: rng.int(110, 620),
      checkedAt: baseTime,
      quota: {
        usedPercent,
        remainingTokens: Math.round(dailyLimit * (1 - usedPercent / 100)),
        dailyLimit,
        resetAt: baseTime + 6 * 3600_000,
        tier: p.tier,
      },
      models,
    };
  });
  return {
    catalogVersion: 4,
    generatedAt: baseTime,
    activeProviderId: providers[0].id,
    providers,
  };
}

function createInitialSchedules(rng, corpus, baseTime) {
  const crons = ['*/15 * * * *', '0 * * * *', '0 */4 * * *', '0 9 * * 1-5', '30 2 * * *'];
  const jobs = [];
  for (let i = 0; i < 40; i += 1) {
    const recentRuns = [];
    for (let r = 0; r < 6; r += 1) {
      const startedAt = baseTime - (6 - r) * 3600_000 - i * 17_000;
      const durationMs = rng.int(2400, 48000);
      recentRuns.push({
        runId: `${corpus.idPrefix}-run-${i + 1}-${r + 1}-${rng.hex(4)}`,
        startedAt,
        finishedAt: startedAt + durationMs,
        status: r === 4 && i % 9 === 0 ? 'failed' : 'succeeded',
        durationMs,
        summary: `${rng.pick(corpus.scheduleNames)} [${rng.hex(6)}] (${rng.int(1, 24)} items, ${makeSymbol(rng, corpus)})`,
        tokensUsed: rng.int(1200, 36000),
      });
    }
    jobs.push({
      id: `${corpus.idPrefix}-sched-${String(i + 1).padStart(3, '0')}`,
      name: `${rng.pick(corpus.scheduleNames)} #${i + 1}`,
      cron: rng.pick(crons),
      prompt: `${rng.pick(corpus.schedulePrompts)} (${makeFilePath(rng, corpus)})`,
      targetSessionId: `${corpus.idPrefix}-sess-${String((i % 30) + 1).padStart(4, '0')}`,
      workspaceDir: rng.pick(corpus.workingDirs),
      enabled: i % 11 !== 10,
      nextRunAt: baseTime + rng.int(120_000, 7200_000),
      lastStatus: recentRuns[recentRuns.length - 1].status,
      recentRuns,
      runSeq: 7,
    });
  }
  return {
    indexVersion: 3,
    updatedAt: baseTime,
    totalJobs: jobs.length,
    jobs,
  };
}

export const DEFAULT_SCHEDULE_PROFILE = {
  coldReconnectTicks: [34, 72, 110, 148, 184, 214],
  hostEvictTicks: [52, 128, 198],
  concurrentSpecs: [
    { tick: 24, channel: 'local-db:sessions:list' },
    { tick: 92, channel: 'local-db:messages:view' },
    { tick: 162, channel: 'local-db:sessions:list' },
    { tick: 204, channel: 'maker:provider:list' },
  ],
};

/**
 * Generate a deterministic 240-RPC multi-channel Cindy sync trace.
 */
export function generateTrace({
  seed = 20260501,
  corpus = DEFAULT_CORPUS,
  scheduleProfile = DEFAULT_SCHEDULE_PROFILE,
} = {}) {
  const rng = createRng(seed);
  let clock = 1_765_000_000_000 + (seed % 1000) * 60_000;

  const sessions = createInitialSessions(rng, corpus, clock);
  const histA = createInitialSessionHistory(rng, corpus, 'active-A', clock);
  const histB = createInitialSessionHistory(rng, corpus, 'active-B', clock);
  const providerCatalog = createInitialProviders(rng, corpus, clock);
  const scheduleIndex = createInitialSchedules(rng, corpus, clock);

  let sessionsPollCount = 0;
  let bulkStormCount = 0;
  let deviceOnlineFlip = false;

  function mutateSessions(bulkOverride = false) {
    sessionsPollCount += 1;
    clock += rng.int(1500, 4500);
    const isBulkStorm = bulkOverride || (sessionsPollCount > 2 && sessionsPollCount % 10 === 0);
    if (isBulkStorm) {
      bulkStormCount += 1;
      deviceOnlineFlip = !deviceOnlineFlip;
      const ratio = 0.60 + rng.next() * 0.15;
      const count = Math.floor(sessions.length * ratio);
      const indices = rng.shuffle(Array.from({ length: sessions.length }, (_, i) => i)).slice(0, count);
      for (const idx of indices) {
        const s = sessions[idx];
        s.deviceOnline = deviceOnlineFlip;
        s.tokenUsage.cacheRead += rng.int(50, 900);
        if (idx % 5 === 0) s.updatedAt = clock;
      }
    }
    const mutateCount = rng.int(4, 12);
    const picked = [];
    for (let i = 0; i < mutateCount; i += 1) {
      const idx = rng.int(0, Math.min(sessions.length - 1, 45));
      if (!picked.includes(idx)) picked.push(idx);
    }
    for (const idx of picked) {
      const s = sessions[idx];
      s.updatedAt = clock - rng.int(0, 900);
      s.phase = rng.pick(['running', 'idle', 'waiting_approval']);
      s.tokenUsage.input += rng.int(200, 4500);
      s.tokenUsage.output += rng.int(80, 1200);
      s.tokenUsage.costUsd = Math.round(
        (s.tokenUsage.input * 0.000003 + s.tokenUsage.output * 0.000015 + s.tokenUsage.cacheRead * 0.0000003) * 10000,
      ) / 10000;
      s.unreadCount = s.phase === 'running' ? s.unreadCount + 1 : 0;
      if (rng.bool(0.5)) {
        s.lastMessagePreview = `${rng.pick(corpus.cjkTopics)} · ${makeSymbol(rng, corpus)} (${rng.hex(6)}): ${rng.pick(corpus.enObservations).slice(0, 56)}`;
      }
    }
    const moveCount = Math.min(picked.length, rng.int(2, 5));
    for (let m = 0; m < moveCount; m += 1) {
      const idx = picked[m];
      if (idx > 0 && idx < sessions.length) {
        const [row] = sessions.splice(idx, 1);
        const dest = rng.int(0, Math.min(8, sessions.length));
        sessions.splice(dest, 0, row);
      }
    }
  }

  function snapshotSessions(scope) {
    if (scope === 'pinned') {
      const pinned = sessions.filter((s) => s.pinned).slice(0, 40);
      return cloneJson({
        version: 2,
        fetchedAt: clock,
        scope: 'pinned',
        totalCount: pinned.length,
        activeDeviceId: corpus.devices[0],
        sessions: pinned,
      });
    }
    return cloneJson({
      version: 2,
      fetchedAt: clock,
      scope: 'all',
      totalCount: sessions.length,
      activeDeviceId: corpus.devices[0],
      sessions,
    });
  }

  function mutateHistory(hist, steps = 1) {
    for (let s = 0; s < steps; s += 1) {
      clock += rng.int(900, 2800);
      const oldSuffix = hist.revSuffix;
      hist.rev += 1;
      const newSuffix = `:rev-${hist.rev}`;
      applyRevisionSuffix(hist.items, oldSuffix, newSuffix);
      hist.revSuffix = newSuffix;

      hist.runningWorkSummary.elapsedMs += rng.int(800, 3200);
      hist.runningWorkSummary.stepCount += 1;
      hist.runningWorkSummary.activeTool = rng.pick(corpus.toolNames);
      hist.runningWorkSummary.lines.push(
        `[rev ${hist.rev}] ${hist.runningWorkSummary.activeTool} ${makeSymbol(rng, corpus)} (${rng.hex(6)})`,
      );
      if (hist.runningWorkSummary.lines.length > 6) {
        hist.runningWorkSummary.lines.shift();
      }

      const lastItem = hist.items[hist.items.length - 1];
      const canStreamAppend =
        hist.streamingTicksLeft > 0
        && lastItem
        && lastItem.type === 'messages'
        && lastItem.messages[0]?.role === 'assistant';

      if (canStreamAppend) {
        // Streaming text/thinking append (120–380 chars appended onto the last message!)
        const msg = lastItem.messages[0];
        const appended = makeStreamAppendChunk(rng, corpus, hist.rev);
        msg.content.text += `\n${appended}`;
        msg.remoteBodyVersion = sha256Hex(JSON.stringify(msg.content));
        if (rng.bool(0.65) && typeof msg.thinking === 'string') {
          msg.thinking += makeThinkingChunk(rng, corpus, hist.rev);
        }
        hist.streamingTicksLeft -= 1;
      } else if (hist.items.length < 140) {
        // Advance a conversation turn (user message + optional work step + new streaming assistant message)
        const burst = rng.int(2, 4);
        let lastAdded = null;
        for (let b = 0; b < burst && hist.items.length < 140; b += 1) {
          const item = makeMessageItem(rng, corpus, hist.sessionId, hist.nextSeq, clock + b * 250, hist.revSuffix);
          hist.nextSeq += 1;
          hist.items.push(item);
          lastAdded = item;
        }
        if (lastAdded && lastAdded.type === 'messages' && lastAdded.messages[0].role === 'assistant') {
          hist.streamingTicksLeft = rng.int(3, 5);
        } else if (hist.items.length < 140) {
          // Ensure next item starts a streaming assistant turn
          const item = makeMessageItem(rng, corpus, hist.sessionId, hist.nextSeq, clock + 900, hist.revSuffix);
          hist.nextSeq += 1;
          hist.items.push(item);
          hist.streamingTicksLeft =
            item.type === 'messages' && item.messages[0].role === 'assistant' ? rng.int(3, 5) : 0;
        } else {
          hist.streamingTicksLeft = 0;
        }
      } else {
        for (let i = hist.items.length - 1; i >= 0; i -= 1) {
          const cand = hist.items[i];
          if (cand.type === 'messages' && cand.messages[0].role === 'assistant') {
            const msg = cand.messages[0];
            msg.content.text += `\n${makeStreamAppendChunk(rng, corpus, hist.rev)}`;
            msg.remoteBodyVersion = sha256Hex(JSON.stringify(msg.content));
            break;
          }
        }
      }
    }
  }

  function snapshotHistory(hist, beforeIndex = null) {
    if (beforeIndex !== null) {
      const start = Math.max(0, beforeIndex - 28);
      const slice = hist.items.slice(start, beforeIndex);
      return cloneJson({
        sessionId: `${corpus.idPrefix}-${hist.sessionId}`,
        hasMore: start > 0,
        nextBefore: slice[0]?.key ?? null,
        before: hist.items[beforeIndex]?.key ?? null,
        revisionSuffix: hist.revSuffix,
        runningWorkSummary: hist.runningWorkSummary,
        items: slice,
      });
    }
    return cloneJson({
      sessionId: `${corpus.idPrefix}-${hist.sessionId}`,
      hasMore: true,
      nextBefore: hist.items[0]?.key ?? null,
      revisionSuffix: hist.revSuffix,
      runningWorkSummary: hist.runningWorkSummary,
      items: hist.items,
    });
  }

  function mutateProviders() {
    clock += rng.int(1200, 3500);
    providerCatalog.generatedAt = clock;
    const statusChoices = ['healthy', 'healthy', 'healthy', 'degraded', 'rate_limited'];
    const changedStatus = new Set([
      rng.int(0, providerCatalog.providers.length - 1),
      rng.int(0, providerCatalog.providers.length - 1),
    ]);
    for (let i = 0; i < providerCatalog.providers.length; i += 1) {
      const p = providerCatalog.providers[i];
      if (rng.bool(0.5) || changedStatus.has(i)) {
        p.checkedAt = clock;
        p.latencyMs = Math.max(45, p.latencyMs + rng.int(-35, 45));
        const nextPct = Math.min(99.9, Math.round((p.quota.usedPercent + rng.next() * 1.4) * 10) / 10);
        p.quota.usedPercent = nextPct;
        p.quota.remainingTokens = Math.max(0, Math.round(p.quota.dailyLimit * (1 - nextPct / 100)));
        if (rng.bool(0.2)) {
          p.quota.resetAt = clock + 6 * 3600_000;
        }
      }
      if (changedStatus.has(i)) {
        p.status = rng.pick(statusChoices);
      }
    }
  }

  function mutateSchedules() {
    clock += rng.int(1500, 4000);
    scheduleIndex.updatedAt = clock;
    const mutateCount = rng.int(1, 3);
    const chosen = new Set();
    while (chosen.size < mutateCount) {
      chosen.add(rng.int(0, scheduleIndex.jobs.length - 1));
    }
    for (const idx of chosen) {
      const job = scheduleIndex.jobs[idx];
      const durationMs = rng.int(1800, 42000);
      const status = rng.bool(0.88) ? 'succeeded' : 'failed';
      const runEntry = {
        runId: `${corpus.idPrefix}-run-${idx + 1}-${job.runSeq}-${rng.hex(4)}`,
        startedAt: clock - durationMs,
        finishedAt: clock,
        status,
        durationMs,
        summary: `${job.name} [${rng.hex(6)}] (${rng.int(1, 20)} records, ${makeSymbol(rng, corpus)})`,
        tokensUsed: rng.int(1400, 29000),
      };
      job.runSeq += 1;
      job.lastStatus = status;
      job.nextRunAt = clock + rng.int(900_000, 7200_000);
      job.recentRuns.push(runEntry);
      if (job.recentRuns.length > 6) {
        job.recentRuns.shift();
      }
    }
  }

  const concurrentByTick = new Map(scheduleProfile.concurrentSpecs.map((c) => [c.tick, c.channel]));
  const coldReconnectSet = new Set(scheduleProfile.coldReconnectTicks);
  const hostEvictSet = new Set(scheduleProfile.hostEvictTicks);

  const targets = {
    'local-db:sessions:list': 76,
    'local-db:messages:view': 98,
    'maker:provider:list': 28,
    'maker:schedule:list-sidebar-index-runs': 30,
  };
  const emitted = {
    'local-db:sessions:list': 0,
    'local-db:messages:view': 0,
    'maker:provider:list': 0,
    'maker:schedule:list-sidebar-index-runs': 0,
  };
  const channelOrder = [
    'local-db:messages:view',
    'local-db:sessions:list',
    'maker:provider:list',
    'maker:schedule:list-sidebar-index-runs',
  ];
  const totalNonConcurrent = 232;
  const tickChannels = [];
  for (let i = 0; i < totalNonConcurrent; i += 1) {
    let bestChannel = null;
    let bestDeficit = -Infinity;
    for (const ch of channelOrder) {
      if (emitted[ch] >= targets[ch]) continue;
      const expected = ((i + 1) * targets[ch]) / totalNonConcurrent;
      const deficit = expected - emitted[ch];
      if (deficit > bestDeficit) {
        bestDeficit = deficit;
        bestChannel = ch;
      }
    }
    emitted[bestChannel] += 1;
    tickChannels.push(bestChannel);
  }

  const steps = [];
  let rpcCounter = 0;
  let nonConcurrentIdx = 0;
  let sessionReadSeq = 0;
  let msgReadSeq = 0;
  let rawJsonBytes = 0;
  const channelCounts = {
    'local-db:sessions:list': 0,
    'local-db:messages:view': 0,
    'maker:provider:list': 0,
    'maker:schedule:list-sidebar-index-runs': 0,
  };

  function makeRpcRead(channel, forcePrimary = false, forceSession = null) {
    rpcCounter += 1;
    channelCounts[channel] += 1;
    const id = `rpc-${String(rpcCounter).padStart(4, '0')}`;
    let argsKey;
    let groundTruthValue;

    if (channel === 'local-db:sessions:list') {
      sessionReadSeq += 1;
      mutateSessions(false);
      const isPinned = !forcePrimary && sessionReadSeq % 5 === 0;
      const scope = isPinned ? 'pinned' : 'all';
      argsKey = JSON.stringify({ scope, limit: isPinned ? 40 : 160 });
      groundTruthValue = snapshotSessions(scope);
    } else if (channel === 'local-db:messages:view') {
      msgReadSeq += 1;
      const useA = forceSession !== null ? forceSession === 'A' : (msgReadSeq % 2 === 1);
      const hist = useA ? histA : histB;
      mutateHistory(hist, 1);
      const isPaginated = !forcePrimary && msgReadSeq >= 10 && msgReadSeq % 8 === 2 && hist.items.length > 35;
      if (isPaginated) {
        const beforeIndex = Math.min(hist.items.length - 5, 30 + (msgReadSeq % 3) * 10);
        const beforeKey = hist.items[beforeIndex].key;
        argsKey = JSON.stringify({ sessionId: `${corpus.idPrefix}-${hist.sessionId}`, before: beforeKey, limit: 28 });
        groundTruthValue = snapshotHistory(hist, beforeIndex);
      } else {
        argsKey = JSON.stringify({ sessionId: `${corpus.idPrefix}-${hist.sessionId}`, limit: 140 });
        groundTruthValue = snapshotHistory(hist, null);
      }
    } else if (channel === 'maker:provider:list') {
      mutateProviders();
      argsKey = JSON.stringify({ includeModels: true, includeQuotas: true });
      groundTruthValue = cloneJson(providerCatalog);
    } else if (channel === 'maker:schedule:list-sidebar-index-runs') {
      mutateSchedules();
      argsKey = JSON.stringify({ limit: 40, recentRuns: 6 });
      groundTruthValue = cloneJson({
        indexVersion: scheduleIndex.indexVersion,
        updatedAt: scheduleIndex.updatedAt,
        totalJobs: scheduleIndex.totalJobs,
        jobs: scheduleIndex.jobs.map(({ runSeq: _r, ...rest }) => rest),
      });
    } else {
      throw new Error(`Unknown channel: ${channel}`);
    }

    rawJsonBytes += Buffer.byteLength(JSON.stringify(groundTruthValue), 'utf8');
    return { id, channel, argsKey, groundTruthValue };
  }

  let reconnectNum = 0;
  let evictNum = 0;

  for (let tick = 0; tick < 236; tick += 1) {
    if (coldReconnectSet.has(tick)) {
      reconnectNum += 1;
      mutateSessions(false);
      mutateHistory(histA, rng.int(2, 4));
      mutateHistory(histB, rng.int(2, 3));
      mutateProviders();
      mutateSchedules();
      steps.push({
        type: 'cold_reconnect',
        label: `mobile-cold-reconnect-${reconnectNum}`,
      });
    }
    if (hostEvictSet.has(tick)) {
      evictNum += 1;
      mutateSessions(false);
      mutateHistory(histA, 1);
      steps.push({
        type: 'host_evict',
        label: `host-volatile-evict-${evictNum}`,
      });
    }

    if (concurrentByTick.has(tick)) {
      const ch = concurrentByTick.get(tick);
      const forcedSess = ch === 'local-db:messages:view' ? 'A' : null;
      const r1 = makeRpcRead(ch, true, forcedSess);
      const r2 = makeRpcRead(ch, true, forcedSess);
      steps.push({
        type: 'concurrent_rpc',
        reads: [r1, r2],
      });
    } else {
      const ch = tickChannels[nonConcurrentIdx];
      nonConcurrentIdx += 1;
      steps.push({
        type: 'rpc',
        ...makeRpcRead(ch, false, null),
      });
    }
  }

  return {
    seed,
    meta: {
      totalRpcs: rpcCounter,
      channelCounts,
      coldReconnectCount: reconnectNum,
      hostEvictCount: evictNum,
      concurrentPairCount: scheduleProfile.concurrentSpecs.length,
      bulkStormCount,
      finalHistoryLengthA: histA.items.length,
      finalHistoryLengthB: histB.items.length,
      rawJsonBytes,
    },
    steps,
  };
}
