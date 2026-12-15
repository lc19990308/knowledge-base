package dev.aiqa;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.csrf;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.jayway.jsonpath.JsonPath;
import dev.aiqa.search.EmbeddingClient;
import dev.aiqa.testsupport.TestDatabase;
import dev.aiqa.worker.AnswerWorker;
import dev.aiqa.worker.DocumentParseWorker;
import dev.aiqa.worker.PublishWorker;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestInstance;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockMultipartFile;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.request.MockMultipartHttpServletRequestBuilder;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * 纯词法检索回归门禁：不调用模型、不调用嵌入服务，守住固定小语料的 Hit@5 / MRR 基线。
 *
 * <p>测试在真实 PostgreSQL（IT_DB_*）与完整导入、发布链路上运行，检索路径固定为：
 * {@code AnswerService.answer} 的词法召回 → {@code EvidenceSupport} 充分性与覆盖重排 →
 * {@code AnswerService.rankByTerms} 规则重排。嵌入开关与相关性判定都显式关闭/替身化，
 * 回答模型使用本地 fake，因此 CI 不依赖任何外部服务。
 *
 * <p>题卡与语料放在 {@code src/test/resources/retrieval/}，期望证据由「文件名 + 正文锚点」
 * 标注；指标口径与 {@code scripts/retrieval-eval} 一致：Hit@5 按题是否命中，MRR 取前 10 条。
 */
@SpringBootTest
@AutoConfigureMockMvc
@TestInstance(TestInstance.Lifecycle.PER_CLASS)
class RetrievalBaselineIT {

  private static final TestDatabase DATABASE = TestDatabase.fromEnvironment().orElse(null);
  private static final Path OBJECT_ROOT = tempRoot();
  private static final String ADMIN = "retrieval-admin";
  private static final String RESOURCE_ROOT = "/retrieval/";

  /** 指标口径：Hit 只看前 5 条，MRR 看写入模型的 10 条证据。 */
  private static final int HIT_DEPTH = 5;
  private static final int MRR_DEPTH = 10;

  /**
   * 实测基线（2026-12-15，本机 PostgreSQL）：17 题 Hit@5=17/17=1.000、MRR@10=1.000。
   * 阈值各留余量：Hit@5 允许 1 题掉出前 5，MRR@10 允许若干题排到第 2 名，
   * 局部排序微调不会误报，但召回明显退化会立刻失败。
   */
  private static final double MIN_HIT_AT_5 = 0.9;
  private static final double MIN_MRR_AT_10 = 0.85;

  private static Path tempRoot() {
    try {
      return Files.createTempDirectory("aiqa-objects-retrieval-");
    } catch (Exception ex) {
      throw new IllegalStateException(ex);
    }
  }

  @DynamicPropertySource
  static void properties(DynamicPropertyRegistry registry) {
    if (DATABASE == null) {
      return;
    }
    registry.add("spring.datasource.url", DATABASE::jdbcUrl);
    registry.add("spring.datasource.username", DATABASE::user);
    registry.add("spring.datasource.password", DATABASE::password);
    registry.add("spring.flyway.schemas", DATABASE::schema);
    registry.add("spring.flyway.default-schema", DATABASE::schema);
    registry.add("spring.flyway.create-schemas", () -> "true");
    registry.add("aiqa.security.dev-header-auth.enabled", () -> "true");
    registry.add("aiqa.worker.enabled", () -> "false");
    registry.add("aiqa.object-store.local-root", () -> OBJECT_ROOT.toString());
    // 检索回归只验证词法路径：嵌入关闭、相关性判定与回答模型都用本地替身。
    registry.add("aiqa.embedding.enabled", () -> "false");
    registry.add("aiqa.answer.relevance", () -> "fake");
    registry.add("aiqa.model.provider", () -> "fake");
  }

  @Autowired private MockMvc mvc;
  @Autowired private JdbcClient jdbc;
  @Autowired private DocumentParseWorker parseWorker;
  @Autowired private PublishWorker publishWorker;
  @Autowired private AnswerWorker answerWorker;
  @Autowired private EmbeddingClient embeddings;

  /** 一个标注证据：文件显示名与正文锚点都必须命中才算找到。 */
  private record Expected(String document, String anchor) {}

  /** 一道题：问题文本与它对期望证据的标注。 */
  private record Case(String id, String question, List<Expected> expected) {}

  /** 写入模型的一段证据：顺序由 {@code ordinal} 决定，用于计算命中排名。 */
  private record EvidenceRow(String documentName, String excerpt) {}

  /** 全套题卡的汇总指标。 */
  private record Metrics(int scored, int hitAt5, double mrrAt10) {}

  @BeforeAll
  void requireDatabase() throws Exception {
    Assumptions.assumeTrue(DATABASE != null, "未配置 IT_DB_* 测试数据库，跳过 PostgreSQL 集成测试");
    callAs(ADMIN, get("/api/v1/auth/me")).andExpect(status().isOk());
    jdbc.sql(
            """
            UPDATE user_role SET role = 'SYSTEM_ADMIN'
            WHERE user_id = (SELECT id FROM app_user WHERE subject = :subject)
            """)
        .param("subject", ADMIN)
        .update();
  }

  @AfterAll
  void cleanUp() {
    if (DATABASE != null) {
      DATABASE.close();
    }
  }

  /**
   * 导入固定语料并发布快照，再逐题走完整取证链路，最后用落库证据顺序计算 Hit@5 与 MRR@10。
   * 每道题单独提问，避免上一题的回答段落干扰后续统计。
   */
  @Test
  void lexicalRetrievalBaselineMeetsThresholds() throws Exception {
    JsonNode cards = readCards();
    List<Case> cases = parseCases(cards);
    assertThat(cases).isNotEmpty();
    assertThat(embeddings.enabled()).as("检索回归必须关闭嵌入服务").isFalse();

    String spaceId = createSpace();
    List<String> versionIds = importCorpus(spaceId, cards.path("documents"));
    publishSnapshot(spaceId, versionIds);
    String conversationId = createConversationWithRetrievalBinding(spaceId);

    int hits = 0;
    double reciprocalSum = 0;
    for (int index = 0; index < cases.size(); index++) {
      Case testCase = cases.get(index);
      List<EvidenceRow> evidence = askAndReadEvidence(conversationId, index, testCase.question());
      int rank = firstExpectedRank(evidence, testCase.expected());
      boolean hitAt5 = rank >= 0 && rank < HIT_DEPTH;
      if (hitAt5) {
        hits++;
      }
      if (rank >= 0 && rank < MRR_DEPTH) {
        reciprocalSum += 1.0 / (rank + 1);
      }
      System.out.printf("retrieval case=%s rank=%d%n", testCase.id(), rank < 0 ? -1 : rank + 1);
    }

    Metrics metrics = new Metrics(cases.size(), hits, reciprocalSum / cases.size());
    System.out.printf(
        "retrieval baseline scored=%d hit@5=%d/%d mrr@10=%.3f%n",
        metrics.scored(), metrics.hitAt5(), metrics.scored(), metrics.mrrAt10());
    assertThat((double) metrics.hitAt5() / metrics.scored())
        .as("纯词法检索 Hit@5 不低于基线")
        .isGreaterThanOrEqualTo(MIN_HIT_AT_5);
    assertThat(metrics.mrrAt10())
        .as("纯词法检索 MRR@10 不低于基线")
        .isGreaterThanOrEqualTo(MIN_MRR_AT_10);
  }

  private ResultActions callAs(String subject, MockHttpServletRequestBuilder builder)
      throws Exception {
    return mvc.perform(builder.header("X-Dev-Subject", subject).with(csrf()));
  }

  private ResultActions uploadAs(String subject, MockMultipartHttpServletRequestBuilder builder)
      throws Exception {
    return mvc.perform(builder.header("X-Dev-Subject", subject).with(csrf()));
  }

  private static String body(MvcResult result) throws Exception {
    return result.getResponse().getContentAsString(StandardCharsets.UTF_8);
  }

  /** 读取题卡资源并解析 JSON；资源缺失直接抛错，避免静默跳过基线。 */
  private static JsonNode readCards() throws Exception {
    try (InputStream input = RetrievalBaselineIT.class.getResourceAsStream(RESOURCE_ROOT + "cases.json")) {
      assertThat(input).as("检索题卡资源存在").isNotNull();
      return new ObjectMapper().readTree(input);
    }
  }

  /** 把题卡 JSON 转成测试内部结构，保留全部期望证据（支持一题多证据）。 */
  private static List<Case> parseCases(JsonNode cards) {
    List<Case> cases = new ArrayList<>();
    for (JsonNode node : cards.path("cases")) {
      List<Expected> expected = new ArrayList<>();
      for (JsonNode item : node.path("expected")) {
        expected.add(new Expected(item.path("document").asString(), item.path("anchor").asString()));
      }
      cases.add(new Case(node.path("id").asString(), node.path("question").asString(), expected));
    }
    return cases;
  }

  /** 读取固定语料文本；按文件名从测试资源加载，保证 CI 与本地使用同一份语料。 */
  private static byte[] resource(String name) {
    try (InputStream input =
        RetrievalBaselineIT.class.getResourceAsStream(RESOURCE_ROOT + name)) {
      assertThat(input).as("检索语料资源存在：%s", name).isNotNull();
      return input.readAllBytes();
    } catch (Exception ex) {
      throw new IllegalStateException("读取检索语料失败：" + name, ex);
    }
  }

  /** 建一个测试空间；管理员身份由 dev header 注入，避免依赖真实登录流程。 */
  private String createSpace() throws Exception {
    return JsonPath.read(
        body(
            callAs(
                    ADMIN,
                    post("/api/v1/spaces")
                        .contentType("application/json")
                        .content("{\"name\":\"检索回归基线库\",\"department\":\"qa\"}"))
                .andExpect(status().isCreated())
                .andReturn()),
        "$.data.spaceId");
  }

  /** 一次性导入全部固定语料并等待解析完成，返回文档版本 ID（用于后续写草稿）。 */
  private List<String> importCorpus(String spaceId, JsonNode documents) throws Exception {
    MockMultipartHttpServletRequestBuilder upload =
        multipart("/api/v1/spaces/{spaceId}/imports", spaceId)
            .header("Idempotency-Key", "retrieval-import-1");
    for (JsonNode document : documents) {
      String name = document.asString();
      upload.file(
          new MockMultipartFile(
              "files", name, "text/markdown", resource(name)));
    }
    String response =
        body(uploadAs(ADMIN, upload).andExpect(status().isAccepted()).andReturn());
    List<String> versionIds = JsonPath.read(response, "$.data.files[*].documentVersionId");
    List<String> names = JsonPath.read(response, "$.data.files[*].name");
    assertThat(versionIds).isNotEmpty().hasSize(names.size());
    List<java.util.UUID> ids =
        versionIds.stream().map(java.util.UUID::fromString).toList();
    for (int round = 0; round < 20; round++) {
      parseWorker.poll();
      List<String> states =
          jdbc.sql("SELECT parse_state FROM document_version WHERE id IN (:ids)")
              .param("ids", ids)
              .query(String.class)
              .list();
      if (states.size() == ids.size() && states.stream().allMatch("READY"::equals)) {
        return versionIds;
      }
    }
    throw new IllegalStateException("固定语料解析超时");
  }

  /** 写草稿、提审、审核并等待发布，走真实快照链路，避免直接拼库造成口径偏差。 */
  private void publishSnapshot(String spaceId, List<String> versionIds) throws Exception {
    String draftEtag =
        callAs(ADMIN, get("/api/v1/spaces/" + spaceId + "/draft"))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getHeader("ETag");
    List<Map<String, String>> entries = new ArrayList<>();
    for (String versionId : versionIds) {
      entries.add(
          Map.of(
              "documentVersionId", versionId,
              "policyState", "EFFECTIVE",
              "effectiveFrom", "2020-01-01",
              "effectiveUntil", "2099-12-31"));
    }
    String draftPayload = new ObjectMapper().writeValueAsString(Map.of("entries", entries));
    String savedEtag =
        mvc.perform(
                put("/api/v1/spaces/{spaceId}/draft", spaceId)
                    .header("X-Dev-Subject", ADMIN)
                    .header("If-Match", draftEtag)
                    .with(csrf())
                    .contentType("application/json")
                    .content(draftPayload))
            .andExpect(status().isOk())
            .andReturn()
            .getResponse()
            .getHeader("ETag");
    String requestId =
        JsonPath.read(
            body(
                mvc.perform(
                        post("/api/v1/spaces/{spaceId}/publish-requests", spaceId)
                            .header("X-Dev-Subject", ADMIN)
                            .header("If-Match", savedEtag)
                            .header("Idempotency-Key", "retrieval-submit-1")
                            .with(csrf())
                            .contentType("application/json")
                            .content("{\"reason\":\"检索回归基线发布\"}"))
                    .andExpect(status().isCreated())
                    .andReturn()),
            "$.data.requestId");
    String requestEtag =
        callAs(ADMIN, get("/api/v1/publish-requests/" + requestId))
            .andReturn()
            .getResponse()
            .getHeader("ETag");
    mvc.perform(
            post("/api/v1/publish-requests/{requestId}/decision", requestId)
                .header("X-Dev-Subject", ADMIN)
                .header("If-Match", requestEtag)
                .header("Idempotency-Key", "retrieval-decide-1")
                .with(csrf())
                .contentType("application/json")
                .content("{\"decision\":\"APPROVE\"}"))
        .andExpect(status().isOk());
    parseWorker.poll();
    publishWorker.poll();
  }

  /** 建助手、对话；检索证据必须通过助手绑定该空间，才能在问答链路里被取到。 */
  private String createConversationWithRetrievalBinding(String spaceId) throws Exception {
    String assistantId =
        JsonPath.read(
            body(
                mvc.perform(
                        post("/api/v1/assistants")
                            .header("X-Dev-Subject", ADMIN)
                            .header("Idempotency-Key", "retrieval-assistant-1")
                            .with(csrf())
                            .contentType("application/json")
                            .content(
                                ("{\"name\":\"检索回归助手\",\"bindings\":[{\"spaceId\":\"%s\","
                                        + "\"role\":\"RETRIEVAL\"}],\"templateId\":null}")
                                    .formatted(spaceId)))
                    .andExpect(status().isCreated())
                    .andReturn()),
            "$.data.assistantId");
    return JsonPath.read(
        body(
            mvc.perform(
                    post("/api/v1/conversations")
                        .header("Idempotency-Key", "retrieval-conversation-1")
                        .header("X-Dev-Subject", ADMIN)
                        .with(csrf())
                        .contentType("application/json")
                        .content("{\"assistantId\":\"%s\"}".formatted(assistantId)))
                .andExpect(status().isCreated())
                .andReturn()),
        "$.data.conversationId");
  }

  /**
   * 提一个只走词法召回的问题，等待本测试手动驱动的 worker 完成回答，
   * 再按 ordinal 读回写入模型的证据顺序。
   */
  private List<EvidenceRow> askAndReadEvidence(String conversationId, int index, String question)
      throws Exception {
    String payload = new ObjectMapper().writeValueAsString(Map.of("text", question));
    String questionId =
        JsonPath.read(
            body(
                mvc.perform(
                        post("/api/v1/conversations/{id}/questions", conversationId)
                            .header("X-Dev-Subject", ADMIN)
                            .header("Idempotency-Key", "retrieval-question-" + index)
                            .with(csrf())
                            .contentType("application/json")
                            .content(payload))
                    .andExpect(status().isAccepted())
                    .andReturn()),
            "$.data.questionId");
    String state = "";
    for (int round = 0; round < 10 && !"SUCCEEDED".equals(state); round++) {
      answerWorker.poll();
      state =
          JsonPath.read(
              body(
                  callAs(ADMIN, get("/api/v1/questions/" + questionId))
                      .andExpect(status().isOk())
                      .andReturn()),
              "$.data.status");
    }
    assertThat(state).as("问题 %s 的回答状态", question).isEqualTo("SUCCEEDED");
    java.util.UUID questionUuid = java.util.UUID.fromString(questionId);
    return jdbc.sql(
            """
            SELECT d.display_filename AS document_name, v.evidence_excerpt AS excerpt
            FROM answer_paragraph p
            JOIN paragraph_evidence e ON e.paragraph_id = p.id
            JOIN model_call_evidence v ON v.call_id = e.call_id AND v.ordinal = e.ordinal
            JOIN document_version d ON d.id = v.document_version_id AND d.space_id = v.space_id
            WHERE p.question_id = :question
            ORDER BY p.ordinal, v.ordinal
            """)
        .param("question", questionUuid)
        .query(
            (rs, rowNum) ->
                new EvidenceRow(rs.getString("document_name"), rs.getString("excerpt")))
        .list();
  }

  /** 返回第一个期望证据在证据列表里的 0 起下标；找不到返回 -1。 */
  private static int firstExpectedRank(List<EvidenceRow> evidence, List<Expected> expected) {
    for (int index = 0; index < evidence.size(); index++) {
      EvidenceRow row = evidence.get(index);
      for (Expected requirement : expected) {
        if (requirement.document().equals(row.documentName())
            && row.excerpt() != null
            && row.excerpt().contains(requirement.anchor())) {
          return index;
        }
      }
    }
    return -1;
  }
}
