# 离线检索与命中评测

回答三个具体问题：

1. **改召回、改权重之后，正确证据的排名有没有变好？**（不启动后端，直接连库复现候选顺序）
2. **接上精排之后，模型实际看到的证据顺序有没有变好？**（走完整问答链路，读回落库的证据顺序）
3. **某个模型协议在这套网关和提示词下到底能不能用？**（一次真实提问，看回答与推理是否混在一起）

目录里的脚本按「造语料 → 灌库 → 评测」串起来用，每一步都可以单独跑。

## 脚本清单

| 脚本                            | 作用                                                                                   | 需要什么                |
| ------------------------------- | -------------------------------------------------------------------------------------- | ----------------------- |
| `RetrievalEval.java` + `run.sh` | 离线命中评测：复现词法/混合/纯向量/规则重排四种排序，算 Recall@20 / Hit@1/3/5 / MRR@10 | 数据库 + 嵌入服务       |
| `dump-cases.mjs`                | 从 `frontend/e2e/quality.mjs` 导出题卡 JSON（题卡唯一来源，避免两处维护）              | 无                      |
| `gen-corpus.py`                 | 生成合成制度语料：20 主题 × 6 种文档（办法/细则/指引/问答/通知/旧版），按生产形态切块  | 无                      |
| `seed-eval-corpus.mjs`          | 把生成的语料灌进隔离后端：建空间 → 导入 → 写草稿 → 提审 → 审核 → 等发布                | 运行中的后端            |
| `run-answer-eval.mjs`           | 逐题跑真实问答，产出 caseId → questionId 映射（逐题落盘，可断点续跑）                  | 运行中的后端 + 模型网关 |
| `check-model-protocol.mjs`      | 端到端验证一个模型协议：建配置 → 设默认 → 建助手 → 提问 → 读回答                       | 运行中的后端 + 模型网关 |

## 它做什么

1. 连开发库，取指定空间**当前发布快照**里的全部可检索块（含 `embedding`）。
2. 逐题复现 `AnswerService.evidence` 的召回：
   - 词法：`ChineseAnalyzer` 分词 → `to_tsquery('simple', ...)` + `ts_rank`，取前 200；
   - 向量：`EmbeddingClient` 生成提问向量，按余弦取前 60；
   - 混合：`HybridRanker.merge`，默认 0.45 词法 / 0.55 向量，取 24；
   - 限流：单份文档最多 3 块（同线上 `diversify`）；
   - 规则重排：复现 `AnswerService.rankByTerms` 的分项加权（实词 / 数值 / 条款号 / 版本号）。
3. 用题卡的 `requiredEvidence`（文号、版本、位置、正文锚点）判断正确证据排在第几，输出 Recall@20 / Hit@1/3/5 / MRR@10。

**不做的事**：不模拟空间授权与助手绑定（作用域就是 `--space` 的那个空间），不写库，不调生成模型。

## 用法

```sh
# 0. 依赖：JDK 17、Maven 离线仓库、能连上的 PostgreSQL；向量档需要嵌入服务
llama-server -m .cache/models/qwen3-embed-q8_0.gguf --embeddings --port 3437 --host 127.0.0.1

# 1. 导出题卡（E2E 题库）
node scripts/retrieval-eval/dump-cases.mjs > /tmp/cases.json

# 2. 读数（DB_URL / DB_USER / DB_PASSWORD 必须已在环境里）
set -a; . ~/.config/ai-qa/dev.env; set +a
scripts/retrieval-eval/run.sh --space "评测基准（合成）20261125" --cases /tmp/cases.json

# 没有嵌入服务时只跑词法基线
scripts/retrieval-eval/run.sh --lexical-only --cases /tmp/cases.json

# 扫权重：同一批题换两个数就能对比
scripts/retrieval-eval/run.sh --cases /tmp/cases.json --weights 0.3,0.7
scripts/retrieval-eval/run.sh --cases /tmp/cases.json --rerank-weights 2,1,2,3

# 机器可读输出，便于 diff 两次运行
scripts/retrieval-eval/run.sh --cases /tmp/cases.json --json > /tmp/run.json
```

## 造评测库（P3 流程）

```sh
# 1. 生成语料：26 个主题、156 份文档、约 35 万字，按 800 字窗口切成约 1066 块
python3 scripts/retrieval-eval/gen-corpus.py --out /tmp/corpus2

# 2. 建隔离 schema，并用它启动后端（不要污染开发库）
psql "$DB_URL" -c "CREATE SCHEMA eval2 AUTHORIZATION current_user;"
DB_URL="$DB_URL?currentSchema=eval2,public" SERVER_PORT=8081 \
CAPTCHA_FIXED_CODE=EVAL7 AIQA_OBJECT_STORE_LOCAL_ROOT=.cache/eval-objects \
  mvn -o spring-boot:run

# 3. 灌库并发布（20 个空间 / 120 份文档，约 2 分钟）
node scripts/retrieval-eval/seed-eval-corpus.mjs --corpus /tmp/corpus2 --password <本地密码>

# 4. 跑命中评测（题卡带 space 字段，每道题只在自己的空间里检索）
DB_URL="$DB_URL?currentSchema=eval2,public" \
  sh scripts/retrieval-eval/run.sh --cases /tmp/corpus2/cases.json
```

## 跑真实问答对比（P2 流程）

精排（listorder）由模型生成，只有走完 `AnswerService` 才会落库，所以需要真跑问答：

```sh
# 基线：关闭精排
AIQA_ANSWER_RERANK=false node scripts/retrieval-eval/run-answer-eval.mjs \
  --password <本地密码> --cases /tmp/corpus/cases.json \
  --out /tmp/order-eval/baseline.jsonl

# 实验：开启精排（重启后端时把开关打开）
node scripts/retrieval-eval/run-answer-eval.mjs \
  --password <本地密码> --cases /tmp/corpus/cases.json \
  --out /tmp/order-eval/rerank.jsonl
```

两轮各 180 题、约 40 分钟。完成后从 `model_call_evidence` 读回实际发给模型的证据顺序，与题卡锚点对齐算指标（分析脚本是一次性的，逻辑见变更记录）。

## 验证一个模型协议

```sh
node scripts/retrieval-eval/check-model-protocol.mjs \
  --base http://127.0.0.1:8081 --captcha EVAL7 \
  --protocol openai_responses --model auto/deepseek-v4.1-flash \
  --space "评测语料·差旅报销办法"
```

输出回答正文、引用数与「推理文本泄漏」判定。协议适配器把推理过程混进回答时，这里会直接报出来。

## 已知结论（2026-12-14 小库；2026-12-15 新库复核）

**检索层（2026-12-14，820 块 / 180 题）**

- ✅ **不要上调向量权重**：`--weights 0.30,0.70` 相对基线 Hit@5 掉 10 题（McNemar p=0.002）、MRR 差 95% 区间 [-0.068, -0.023]，是唯一统计显著的变化。
- 提高实词权重（3,1 / 4,1）与开启条款号/版本号分项都没有可测收益。
- 默认值 0.45/0.55 与 2,1,0,0 保持不变。

**RRF 与验证集（2026-12-15，1066 块 / 234 道有标注题，其中 validation 104 题）**

- **RRF 明显更差**：`--fusion rrf` 相对 weighted，全体 234 题 Hit@3 +5/-40（p<0.0001）、MRR 差 -0.051（区间 [-0.083,-0.019]）；validation 104 题 Hit@3 +2/-11（p=0.0225）。默认保持 `weighted`。
- 新库上纯词法 MRR 0.587 仍高于混合（0.527）与纯向量（0.308），与 12-14 的方向一致。
- 题卡已拆 `tune`（130 有标注）/ `validation`（104 有标注），后续调参只用 tune，验收看 validation。

**精排（180 题两轮真实问答）**

| 指标   | 关闭精排 | 开启精排 | 检验                       |
| ------ | -------: | -------: | -------------------------- |
| Hit@1  |  108/180 |  127/180 | McNemar p=0.0019           |
| MRR@10 |    0.727 |    0.788 | bootstrap [+0.014, +0.107] |
| Hit@3  |  153/180 |  156/180 | 不显著                     |

结论：精排显著改善 Hit@1 与 MRR，对 Hit@3/5 无影响（已接近天花板）。验收口径已按此修订为 Hit@1 + MRR。

明细见 [变更记录](../../docs/ai-qa-change-2026-12-14-retrieval-weights-rerank.md)。

## 使用限制（重要）

- **指标口径由语料决定**：50 块的小库上 Recall@20 恒为 100%，只能做冒烟；判断效果要用 800 块以上的库。
- **题卡锚点与语料强耦合**：改了切块策略或语料版本，锚点要一起复核，否则测的是旧语料。
- 脚本假设「一个空间 = 一份现行发布集合」，跨空间、多版冲突场景要分别指定 `--space` 或让题卡带 `space`。
- 依赖 `backend/target/classes` 与 Maven 离线仓库；首次运行会编译后端，之后复用。构建产物在 `.build/`（已忽略）。
- 跑批脚本依赖后端 worker 并发（`WORKER_ANSWER_CONCURRENCY`）；并发调高会同时压到模型网关。

## 已知边界

- 不做授权过滤，因此「越权空间不可检索」这一类问题不在覆盖范围。
- 向量档在无 pgvector 的库上仍是全量内存余弦（与线上 memory 模式一致），块多时结果与 ann 模式会有排序差异。
- 题卡里的 `NO_EVIDENCE` 题没有标注证据，自动跳过；无答案正确率由 E2E 的 `quality.mjs` 负责。
- 分析脚本（对比两轮问答）没有入库：它依赖临时 schema 的表结构，等评测库固定后再考虑固化。
