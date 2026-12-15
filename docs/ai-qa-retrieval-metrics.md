# 检索与精排可观测指标及告警建议

- 日期：2026-12-15
- 范围：只新增本文档，不改代码、不改配置
- 关联：[ai-qa-change-2026-12-14-retrieval-weights-rerank.md](./ai-qa-change-2026-12-14-retrieval-weights-rerank.md)、[ai-qa-embedding-rerank-plan.md](./ai-qa-embedding-rerank-plan.md)、[ai-qa-change-2026-12-14-retrieval-eval.md](./ai-qa-change-2026-12-14-retrieval-eval.md)
- 结论：检索、判定、精排、回答质量四段已有 Micrometer 埋点，但 `GET /actuator/metrics/*` 当前只对系统管理员会话开放（未登录返回 401），且 `api` / `worker` 分进程部署时大部分问答指标产生在不启 Web 的 `worker` 进程里；建议先按本文阈值建看板，再单独立项补指标导出与缺失指标

## 1. 指标来源与口径

指标全部来自 `MeterRegistry`（Spring Boot Actuator + Micrometer），以 `backend/src/main/java` 下的实际埋点为准：

```sh
grep -rn "meters.counter\|meters.gauge\|meters.timer\|Timer.builder" backend/src/main/java
```

口径说明：

1. 指标名以代码里的字符串为准；接入 Prometheus 后，`.` 会转成 `_`，Counter 追加 `_total`（例如 `aiqa.relevance.sufficient` → `aiqa_relevance_sufficient_total`）。
2. Counter 是累计值，看 `rate` / `increase`；Gauge 看瞬时值；Timer 看 p95。
3. `aiqa.relevance.sufficient` / `insufficient` / `unavailable` 是三个独立指标名，不是 label；`aiqa.rerank.with-order` / `without-order` 同理。
4. 离线评测的 Hit@1 / Hit@3 / Hit@5 / MRR 来自 `scripts/retrieval-eval/` 与 2026-12-14 的 180 题跑批，**不是在线 Micrometer 指标**，不能直接做在线告警；在线侧只能用本文的埋点做行为代理指标。

## 2. 检索、判定、精排与回答指标

### 2.1 检索与向量

| 指标                              | 类型    | 含义                                                           | 埋点位置                                                    |
| --------------------------------- | ------- | -------------------------------------------------------------- | ----------------------------------------------------------- |
| `aiqa.retrieval.vector.mode`      | Gauge   | 1 = `ann`（pgvector HNSW 近邻），0 = 内存余弦（扫描上限 2000） | `search/VectorIndex.java:30`，启动时注册一次                |
| `aiqa.retrieval.vector.scanned`   | Counter | 每次向量候选查询累加数据库返回的行数                           | `answer/AnswerService.java:221`（`increment(rows.size())`） |
| `aiqa.retrieval.vector.truncated` | Counter | 仅内存模式下扫描到 2000 条上限时 +1，表示向量召回被截断        | `answer/AnswerService.java:224`                             |

| 指标                              | 正常范围 / 阈值建议                                                                                                                                     | 排查动作                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `aiqa.retrieval.vector.mode`      | 启用 pgvector 的生产环境应恒为 1；本地/无扩展环境为 0 属预期。期望 ANN 的环境为 0 持续 5 分钟 → 告警                                                    | 查 `pg_extension` 是否有 `vector`、`document_chunk.embedding_vec` 是否存在、是否启用 `pgvector` profile、启动日志「向量检索模式」 |
| `aiqa.retrieval.vector.scanned`   | 累计 Counter，看每问增量：ANN 单次 ≤ 60（`VECTOR_TOP`）；内存模式单次 ≤ 2000（`VECTOR_SCAN_LIMIT`）。ANN 下单次超过 60 或内存模式下长期贴近 2000 → 告警 | 看 `embedding.enabled`、`vectorCandidates` 的 limit、知识空间块数；块数超过 2000 时应切 ANN                                       |
| `aiqa.retrieval.vector.truncated` | 正常恒为 0；任何持续增长（如 15 分钟 `increase > 0`）→ 告警                                                                                             | 说明内存扫描已被截断、向量候选不完整：检查块总量，安装 pgvector 并启用 `pgvector` profile；若暂不切 ANN，需评估对召回质量的接受度 |

### 2.2 相关性判定

| 指标                          | 类型    | 含义                                                                                                      | 埋点位置                                           |
| ----------------------------- | ------- | --------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `aiqa.relevance.sufficient`   | Counter | 首轮判定为「有依据」的次数                                                                                | `answer/ModelRelevanceJudge.java:205`（`counted`） |
| `aiqa.relevance.insufficient` | Counter | 首轮判定为「无依据」的次数；之后被复核放行的，首轮也已计入这里                                            | `answer/ModelRelevanceJudge.java:205`              |
| `aiqa.relevance.unavailable`  | Counter | 判定不可用（HTTP 非 2xx、超时/异常、JSON 解析失败、缺 `sufficient`）的次数；`closed` 策略下会按无依据拒答 | `answer/ModelRelevanceJudge.java:205`              |
| `aiqa.relevance.recheck_hit`  | Counter | 首轮 `insufficient` 后，用「原文引用 + 数字」复核命中并放行的次数                                         | `answer/ModelRelevanceJudge.java:137`              |
| `aiqa.relevance.retry`        | Counter | 判定请求的重试次数；传输异常或网关 5xx/429 重试一次，4xx 与解析失败不重试                                 | `answer/ModelRelevanceJudge.java:178`、`:183`      |

| 指标                          | 正常范围 / 阈值建议                                                                                                                                                                  | 排查动作                                                                                                                                        |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `aiqa.relevance.sufficient`   | 无固定绝对阈值；关注占比变化。建议以 `sufficient + insufficient + unavailable` 为判定总量，相对 7 日基线下降超过 10 个百分点 → 告警                                                  | 判定模型/协议、`max_output_tokens`（曾因 300 截断 JSON，导致 122/180 被误判无依据）、提示词、证据是否被截断                                     |
| `aiqa.relevance.insufficient` | 依据 2026-12-14 两轮 180 题实测：单轮判定拒绝 **0–7 次**属波动带；单批 180 题 > 7 次（≈3.9%）或 5 分钟滑动窗口占比 > 5% → 告警。注意评测库中另有 20 道无答案题，正常拒答不应视为故障 | 查日志「相关性判定为无依据」与 `reason`；对照无答案题；确认正确证据是否在前 10 条、模型输出是否被截断                                           |
| `aiqa.relevance.unavailable`  | 正常应为 0；实测网关抖动时单轮 0–7/180，修复截断前曾达 122/180。单批 > 7/180 或占比持续 > 5%（5 分钟）→ 告警；偶发 1 次可先观察                                                      | 查日志「相关性判定失败（failure=…）」、网关 5xx/429、`aiqa.answer.relevance-timeout`（默认 20S）、模型是否因推理文本截断 JSON、协议分支是否正确 |
| `aiqa.relevance.recheck_hit`  | 正常为低频（接近 0）；无 2026-12-14 单独实测（**推断/待确认**）。建议 `recheck_hit / (insufficient + recheck_hit) > 10%` 持续 15 分钟 → 告警，提示判定器持续漏读表格                 | 查判定提示词是否要求逐行读表、表格块是否被截断、证据排序是否把含数值的表格行挤出前 10                                                           |
| `aiqa.relevance.retry`        | 低频，每次判定最多重试 1 次（**推断/待确认**）。建议 `retry / (sufficient + insufficient + unavailable) > 5%` 持续 5 分钟 → 告警；单批 180 题偶发个位数属网关抖动容忍范围            | 查网关可用性与延迟、判定超时、日志「重试一次」；持续增长说明网关不稳定，需联系网关侧                                                            |

口径补充：`counted()` 只覆盖真正发起了判定的结果；`relevance=off/fake`、未配置模型、候选证据为空等旁路不计数。`recheck_hit` 是 `insufficient` 的子集，不会回减 `insufficient`。

口径提醒：`insufficient` 的在线占比受用户提问分布影响（无答案问题多时拒答比例自然升高），上面的 `0–7 次/180` 只对固定评测题集成立；生产告警应以同类流量的历史基线为准，或单独统计无答案题比例。

### 2.3 精排

| 指标                        | 类型    | 含义                                                                           | 埋点位置                              |
| --------------------------- | ------- | ------------------------------------------------------------------------------ | ------------------------------------- |
| `aiqa.rerank.with-order`    | Counter | 判定响应中解析出非空且合法 `order` 的次数                                      | `answer/ModelRelevanceJudge.java:207` |
| `aiqa.rerank.without-order` | Counter | 未给出 `order` 的次数；**包含判定不可用与无 order 的正常拒绝，不等于解析失败** | `answer/ModelRelevanceJudge.java:207` |
| `aiqa.rerank.applied`       | Counter | `aiqa.answer.rerank=true` 且 `order` 非空时，实际应用重排的次数                | `answer/AnswerService.java:575`       |

| 指标                        | 正常范围 / 阈值建议                                                                                                                       | 排查动作                                                                                                                                                        |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aiqa.rerank.with-order`    | 正常占判定调用绝大多数；方案目标解析失败率 < 1%（20 题 × 3 轮）。`with-order / (with-order + without-order) ≥ 95%` 为健康，`< 90%` → 告警 | 查判定输出 JSON、`max_output_tokens`（需 4000，带推理模型会先输出思考过程）、花括号配平解析、提示词是否要求输出 `order`                                         |
| `aiqa.rerank.without-order` | 正常应低（< 5%–10%）；占比 > 10% → 告警。先看 `unavailable` 是否同时升高，区分「判定不可用」和「格式/解析问题」                           | 同上；若 `insufficient` 正常但 `without-order` 高，基本是格式或解析问题                                                                                         |
| `aiqa.rerank.applied`       | `rerank=true` 时应接近 `with-order`，`rerank=false` 时恒为 0。开启时 `applied / with-order < 50%` → 告警（**推断**）                      | 查 `aiqa.answer.rerank` / `AIQA_ANSWER_RERANK`、`aiqa.answer.rerank-candidates`、日志「判定器精排生效」、`readOrder` 是否因越界/重复丢弃、`applyOrder` 是否执行 |

补充：`aiqa.rerank.with-order` / `without-order` 在 `counted()` 中对每个判定结果都记一次，因此 `without-order` 会包含判定失败（`unavailable`）的调用；判断「解析失败率」时应先排除 `unavailable` 的影响。精排候选条数没有独立指标，配置项为 `aiqa.answer.rerank-candidates`（默认 10，可调 24）。

### 2.4 生成与回答质量

| 指标                           | 类型    | 含义                                                                                     | 埋点位置                                                                    |
| ------------------------------ | ------- | ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `aiqa.model.usage.unreported`  | Counter | 回答模型或模板生成响应未上报任何 token 用量的次数；漏报会让成本统计失真                  | `answer/AnswerService.java:624`、`worker/TemplateGenerationWorker.java:152` |
| `aiqa.answer.uncited`          | Counter | 回答生成成功但没有任何引用标注（`citedEvidenceIndexes` 为空）的次数                      | `answer/AnswerService.java:629`                                             |
| `aiqa.answer.numeric-fallback` | 不存在  | 代码中**没有这个指标**；数值兜底放行目前只记日志「判定漏读但证据含数值，按数值共现放行」 | `answer/AnswerService.java:568-570`（仅 `log.info`）                        |

| 指标                          | 正常范围 / 阈值建议                                                                                                                            | 排查动作                                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `aiqa.model.usage.unreported` | 正常为 0；15 分钟 `increase > 0` → 告警                                                                                                        | 查模型协议/网关是否返回 usage：`openai_responses` 取 `response.completed` 的 `input_tokens`/`output_tokens`，`openai_compatible` 取 `usage` 字段；检查适配器解析 |
| `aiqa.answer.uncited`         | 正常为 0 或极低；无 2026-12-14 统计（**待实测**）。建议 `uncited / 成功回答数 > 5%` → 告警，但当前没有成功回答数指标，需用 DB 统计或后续补分母 | 查日志「回答未标注引用」、模板/模型的引用指令、证据是否为空、回答中的 `[n]` 标注是否被模型输出                                                                   |
| 数值兜底（当前只能看日志）    | 无指标，无法量化；补指标前用日志「判定漏读但证据含数值」人工统计频率                                                                           | 统计放行频率与误放案例；后续建议新增 `aiqa.answer.numeric-fallback` Counter，并在 `AnswerService` 的数值兜底分支自增                                             |

## 3. 2026-12-14 实测基线与阈值依据

评测库：20 个知识空间、120 份文档、820 个可检索块，180 道有标注题 + 20 道无答案题；两轮完整问答各 180 次模型调用，约 40 分钟。数据来源见[变更记录](./ai-qa-change-2026-12-14-retrieval-weights-rerank.md)。

| 实测项                  | 实测结果                                                                                                                                                                                                               | 对应的指标与阈值结论                                                                                                                    |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 判定拒绝/判定失败       | 修复 Responses `max_output_tokens`（300 → 4000）并加重试后，两轮实测判定拒绝 **0–7 次/180**；修复前曾 122/180 因 JSON 被推理截断而不可用                                                                               | `aiqa.relevance.insufficient` / `unavailable`：单轮 0–7 次视为波动带；单批 > 7/180 或滑动占比 > 5% 告警                                 |
| A 方案 listwise 精排    | Hit@1 108→127（+27/-8，McNemar **p=0.0019**）；MRR 0.727→0.788（bootstrap 95% 区间 **[+0.014,+0.107]**）；Hit@3 153→156（p=0.66，不显著）；Hit@5 164→163（p=1.00）                                                     | P2 验收标准修订后通过；在线侧用 `with-order` / `applied` 观察是否在产出 `order`，但不能用在线指标替代离线 Hit/MRR                       |
| 精排候选 10 条 vs 24 条 | Hit@1 127→129（p=0.77，不显著）；Hit@3 156→165（p=0.0039）；Hit@5 163→171（p=0.0078）；Hit@10 169→177（p=0.0078）；MRR@10 0.788→0.814（区间 [-0.003,+0.056]，含 0）；总耗时 2377s→2524s（+6%），token 514k→526k（+2%） | 默认保持 10；只有在更在意正确证据进前 10 而非排第一时才考虑开 24；该切换无独立指标，靠配置与离线 A/B 评估                               |
| 向量扫描上限            | 评测库 820 块 < 2000，因此内存模式评测中不会触发 `truncated`；生产块数超过 2000 才会触发                                                                                                                               | `aiqa.retrieval.vector.truncated` 任何持续增长都应告警；期望 ANN 的环境用 `vector.mode` 防静默退化                                      |
| 离线基线                | 820 块 / 180 题：Recall@20 0.995；混合（0.45/0.55）Hit@5 160/180、MRR 0.501；规则重排 Hit@5 158/180、MRR 0.533；纯向量 MRR 0.302                                                                                       | 离线门禁沿用方案第 5 节：Hit@1 提升 ≥ 5pp 且 McNemar p<0.05、MRR 区间不含 0、Hit@3/5 不退化（±2 题）、无答案题 0 误放、关闭开关逐题一致 |

> 在线指标只能反映「有没有降级、有没有解析、判定通过率是否正常」；Hit@1 / MRR 的变化必须用固定题卡离线重跑。180 题只能可靠检出约 11 pp 的差异，且当前 180 题未拆分调参集/验证集，不能边调边看全量指标。

## 4. Actuator 现状与接入建议

### 4.1 现状（2026-12-15）

1. `backend/src/main/resources/application.yml` 已暴露 `health, info, metrics`，健康探针启用 liveness/readiness。
2. `SecurityConfig` 只放行 `/actuator/health`、`/actuator/health/**`；其余 `/actuator/**` 需要 `AdminOnlyAuthorization`，即数据库中的 `SYSTEM_ADMIN` 会话。未登录 `GET /actuator/metrics/*` 返回 **401 UNAUTHENTICATED**，已登录非管理员返回 403；`/actuator/**` 已忽略 CSRF。
3. `backend/pom.xml` 只有 `spring-boot-starter-actuator`，没有 `micrometer-registry-prometheus`，当前只有 JSON 端点（`/actuator/metrics`、`/actuator/metrics/{name}`），没有 `/actuator/prometheus`。
4. `PROCESS_ROLE=api|worker|all`：`api` 只服务 HTTP、不跑任务；`worker` 用 `WebApplicationType.NONE` 启动、不启 Web。问答任务由 `AnswerWorker` 在 worker 进程消费，因此 `aiqa.retrieval.*`、`aiqa.relevance.*`、`aiqa.rerank.*`、回答侧 `aiqa.model.usage.unreported`、`aiqa.answer.uncited` 主要在 **worker 进程**产生；分进程部署时只在 api 抓指标会漏掉这些指标。

### 4.2 如何暴露（建议，均需另开变更，本次不改）

短期（不改代码）：

- 通过内网反向代理 + 管理员会话查看 `/actuator/metrics`；只用于排障，不要把 `/actuator/**` 暴露到公网，也不要把管理员密码交给采集器。
- 不建议为了搭建 Prometheus 而临时放开匿名访问；当前 401 是预期的安全边界。

中期（建议单独立项，按以下顺序）：

1. **补导出**：增加 `micrometer-registry-prometheus`，暴露 `prometheus` 端点（或保留 JSON 由采集器转换）。只暴露 `health, metrics, prometheus`，不暴露 `env`、`configprops`、`heapdump`、`threaddump`、`loggers` 等敏感端点。
2. **独立管理端口并网络隔离**：`management.server.port`（如 8082）+ `management.server.address` 绑定回环/内网，网络 ACL 只允许监控采集器访问；业务端口继续只保留 `/actuator/health` 给探针。
3. **采集器最小权限**：使用专用只读角色或独立 token，或依赖网络隔离 + mTLS；不要复用 `SYSTEM_ADMIN` 会话。新增采集路径时同步在 `SecurityConfig` 中为该路径配置最小权限（后续代码变更）。
4. **覆盖 worker 进程**：分进程部署时必须让 worker 侧指标可采集（为 worker 启独立指标端口、推送到 Pushgateway 或走 OTLP），否则看板缺失大部分检索/精排指标。确认部署形态前，不要只看 api 进程的指标下结论。
5. **先评审再改**：上述任一项都会改变运行配置或依赖，不属于本次文档范围；上线前需做安全评审与回滚方案（配置级回滚即可恢复现有 401 边界）。

配置形态示意（**未写入仓库，仅说明方向**）：

```yaml
management:
  endpoints:
    web:
      exposure:
        include: health,info,metrics,prometheus
  server:
    port: 8082
    address: 127.0.0.1
```

> 注意：`PROCESS_ROLE=worker` 不启 Web，单独加这段配置不足以让 worker 暴露端点；需要同时解决 worker 的指标导出方式，或确认部署采用 `all` 角色。

### 4.3 看板建议

按「检索 → 判定 → 精排 → 成本/质量」四块建看板，所有比率都先定义分母（判定总量 = `sufficient + insufficient + unavailable`）：

| 面板       | 指标                                                                           | PromQL 示例（Prometheus 命名）                                                                                                                                                                            | 说明                                                                   |
| ---------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 向量模式   | `aiqa_retrieval_vector_mode`                                                   | `aiqa_retrieval_vector_mode`                                                                                                                                                                              | 1=ANN，0=内存余弦；期望 ANN 的实例为 0 要告警                          |
| 向量扫描   | `aiqa_retrieval_vector_scanned_total`、`aiqa_retrieval_vector_truncated_total` | `increase(aiqa_retrieval_vector_truncated_total[15m])`、`rate(aiqa_retrieval_vector_scanned_total[5m])`                                                                                                   | 扫描量看速率；截断看增量                                               |
| 判定结果   | `aiqa_relevance_sufficient_total` / `insufficient_total` / `unavailable_total` | `sum(rate(aiqa_relevance_sufficient_total[5m])) / (sum(rate(aiqa_relevance_sufficient_total[5m])) + sum(rate(aiqa_relevance_insufficient_total[5m])) + sum(rate(aiqa_relevance_unavailable_total[5m])))`  | 判定通过率 / 无依据率；分母是判定总量                                  |
| 判定不可用 | `aiqa_relevance_unavailable_total`                                             | `sum(rate(aiqa_relevance_unavailable_total[5m])) / (sum(rate(aiqa_relevance_sufficient_total[5m])) + sum(rate(aiqa_relevance_insufficient_total[5m])) + sum(rate(aiqa_relevance_unavailable_total[5m])))` | 网关/解析故障的直接信号                                                |
| 复核命中   | `aiqa_relevance_recheck_hit_total`                                             | `sum(rate(aiqa_relevance_recheck_hit_total[5m])) / (sum(rate(aiqa_relevance_insufficient_total[5m])) + sum(rate(aiqa_relevance_recheck_hit_total[5m])))`                                                  | 高说明判定器漏读表格、靠复核兜底                                       |
| 判定重试   | `aiqa_relevance_retry_total`                                                   | `sum(rate(aiqa_relevance_retry_total[5m])) / (sum(rate(aiqa_relevance_sufficient_total[5m])) + sum(rate(aiqa_relevance_insufficient_total[5m])) + sum(rate(aiqa_relevance_unavailable_total[5m])))`       | 网关不稳的早期信号                                                     |
| 精排产出   | `aiqa_rerank_with_order_total`、`aiqa_rerank_without_order_total`              | `sum(rate(aiqa_rerank_with_order_total[5m])) / (sum(rate(aiqa_rerank_with_order_total[5m])) + sum(rate(aiqa_rerank_without_order_total[5m])))`                                                            | `order` 解析率；`without-order` 含 unavailable，需结合判定不可用面板看 |
| 精排生效   | `aiqa_rerank_applied_total`                                                    | `sum(rate(aiqa_rerank_applied_total[5m])) / sum(rate(aiqa_rerank_with_order_total[5m]))`                                                                                                                  | 仅 `rerank=true` 时看；应接近 1                                        |
| 用量漏报   | `aiqa_model_usage_unreported_total`                                            | `increase(aiqa_model_usage_unreported_total[15m])`                                                                                                                                                        | 回答与模板生成两处共用                                                 |
| 无引用回答 | `aiqa_answer_uncited_total`                                                    | `increase(aiqa_answer_uncited_total[15m])`；比率需 DB 统计成功回答数，或后续补 `aiqa.answer.outcome`                                                                                                      | 当前无分母指标，先看绝对增量与日志                                     |

### 4.4 告警规则建议

| 告警                     | 触发条件（建议）                                                  | 窗口    | 级别     | 第一动作                                                                       |
| ------------------------ | ----------------------------------------------------------------- | ------- | -------- | ------------------------------------------------------------------------------ |
| 向量索引静默退化         | 期望 ANN 的实例 `aiqa_retrieval_vector_mode == 0`                 | 5 分钟  | warning  | 查 `pgvector` profile、扩展与 `embedding_vec` 列                               |
| 向量召回被截断           | `increase(aiqa_retrieval_vector_truncated_total[15m]) > 0`        | 15 分钟 | warning  | 块数已超 2000，切 ANN 或评估召回影响                                           |
| 判定不可用升高           | `unavailable / 判定总量 > 5%`，或单批 180 题 > 7 次               | 5 分钟  | critical | 查网关 5xx/429、超时、JSON 截断；对照日志「相关性判定失败」                    |
| 判定拒绝异常升高         | `insufficient` 单批 180 题 > 7 次（≈3.9%）或滑动占比 > 5%         | 5 分钟  | warning  | 对照无答案题，查证据截断、模型输出、`reason`                                   |
| 判定重试偏高             | `retry / 判定总量 > 5%`                                           | 5 分钟  | warning  | 查网关稳定性与延迟                                                             |
| 精排 order 解析率下降    | `with-order / (with-order + without-order) < 90%`                 | 10 分钟 | warning  | 查 `max_output_tokens`、判定输出格式、提示词、`unavailable` 是否同时升高       |
| 精排未生效               | `rerank=true` 时 `applied / with-order < 50%`                     | 15 分钟 | warning  | 查 `aiqa.answer.rerank` 配置、`readOrder`/`applyOrder`、日志「判定器精排生效」 |
| 用量漏报                 | `increase(aiqa_model_usage_unreported_total[15m]) > 0`            | 15 分钟 | warning  | 查模型协议/网关 usage 字段与适配器解析                                         |
| 无引用回答偏高           | `uncited / 成功回答数 > 5%`（当前无分母，先用 DB 统计或绝对增量） | 15 分钟 | warning  | 查引用指令、模板、证据选择与回答解析                                           |
| 复核命中占比偏高（推断） | `recheck_hit / (insufficient + recheck_hit) > 10%`                | 15 分钟 | warning  | 查判定提示词是否漏读表格、证据排序                                             |

阈值不是永久常量：以上「推断/待确认」项建议先在测试环境观察 1–2 周基线再收紧；`0–7 次/180` 与 5% 的门槛来自 2026-12-14 实测，验证集补齐后可重新校准。

## 5. P2-B 本地 cross-encoder 决策建议

**建议：暂缓 P2-B（本地 cross-encoder），继续使用已落地的 A 方案（网关 listwise 精排，复用判定往返）。** 当前不新增本地 rerank 服务，但保留方案文档中的 P2.1 可选增强和 `aiqa.answer.rerank-candidates` 配置。

### 5.1 A 方案已达成验收

2026-12-14 用同一批 180 题跑了两轮完整问答（每轮 180 次模型调用），按修订后的 P2 验收标准（Hit@1 相对基线提升 ≥ 5 pp 且 McNemar p < 0.05；MRR 的 bootstrap 区间不含 0；Hit@3/5 不退化 ±2 题；无答案题 0 误放；关闭开关逐题一致）：

| 指标   | 关闭精排 | 开启 A 精排 | 变化 / 检验                                |
| ------ | -------: | ----------: | ------------------------------------------ |
| Hit@1  |  108/180 | **127/180** | +27 / -8，McNemar **p=0.0019**（+10.6 pp） |
| Hit@3  |  153/180 |     156/180 | +12 / -9，p=0.66，不显著                   |
| Hit@5  |  164/180 |     163/180 | +7 / -8，p=1.00；-1 题在 ±2 题容差内       |
| MRR@10 |    0.727 |   **0.788** | +0.061，bootstrap 95% 区间 [+0.014,+0.107] |

另外，精排候选从 10 条扩到 24 条的 A/B 只显著改善 Hit@3/5/10，Hit@1 127→129 不显著（p=0.77）、MRR 区间含 0，且耗时 +6%、token +2%，因此默认保持 10 条。两轮实测还修复了 Responses 协议下 `max_output_tokens` 过小导致判定 JSON 被推理截断的真实缺陷（122/180 误拒 → 0–7/180），并补了判定重试。

### 5.2 为什么暂缓 B

1. **A 已经满足验收，B 的增量收益未被证明。** A 方案 Hit@1 +10.6 pp、MRR 区间不含 0，且不增加额外往返（复用判定调用）；B 的验收要求「Hit@3 不低于 A、p95 增量 ≤ 500 ms、服务不可用时回答链路不失败」，目前没有任何同题 A/B 数据证明本地 cross-encoder 能稳定超过 A。
2. **部署组件与内存成本不划算。** B 要新增本地 `bge-reranker-v2-m3` 服务（与 embedding 服务并列，独立端口、进程守护、健康检查、500 ms 超时与降级），模型常驻约 **0.6–2 GB** 内存/显存；私有化客户未必有 GPU，无 GPU 时的 p95、进程守护与资源预算都还要单独验证。A 不需要额外组件。
3. **指标口径与样本量还不足以支撑 B 的取舍。** 当前 180 题未拆分调参集/验证集，同一批题既调参又验收；180 题只能可靠检出约 11 pp 的差异，无法对 A 与 B 的小幅差距下结论。现在上 B 属于在未留出的题集上加大投入，容易把噪声当收益。
4. **剩余问题不全在精排模型。** 24 条候选 A/B 的收益集中在 Hit@3/5/10 而非 Hit@1；未进入候选集合的正确证据，cross-encoder 也救不回来；判定漏读表格/数值兜底、无引用回答等问题也需要分别补指标和题卡，而不是换一个重排模型就能解决。

### 5.3 后续顺序与重开 B 的条件

1. **先补验证集**：按方案 P3 拆分调参集与留出验证集（≥60 题，题量最终 ≥234 才可讨论 5 pp 级差异；当前评测集 180 题不足以判小差异），验证集只在最后跑一次。
2. **再补难题卡**：优先覆盖此前暴露的缺口，如 FN-108-01/02/03/04（预算编制）、SP-006-08、HR-210-07，以及无答案题、同主题新旧版本冲突、表格台账、数值边界、多版本同名文档等题型，并给每题补 `requiredEvidence` 锚点。
3. **补齐在线/离线观测**：补上 `aiqa.answer.numeric-fallback`、回答成功/失败分母、检索/判定/精排耗时等指标（见第 7 节），再用验证集跑一次 A 的基线。
4. **满足以下任一条件再评估 B**：验证集上 A 的 Hit@1/MRR 明显低于目标且有统计显著的提升空间；网关侧判定不稳定/延迟不可接受；私有化部署无法调用外部判定网关且硬件预算允许本地模型。评估时必须用同一验证集做配对检验，并满足 B 的原有验收（Hit@3 不低于 A、p95 增量 ≤ 500 ms、服务不可用不回退成回答失败）。

## 6. 其它已埋点指标（全量备查）

第 2 节已列检索/判定/精排/回答链路指标，此处补充 `backend/src/main/java` 下其余 Micrometer 指标（本次 grep 结果，供全量核对）：

| 指标                                | 类型 / 标签                    | 埋点位置                                           | 含义                                                     |
| ----------------------------------- | ------------------------------ | -------------------------------------------------- | -------------------------------------------------------- |
| `aiqa.job.queued`                   | Gauge                          | `worker/MaintenanceWorker.java:44`                 | 队列中待处理任务数                                       |
| `aiqa.publish.waiting_index`        | Counter                        | `worker/PublishWorker.java:41`                     | 发布等待索引的次数                                       |
| `aiqa.cleaning.items`               | Counter                        | `cleaning/CleaningWorker.java:219`                 | 清洗条目数（按本批条目数累加）                           |
| `aiqa.cleaning.failures`            | Counter                        | `cleaning/CleaningWorker.java:238`                 | 清洗失败次数                                             |
| `aiqa.cleaning.scored`              | Counter                        | `cleaning/CleaningScoreWorker.java:110`            | 被模型打分的清洗条目数                                   |
| `aiqa.cleaning.model`               | Counter，`outcome`             | `cleaning/CleaningModelScorer.java:176`            | 清洗模型调用结果                                         |
| `aiqa.template.generation`          | Counter，`status`              | `worker/TemplateGenerationWorker.java:139`         | 模板生成次数                                             |
| `aiqa.template.generation.duration` | Timer，`status`                | `worker/TemplateGenerationWorker.java:140`         | 模板生成耗时                                             |
| `aiqa.template.generation.tokens`   | Counter，`kind=input/output`   | `worker/TemplateGenerationWorker.java:144`、`:148` | 模板生成 token 用量                                      |
| `aiqa.parse.failures`               | Counter                        | `worker/DocumentParseWorker.java:122`              | 文档解析失败次数                                         |
| `aiqa.api.denied`                   | Counter，`code`                | `common/ApiExceptionHandler.java:29`               | API 拒绝次数（按错误码）                                 |
| `aiqa.rate.limit.requests`          | Counter，`operation`/`outcome` | `common/RateLimiter.java:85`                       | 限流请求（`within_limit` / `would_reject` / `rejected`） |
| `aiqa.read.latency`                 | Timer，`operation`，带 p95     | `common/RateLimiter.java:60`                       | 读接口耗时                                               |

## 7. 缺口与后续建议

1. **`aiqa.answer.numeric-fallback` 不存在**：数值兜底放行只有日志，无法量化是否被频繁触发；后续建议在 `AnswerService` 的数值兜底分支加 Counter，并补充评估误放率。
2. **没有回答成功/失败与总题量指标**：`uncited` 等比率缺少分母，只能查 DB 或后续补 `aiqa.answer.outcome{status}`；检索、判定、精排各阶段也没有耗时 Timer（方案要求检索 p95 ≤ 500 ms、全链路 p95 ≤ 15 s，目前在线不可观测）。
3. **`without-order` 不能直接当解析失败率**：它包含 `unavailable`；后续若要精确区分，可拆出 `aiqa.rerank.parse-failed`，或在看板把 `unavailable` 单独扣除。
4. **Actuator 访问与部署形态**：当前 401 边界未改；分进程部署的 worker 侧指标不可采集。建看板前需先按 4.2 评审导出方案，否则上线后看板会缺大部分问答指标。
5. **阈值需校准**：标为「推断/待确认」的阈值缺少 2026-12-14 实测支撑；验证集与更长期在线样本补齐后再收紧，并保持与离线门禁（Hit@1/MRR/McNemar）分开看。
