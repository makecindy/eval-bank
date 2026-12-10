# Cindy 实战评测题库

版本化的真实项目修复与自主查错题库，供 Cindy 评测工坊使用。

## 阅读入口

- [出题原则](docs/authoring-principles.md)
- [题面与交付规范](docs/task-contract.md)
- [评分规则](docs/scoring.md)
- [冻结前检查清单](docs/calibration-checklist.md)
- [版本与发布](docs/versioning.md)
- [独立评分修订与校准](docs/scoring-revision-candidate-failure-v1.md)（显式选择，不替换默认题库）
- [历史演进](docs/history.md)

每题满分 1 分，按冻结能力组评估实际交付行为。源码、评分器与控制样本可审阅；答题时只向模型提供 candidate 材料。公开评分器不能替代运行时隔离，能够接触作者资料的作答必须单列。

当前下载资产保留在 [eval-bank-20260925 Release](https://github.com/makecindy/eval-bank/releases/tag/eval-bank-20260925)。该日期是发布快照标识，不是 Cindy 客户端版本。该运行包限定 macOS Apple Silicon；不宣称支持其他平台。

跨平台题库 [cindy-eval-v2-20261206](https://github.com/makecindy/eval-bank/releases/tag/cindy-eval-v2-20261206)（tag 与 suite id 相同，见 `suites/cindy-eval-v2-20261206.json`）共 10 道题，需要 Node.js >= 20 和 Python 3：

- 4 道数值优化题和 3 道根因修复题，来自 makecindy/cindy 已合并的真实修复。
- 3 道真实负载优化题：会话归档无损压缩、跨设备增量同步、弱网中继调度。目标是测得的物理或信息下限。

评测工坊按题下载这套题，并校验索引哈希。`suites/cindy-eval-opt-v1-20261205.json`（合成负载 opt v1）只在 Git 中保留，暂不发布 Release。

下一代跨平台题库候选 `suites/cindy-eval-v3-20261210.json`（10 道高区分度题，待合并后发布 Release）在 v2 基础上：

- 用已校准的确定性多账号配额与 Prompt Cache 路由仿真题 `opt-routing-cost-sim@v1` 替换区分度饱和的 `mcp-apps-exact-origin@v1`。
- 生成 `opt-device-link-delta-sync@v3`（目标收紧至跨重启持久 Brotli-11 实测下界 `66,700 B`）、`perf-jsonl-hotpaths@v2`（`payload_speedup` 目标重校为 `50×`，`small_frame_guard` 收紧至 `>= 0.85`，11 轮截尾均值计时防抖）和 `perf-github-api-budget@v2`（`api_quota_points` 目标收紧至 `90 pts`、`wasted_busy_merged_calls` 目标收紧至 `2`）；所有已冻结 `v1`/`v2` 修订保持原样不变。

大体积运行时与冻结快照放 Release，Git 保存规则、维护源码和校验清单。历史成绩与环境无效记录分开，未知费用不补零。
