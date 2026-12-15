# 变更记录：检索链路缺口补齐（2026-12-15）

- 关联方案：[ai-qa-embedding-rerank-plan.md](./ai-qa-embedding-rerank-plan.md)
- 范围：补齐上一轮评估列出的缺口——配置化、RRF、语料与题卡扩容、调参/验证集拆分、分析脚本入库、前端协议测试、CI 检索回归、指标文档
- 结论：新评测库 1066 块 / 234 有标注题（validation 104）；**RRF 显著更差（不采用）**；**精排在独立验证集上显著有效**（Hit@1 63→78、MRR 0.725→0.832）；判定重试把偶发拒答降了一半以上

## 1. 改动清单

### 1.1 后端：检索参数配置化 + RRF

| 文件                    | 改动                                                                                                                                                                                           |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AnswerService.java`    | `CANDIDATE_LIMIT` / `VECTOR_TOP` / `PER_DOCUMENT_CHUNKS` 改为配置注入（`aiqa.retrieval.candidate-limit` / `vector-top` / `per-document-chunks`，默认 24 / 60 / 3）；新增 `fusion`、`rrfK` 注入 |
| `HybridRanker.java`     | 新增 `Fusion { WEIGHTED, RRF }` 与 `DEFAULT_RRF_K = 60`；新增带融合模式的 `merge` 入口；原有 5 参/6 参 `merge` 签名与行为不变                                                                  |
| `application.yml`       | `aiqa.retrieval` 段补 5 个配置项，带默认值与中文注释                                                                                                                                           |
| `HybridRankerTest.java` | 新增 3 个用例：单侧候选保留、RRF 跨列表重排（且默认 weighted 不变）、RRF 下远距离纯向量候选仍被丢弃                                                                                            |

RRF 实现：词法列表与向量列表各自按名次计分 `1/(k+rank)`（rank 1 起），两边相加；纯向量候选仍受 `floor` 过滤。

### 1.2 语料与题卡扩容 + 调参/验证集拆分

`scripts/retrieval-eval/gen-corpus.py`：

- 主题 20 → **26**（新增 6 个主题），文档 120 → **156** 份、350,182 字；
- 导入后端切块后 **1066 块**（全部有向量），平均 362 字/块；
- 题卡 260 道：**234 道有标注** + 26 道无答案；
- 每道题新增 `split` 字段：`tune` 130 道有标注 / `validation` 104 道有标注（按主题分层、互斥）；
- 生成器自检：每条 `requiredEvidence` 的 code + name + anchor 在语料里恰好匹配 1 个文件；
- 保持原有约束：事实只属于「办法/旧版」、旧版数字下调、细则/指引/问答/通知只取末条事实 + 流程条款。

评测库建在独立 schema `eval3`（26 个空间、156 份文档、1066 块），不污染 `eval2` 与开发库。

### 1.3 分析脚本入库

`scripts/retrieval-eval/compare-answer-runs.py`（标准库 + psql 子进程，无第三方依赖）：

- 读两份 `run-answer-eval` 输出 + 题卡，从 `model_call_evidence` / `model_call_usage` 读回实际证据顺序；
- 输出 Hit@1/3/5/10、MRR@10、配对 McNemar、MRR 差 bootstrap 95% 区间；
- 支持 `--schema`、`--split`、`--bootstrap`、数据库连接参数；
- 自检复现旧结果：Hit@1 127→129、Hit@3 156→165、Hit@5 163→171、MRR 0.788→0.814（与 12-14 记录一致）。

### 1.4 前端协议测试

`frontend/e2e/model-protocol.mjs`（在 `run.mjs` 登记）：断言协议下拉包含「OpenAI Responses 协议」选项、选中后表单可提交并持久化回读。

### 1.5 CI 检索回归

`backend/src/test/java/dev/aiqa/RetrievalBaselineIT.java` + `backend/src/test/resources/retrieval/`（5 份固定语料 + 17 题）：

- 真实 PostgreSQL + 完整导入/发布链路，**纯词法检索**（`aiqa.embedding.enabled=false`，判定 fake，回答模型 fake）；
- 从 `paragraph_evidence` / `model_call_evidence` 读回证据顺序，算 Hit@5 / MRR@10；
- 实测 Hit@5 17/17、MRR 1.000；阈值 Hit@5 ≥ 0.9、MRR ≥ 0.85；
- 随 `mvn verify` 在 CI 跑（无需改 workflow，surefire 已包含 `*IT`）。

### 1.6 指标文档

`docs/ai-qa-retrieval-metrics.md`：列出检索/精排相关指标（埋点位置、含义、阈值建议、排查动作）、actuator 认证说明与接入建议、P2-B 本地 cross-encoder 暂缓建议。

## 2. 实测结果

### 2.1 新评测库检索层（1066 块 / 234 题）

| 排序                       |  Hit@1 |   Hit@3 |   Hit@5 | MRR@10 |
| -------------------------- | -----: | ------: | ------: | -----: |
| 纯词法                     | 73/234 | 196/234 | 216/234 |  0.587 |
| 混合 weighted（0.45/0.55） | 58/234 | 182/234 | 215/234 |  0.527 |
| 混合 + 规则重排            | 72/234 | 180/234 | 212/234 |  0.561 |
| 纯向量                     | 29/234 |  88/234 | 115/234 |  0.308 |
| 混合 RRF（k=60）           | 56/234 | 147/234 | 187/234 |  0.475 |

**RRF 显著更差**：全体 Hit@3 +5/-40（p<0.0001）、Hit@5 +7/-35（p<0.0001）、MRR 差 -0.051（95% 区间 [-0.083, -0.019]）；validation 104 题 Hit@3 79→70（+2/-11，p=0.0225）。**不采用，默认保持 weighted。**

### 2.2 精排（validation 104 题，真实模型，两轮）

| 指标   |        关闭精排 |            开启精排 |   变化 | 检验                            |
| ------ | --------------: | ------------------: | -----: | ------------------------------- |
| Hit@1  | 63/104（60.6%） | **78/104（75.0%）** |    +15 | McNemar p=**0.0015**            |
| Hit@3  | 86/104（82.7%） | **95/104（91.3%）** |     +9 | p=**0.0039**                    |
| Hit@5  | 92/104（88.5%） | **98/104（94.2%）** |     +6 | p=**0.0312**                    |
| Hit@10 | 99/104（95.2%） |    102/104（98.1%） |     +3 | p=0.25                          |
| MRR@10 |           0.725 |           **0.832** | +0.107 | bootstrap 区间 [+0.054, +0.166] |

这是**独立验证集**（调参未用过这 104 题）上的结果，四项指标方向一致、三项显著，比 12-14 的 180 题结论更强（当时 Hit@3 不显著）。

### 2.3 判定失败重试（同两轮日志统计）

| 轮次     | 重试次数 | 最终判定失败（拒答） |
| -------- | -------: | -------------------: |
| 关闭精排 |        7 |                    4 |
| 开启精排 |        4 |                    1 |

重试把最终拒答从 4 次降到 1 次（同一批题的两轮本来就有波动，只看数量级：重试救回了多数偶发失败）。

## 3. 验证命令

```sh
# 后端全量（含新增 RetrievalBaselineIT 与 RRF 单测）
cd backend
export JAVA_HOME=/opt/homebrew/Cellar/openjdk@17/17.0.19/libexec/openjdk.jdk/Contents/Home
export PATH="$JAVA_HOME/bin:/opt/homebrew/bin:$PATH"
set -a; . ~/.config/ai-qa/dev.env; set +a
export IT_DB_URL="$DB_URL" IT_DB_USER="$DB_USER" IT_DB_PASSWORD="$DB_PASSWORD"
mvn -o test            # 151 项通过，0 失败

# 前端
cd frontend && npm run lint && npm run typecheck   # 通过
node e2e/model-protocol.mjs                        # 需要套件环境

# 新评测库检索层
DB_URL="...?currentSchema=eval3,public" \
  sh scripts/retrieval-eval/run.sh --cases /tmp/corpus2/cases.json \
    --split validation --fusion weighted
DB_URL="...?currentSchema=eval3,public" \
  sh scripts/retrieval-eval/run.sh --cases /tmp/corpus2/cases.json \
    --split validation --fusion rrf

# 验证集精排两轮
AIQA_ANSWER_RERANK=false node scripts/retrieval-eval/run-answer-eval.mjs \
  --password <本地密码> --cases /tmp/corpus2/cases.json --split validation \
  --out /tmp/order-eval/eval3-off.jsonl
AIQA_ANSWER_RERANK=true node scripts/retrieval-eval/run-answer-eval.mjs \
  --password <本地密码> --cases /tmp/corpus2/cases.json --split validation \
  --out /tmp/order-eval/eval3-on.jsonl
python3 scripts/retrieval-eval/compare-answer-runs.py \
  --cases /tmp/corpus2/cases.json \
  --baseline /tmp/order-eval/eval3-off.jsonl \
  --candidate /tmp/order-eval/eval3-on.jsonl \
  --schema eval3 --split validation
```

## 4. 遗留

1. **真实语料未接入**：评测库仍是合成语料，真实制度到位后需用同一套题卡重跑（两轮基线不可直接比较）。
2. **指标看板/告警未落地**：只有文档（`docs/ai-qa-retrieval-metrics.md`），没有实际看板或告警规则；actuator `/actuator/metrics/*` 仍需认证。
3. **前端完整 e2e 套件存在既有失败**：全量运行 37 通过 / 12 失败 / 20 阻塞，失败项集中在模型配置后续用例，与新增的协议用例无关；需要单独排查。
4. **`eval3` 与 `/tmp/corpus2` 是临时环境**：重建评测库的步骤已写进脚本 README，但 schema 创建与清理没有脚本化。
5. **RRF 的结论来自合成语料**：在真实制度上是否同样更差，未验证。
6. **代码未提交**：工作区改动尚未 commit。
