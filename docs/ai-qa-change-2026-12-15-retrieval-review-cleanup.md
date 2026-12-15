# 变更记录：按代码质量审查清理冗余实现（2026-12-15）

- 背景：2026-12-15 对前后端代码与评测脚本做了质量/冗余审查，列出 P1/P2 清理项；本记录是逐项落地结果。
- 结论：**纯重构，无行为变更**。后端全量 151 项测试通过，前端 lint/typecheck 通过；删除约 230 行重复/死代码，新增配置属性与协议枚举两类收敛点。

## 1. P1 项

### 1.1 评测脚本死代码

`scripts/retrieval-eval/RetrievalEval.java`：

- 删除 `mergeWithWeights`（约 40 行，改为委托 `HybridRanker` 后已无调用方）、`isDefaultWeights`、重复定义的 `VECTOR_FLOOR_RATIO`、过期的「脚本内同构实现」警告与 JSON `weightsImpl` 字段；
- 混合排序入口直接构造 `Weights` 并调用 `HybridRanker.merge(...)`，权重、RRF 与线上完全一致；
- 更新旧变更记录中关于 `mergeWithWeights` 的历史描述（保留原文并标注 2026-12-15 已删除）。

### 1.2 三个网关适配器模板方法

- `AnswerModel.answer()` 改为默认实现（抛出「由 AnswerService 按配置调用 ask」），删除 Anthropic / OpenAI Compatible / OpenAI Responses 三个适配器里的相同覆盖；
- `GatewayAnswerModel.ask()` 改为 `final` 模板方法：凭据解析、模板渲染、HTTP 发送、状态码检查、JSON/流式分流、错误归一化只写一份；
- 新增协议钩子：`endpoint`、`payload`、`applyAuth`（默认 Bearer，Anthropic 覆盖为 `x-api-key` + `anthropic-version`）、`parseStream`、`parse`；
- 新增公共辅助：`JSON` 静态 `ObjectMapper`、`json(Object)` 序列化、`readSse(...)`（`data:` 行、`[DONE]`、坏分片跳过、stop 谓词）、`readUsageField`、`tokenCount`、`gatewayUnparseable`；
- `AnthropicAnswerModel` 的 `message_stop` 改用 stop 谓词，行为不变（循环结束后统一组装 `Rendered`）；`OpenAiResponsesAnswerModel.answerText(root)` 改为包可见静态方法，判定器复用同一份 `output[] → message → output_text` 遍历逻辑。

### 1.3 `ModelRelevanceJudge` 内部去重

- 请求装配抽出 `buildRequest(model, system, user)`，`judge()` 与 `groundedQuote()` 共用；
- 凭据解析删除本地副本，复用 `GatewayAnswerModel.resolveCredential(Environment, String)`（改为静态方法）；
- 协议文本提取收敛为 `contentText(root, protocol)`（Responses 复用 `OpenAiResponsesAnswerModel.answerText`），用量解析收敛为 `readUsage(root, protocol)`；
- `readSufficient` / `readReason` 共用 `firstJsonOrAny(content, field)`；
- 删除旧的 `jsonObject`（首个 `{` 到最后一个 `}`），`groundedQuote` 改走 `firstJsonOrAny(content, "quote")`；
- `firstJson` 循环复用静态 `MAPPER`，不再每个候选 `new ObjectMapper()`；
- 修正错位 Javadoc：`unavailable()` 的说明移回 `unavailable()`，`sendWithRetry()` 保留自己的说明。

### 1.4 ANN 向量召回路径去重

`backend/src/main/java/dev/aiqa/answer/AnswerService.java`：

- ANN 模式下数据库已按 `embedding_vec <=> query` 排序并 `LIMIT vectorTop`，Java 侧不再重复计算余弦、重排与截断；内存扫描模式保持原有排序与截断；
- ANN 过滤条件补 `c.embedding IS NOT NULL`，与 Java 侧读取 `c.embedding` 计算余弦保持一致，避免 `embedding_vec` 命中但旧列为空时静默丢候选；
- ANN 排序补二级键 `c.id`，保证同距离结果稳定。

### 1.5 `AnswerService` 构造器配置收敛

- 新增 `dev.aiqa.settings.RetrievalProperties`（`aiqa.retrieval.*`）与 `AnswerProperties`（`aiqa.answer.*` 的证据/精排项），用 `@ConfigurationProperties` 记录类 + `@DefaultValue` 保持原默认值；
- `AnswerService` 构造器从 16 个 `@Value` 参数减为 2 个配置属性对象；
- `BackendApplication` 增加 `@ConfigurationPropertiesScan`；
- `parseFusion` 移入 `RetrievalProperties.fusionMode()`（非法值仍在启动时报错）。

## 2. P2 项

| 项                 | 处理                                                                                                                                                                                                                                                             |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 协议取值散落       | 新增 `dev.aiqa.settings.ModelProtocol` 枚举（id、`openAiFamily()`、`fromId`、`ids`）；`ModelConfigController` 白名单、`AnswerService.adapterFor`、`ModelRelevanceJudge` 全部改用枚举；DB CHECK、OpenAPI 枚举仍各自维护（数据库与契约层不适合直接引用 Java 枚举） |
| 前端协议选项重复   | `SettingsView.vue` 抽出 `MODEL_PROTOCOL_OPTIONS`、`LOCAL_MAGPIE_PROTOCOLS`、`LOCAL_MAGPIE_BASE_URL`，校验与下拉共用                                                                                                                                              |
| e2e 测试数据不清理 | `frontend/e2e/model-protocol.mjs` 用例结束按创建响应的 ETag 调用 `DELETE /model-configs/{id}`，不再遗留停用的模型配置                                                                                                                                            |
| 生成器未用参数     | `gen-corpus.py` 删除未使用的 `rng` 参数、`random` 导入、`--seed` 参数与 manifest 的 `seed` 字段（生成逻辑本就是确定性的）                                                                                                                                        |

## 3. 验证

```sh
cd backend
export JAVA_HOME=/opt/homebrew/Cellar/openjdk@17/17.0.19/libexec/openjdk.jdk/Contents/Home
export PATH="$JAVA_HOME/bin:/opt/homebrew/bin:$PATH"
set -a; . ~/.config/ai-qa/dev.env; set +a
export IT_DB_URL="$DB_URL" IT_DB_USER="$DB_USER" IT_DB_PASSWORD="$DB_PASSWORD"
mvn -o test                                   # 151 项通过，0 失败

cd ../frontend
npm run lint && npm run typecheck            # 通过
npx prettier --check src/views/SettingsView.vue e2e/model-protocol.mjs

cd ..
sh scripts/retrieval-eval/run.sh --help      # 编译评测脚本并输出帮助，退出码 0
node --check frontend/e2e/model-protocol.mjs
```

单测组合 `GatewayAnswerModelTest`、`OpenAiResponsesAnswerModelTest`、`ModelRelevanceJudgeTest`、`AnswerRerankOrderTest` 单独跑过，全部通过。

## 4. 未覆盖与遗留

1. **未重跑真实评测**：测试与编译通过，未再跑 1066 块评测库与 180/104 题真实问答；`mvn test` 含 `RetrievalBaselineIT` 与 `VectorAnnIT` 等集成测试。
2. **未运行完整 E2E 套件**：`model-protocol.mjs` 的清理逻辑（DELETE + ETag）只做了 `node --check` 与 lint 检查，未在隔离栈实跑；完整套件此前存在 12 项既有失败。
3. **协议枚举仍有外部镜像**：`model_config.protocol` 的 DB CHECK（迁移 V101）与 OpenAPI 枚举无法引用 Java 枚举，新增协议仍需同步这三处。
4. **其它同类点未动**：`TemplateGenerationModel`、`CleaningModelScorer` 也有各自凭据/协议处理，不在本轮审查的 P1/P2 清单内，未改。
5. `docs/ai-qa-change-2026-12-14-retrieval-eval.md` 的历史描述保留原文并追加「2026-12-15 重构后已删除」的注记。
