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

跨平台题库各自对应一个 Release，tag 与 suite id 相同，需要 Node.js >= 20 和 Python 3：

- [cindy-eval-v2-20261205](https://github.com/makecindy/eval-bank/releases/tag/cindy-eval-v2-20261205)：7 道实战题（4 道数值优化、3 道根因修复），见 `suites/cindy-eval-v2-20261205.json`。
- [cindy-eval-opt-v2-20261206](https://github.com/makecindy/eval-bank/releases/tag/cindy-eval-opt-v2-20261206)：3 道真实负载优化题，见 `suites/cindy-eval-opt-v2-20261206.json`。

这两套由评测工坊按题下载并校验索引哈希。`suites/cindy-eval-opt-v1-20261205.json`（合成负载 opt v1）只在 Git 中保留，暂不发布 Release。

大体积运行时与冻结快照放 Release，Git 保存规则、维护源码和校验清单。历史成绩与环境无效记录分开，未知费用不补零。
