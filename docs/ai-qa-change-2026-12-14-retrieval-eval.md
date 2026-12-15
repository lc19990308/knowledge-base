# 变更记录：离线检索命中评测脚本（2026-12-14）

- 关联方案：[ai-qa-embedding-rerank-plan.md](./ai-qa-embedding-rerank-plan.md) 的 P0
- 范围：只新增脚本，不改后端主代码、不改数据库、不改前端
- 结论：命中评测现在脱离 E2E，一条命令在 30 秒内出结果，且与 2026-12-14 的一次性实测逐项一致

## 1. 为什么做

方案第 3、5 节确认了三件事：评测库只有 50 块 / 17 题、指标不具区分度、17 题只能检测 30 pp 的差异。在补语料之前，至少要让「命中」变成可以低成本重复测的东西，否则 P1 调权重、P2 接精排都没有对照物。

原来唯一的入口是 `frontend/e2e/quality.mjs`：拉起隔离库、前后端与真实模型，测的是端到端回答，跑一轮要分钟级，且不能单独回答「候选顺序对不对」。

## 2. 实现

| 文件                                        | 作用                                                                                           |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `scripts/retrieval-eval/RetrievalEval.java` | 连库取当前发布快照 → 复现词法/混合/规则重排/纯向量四种排序 → 输出 Recall@20、Hit@1/3/5、MRR@10 |
| `scripts/retrieval-eval/dump-cases.mjs`     | 从 `frontend/e2e/quality.mjs` 导出题卡 JSON（正则转源码字符串），避免题卡两处维护              |
| `scripts/retrieval-eval/run.sh`             | 按需编译后端与脚本、生成依赖清单、运行；构建产物在 `.build/`（已加入 `.gitignore`）            |
| `scripts/retrieval-eval/README.md`          | 用法、参数、口径声明与使用限制                                                                 |

关键设计：

1. **复用项目类，不重写打分**：分词用 `ChineseAnalyzer`，词法 SQL 与 `KeywordSearch.SCORE` 一致，混合排序默认直接调用线上 `HybridRanker.merge`，余弦用 `EmbeddingClient.cosine`。脚本只负责取数、串流程、算指标。
2. **权重扫参有明确边界**：传默认权重（0.45/0.55）时走线上 `HybridRanker.merge`，保证逐字节一致；传其他权重时走脚本内同构实现 `mergeWithWeights`，输出里标注 `weightsImpl=script-isomorphic`，提醒线上默认权重仍是写死的常量（P1 才配置化）。**2026-12-15 重构后脚本内同构实现已删除，权重与融合模式全部委托线上 `HybridRanker`，`weightsImpl` 字段一并移除。**
3. **只读**：只发 `SELECT`，连接设 `setReadOnly(true)`；不模拟授权与助手绑定，作用域就是 `--space` 那个空间的当前发布快照，README 里写明这条边界由集成测试覆盖。
4. **可回放**：题卡、参数、逐题排名都进 JSON，同一份数据跑两次应逐字节一致。

## 3. 验证

环境：开发库 `ai_qa_dev`（50 块评测快照）、本机 llama.cpp + `qwen3-embed`（1024 维，`127.0.0.1:3437`）、JDK 17。

```sh
node scripts/retrieval-eval/dump-cases.mjs > /tmp/cases.json
set -a; . ~/.config/ai-qa/dev.env; set +a
sh scripts/retrieval-eval/run.sh --cases /tmp/cases.json
```

实际输出（与 2026-12-14 一次性脚本的 `/tmp` 版逐项一致）：

| 排序                          | Recall@20 | Hit@1 | Hit@3 | Hit@5 | MRR@10 |
| ----------------------------- | --------: | ----: | ----: | ----: | -----: |
| lexical                       |     1.000 | 11/17 | 14/17 | 14/17 |  0.758 |
| hybrid（0.45/0.55，线上实现） |     1.000 | 12/17 | 14/17 | 16/17 |  0.801 |
| rule（现有规则重排）          |     1.000 | 12/17 | 14/17 | 16/17 |  0.791 |
| vector（纯向量）              |     1.000 | 13/17 | 17/17 | 17/17 |  0.863 |

其他验证：

- **权重扫参生效**：`--weights 0.3,0.7` → hybrid Hit@5 17/17、MRR 0.806；`--weights 0.6,0.4` → Hit@5 15/17、MRR 0.799，与方案 3.2 节记录一致。
- **无嵌入服务可独立跑基线**：停掉 llama-server 后 `--lexical-only` 正常输出，且提示「不接触嵌入服务」。
- **可回放**：连续两次 `--json` 输出 `cmp -s` 逐字节一致。
- **逐题可核对**：JSON 里 `QA08` 的混合排名为 `[9,5]`，与手工排查结果一致。

## 4. 未覆盖与遗留

1. **P3 语料未启动**：脚本只解决「怎么测」，不解决「测什么」。评测库仍是 50 块、17 题，指标依然饱和，不能作为门禁；门禁的样本量要求在方案第 5 节。
2. **权重未配置化**：线上 `HybridRanker` 的 0.45/0.55 仍是私有常量，脚本的扫参结果不能直接改线上行为——这是 P1。
3. **授权与助手绑定未纳入**：脚本不模拟这两层过滤，越权类问题仍由 `frontend/e2e/quality.mjs` 与后端集成测试覆盖。
4. **没有接入 CI**：等 P3 的语料与题卡稳定后再接，避免每次 PR 拉一个评测库。
5. **未在 CI 环境验证**：本机依赖 Maven 离线仓库与 JDK 17；`run.sh` 未处理 macOS 之外的 JDK 探测路径，Linux 上依赖 `JAVA_HOME`。
