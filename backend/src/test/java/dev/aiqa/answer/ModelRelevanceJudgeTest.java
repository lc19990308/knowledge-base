package dev.aiqa.answer;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import io.micrometer.core.instrument.simple.SimpleMeterRegistry;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

/** 判定器的开关、旁路、协议解析与失败开放；不访问网络。 */
class ModelRelevanceJudgeTest {

  private final MockEnvironment environment = new MockEnvironment();

  private HttpServer server;

  @AfterEach
  void stopServer() {
    if (server != null) {
      server.stop(0);
    }
  }

  private ModelRelevanceJudge judge(String mode) {
    return judge(mode, "closed");
  }

  private ModelRelevanceJudge judge(String mode, String failureMode) {
    return new ModelRelevanceJudge(
        environment, new SimpleMeterRegistry(), mode, Duration.ofSeconds(2), failureMode,
        10, 800);
  }

  private static RelevanceJudge.Model model() {
    return new RelevanceJudge.Model(
        "openai_compatible", "http://127.0.0.1:9/v1", "test-model", "test");
  }

  @Test
  void offAndFakeModesNeverBlock() {
    assertThat(judge("off").judge(model(), "问题", List.of("资料")).sufficient()).isTrue();
    assertThat(judge("fake").judge(model(), "问题", List.of("资料")).sufficient()).isTrue();
  }

  @Test
  void withoutConfiguredGatewayItBypassesInsteadOfBlocking() {
    var verdict = judge("model").judge(null, "问题", List.of("资料"));
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.reason()).contains("未配置模型");
  }

  @Test
  void missingCredentialFailsClosedByDefault() {
    environment.setProperty("aiqa.answer.relevance", "model");
    var verdict = judge("model").judge(model(), "问题", List.of("资料"));
    assertThat(verdict.sufficient()).isFalse();
    assertThat(verdict.available()).isFalse();
  }

  @Test
  void failureModeOpenKeepsAnswering() {
    environment.setProperty("aiqa.answer.relevance", "model");
    var verdict = judge("model", "open").judge(model(), "问题", List.of("资料"));
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.available()).isFalse();
  }

  @Test
  void promptNumbersEvidenceAndTruncates() {
    String longText = "一".repeat(900);
    String prompt = judge("model").userPrompt("早餐能报多少？", List.of("第一条", longText));
    assertThat(prompt).contains("问题：早餐能报多少？").contains("[1] 第一条").contains("[2] ");
    assertThat(prompt).contains("…");
    assertThat(prompt.length()).isLessThan(1500);
  }

  @Test
  void parsesOpenAiStyleVerdictAndUsage() {
    String body =
        """
        {"choices":[{"message":{"content":"{\\"sufficient\\":false,\\"reason\\":\\"资料没有早餐额度\\"}"}}],
         "usage":{"prompt_tokens":120,"completion_tokens":18}}
        """;
    var verdict = judge("model").parse(body, "openai_compatible");
    assertThat(verdict.sufficient()).isFalse();
    assertThat(verdict.available()).isTrue();
    assertThat(verdict.reason()).contains("早餐");
    assertThat(verdict.inputTokens()).isEqualTo(120L);
    assertThat(verdict.outputTokens()).isEqualTo(18L);
  }

  @Test
  void retriesOnceWhenGatewayReturnsServerError() throws Exception {
    AtomicInteger calls = new AtomicInteger();
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/chat/completions", exchange -> {
      int hit = calls.incrementAndGet();
      if (hit == 1) {
        exchange.sendResponseHeaders(503, -1);
        exchange.close();
        return;
      }
      byte[] bytes = ("{\"choices\":[{\"message\":{\"content\":"
          + "\"{\\\"sufficient\\\":true,\\\"reason\\\":\\\"重试后成功\\\"}\"}}]}")
          .getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "application/json");
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    });
    server.start();

    ModelRelevanceJudge judge = new ModelRelevanceJudge(
        environment.withProperty("aiqa.model.credentials.vault_test", "test-key"),
        new SimpleMeterRegistry(), "model", Duration.ofSeconds(5), "closed", 10, 800);
    var verdict = judge.judge(
        new RelevanceJudge.Model(
            "openai_compatible", "http://127.0.0.1:" + server.getAddress().getPort() + "/v1",
            "m", "vault:test"),
        "问题", List.of("资料"));

    // 一次 503 后重试命中，判定不再按「无依据」处理。
    assertThat(verdict.available()).isTrue();
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.reason()).contains("重试后成功");
    assertThat(calls.get()).isEqualTo(2);
  }

  @Test
  void doesNotRetryClientErrors() throws Exception {
    AtomicInteger calls = new AtomicInteger();
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/chat/completions", exchange -> {
      calls.incrementAndGet();
      exchange.sendResponseHeaders(400, -1);
      exchange.close();
    });
    server.start();

    ModelRelevanceJudge judge = new ModelRelevanceJudge(
        environment.withProperty("aiqa.model.credentials.vault_test", "test-key"),
        new SimpleMeterRegistry(), "model", Duration.ofSeconds(5), "closed", 10, 800);
    var verdict = judge.judge(
        new RelevanceJudge.Model(
            "openai_compatible", "http://127.0.0.1:" + server.getAddress().getPort() + "/v1",
            "m", "vault:test"),
        "问题", List.of("资料"));

    assertThat(verdict.available()).isFalse();
    assertThat(calls.get()).isEqualTo(1);
  }

  @Test
  void parsesResponsesProtocolVerdictAndOrder() {
    // Responses 协议：文本在 output[].content[].text（只认 message 项），用量是 input/output_tokens。
    String body =
        """
        {"output":[
           {"type":"reasoning","summary":[{"type":"summary_text","text":"先看资料"}]},
           {"type":"message","content":[{"type":"output_text","text":"{\\"sufficient\\":true,\\"reason\\":\\"条款直接支持\\",\\"order\\":[2,1]}"}]}
         ],
         "usage":{"input_tokens":80,"output_tokens":20}}
        """;
    var verdict = judge("model").parse(body, "openai_responses");
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.reason()).contains("条款");
    assertThat(verdict.order()).containsExactly(2, 1);
    assertThat(verdict.inputTokens()).isEqualTo(80L);
    assertThat(verdict.outputTokens()).isEqualTo(20L);
  }

  @Test
  void parsesAnthropicStyleVerdict() {
    String body =
        """
        {"content":[{"type":"text","text":"{\\"sufficient\\":true,\\"reason\\":\\"条款直接支持\\"}"}],
         "usage":{"input_tokens":90,"output_tokens":12}}
        """;
    var verdict = judge("model").parse(body, "anthropic");
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.inputTokens()).isEqualTo(90L);
  }

  @Test
  void unparseableVerdictFailsClosed() {
    var verdict = judge("model").parse("{\"choices\":[{\"message\":{\"content\":\"我说不准\"}}]}",
        "openai_compatible");
    assertThat(verdict.sufficient()).isFalse();
    assertThat(verdict.available()).isFalse();
  }

  @Test
  void unparseableVerdictFailsOpenWhenConfigured() {
    var verdict = judge("model", "open").parse(
        "{\"choices\":[{\"message\":{\"content\":\"我说不准\"}}]}", "openai_compatible");
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.available()).isFalse();
  }

  @Test
  void parsesOptionalEvidenceOrderAndDropsInvalidIndexes() {
    // 1 起序号；越界（0、99）与重复（2）丢弃，保留顺序不受影响。
    String body =
        """
        {"choices":[{"message":{"content":"{\\"sufficient\\":true,\\"reason\\":\\"条款支持\\",\\"order\\":[3,1,99,0,2,3]}"}}]}
        """;
    var verdict = judge("model").parse(body, "openai_compatible");
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.order()).containsExactly(3, 1, 2);
  }

  @Test
  void absentOrderMeansNoRerank() {
    String body =
        """
        {"choices":[{"message":{"content":"{\\"sufficient\\":true,\\"reason\\":\\"条款支持\\"}"}}]}
        """;
    assertThat(judge("model").parse(body, "openai_compatible").order()).isEmpty();
  }

  @Test
  void parsesOrderWhenModelAlsoPrintsReasoningText() {
    // 真实网关常见输出：先写推理，再给 JSON，最后还可能补一句。旧实现（首个 { 到最后一个 }）会失败。
    String body =
        """
        {"choices":[{"message":{"content":"资料1 直接给出 15 个工作日，资料3 无关。输出 {\\"sufficient\\":true,\\"reason\\":\\"资料1 直接支持\\",\\"order\\":[2,1,3]} 以上。"}}]}
        """;
    var verdict = judge("model").parse(body, "openai_compatible");
    assertThat(verdict.sufficient()).isTrue();
    assertThat(verdict.order()).containsExactly(2, 1, 3);
  }

  @Test
  void acceptsBooleanAsText() {
    var verdict = judge("model").parse(
        "{\"choices\":[{\"message\":{\"content\":\"{\\\"sufficient\\\":\\\"false\\\"}\"}}]}",
        "openai_compatible");
    assertThat(verdict.sufficient()).isFalse();
  }
}
