package dev.aiqa.answer;

import static org.assertj.core.api.Assertions.assertThat;

import com.sun.net.httpserver.HttpServer;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

/** Responses 协议适配器：请求形状、推理增量隔离、非流式解析与用量字段。 */
class OpenAiResponsesAnswerModelTest {

  private static final Duration TIMEOUT = Duration.ofSeconds(2);

  private HttpServer server;

  @AfterEach
  void stopServer() {
    if (server != null) {
      server.stop(0);
    }
  }

  private OpenAiResponsesAnswerModel adapter() {
    MockEnvironment environment =
        new MockEnvironment().withProperty("aiqa.model.credentials.vault_magpie", "test-key");
    return new OpenAiResponsesAnswerModel(TIMEOUT, TIMEOUT, environment);
  }

  private List<AnswerModel.EvidenceSource> evidence() {
    return List.of(new AnswerModel.EvidenceSource(
        "s", "p", 1, "d", "policy.md", "15 个工作日内提交报销", "EFFECTIVE"));
  }

  @Test
  void requestUsesInstructionsInputAndBearer() throws Exception {
    AtomicReference<String> auth = new AtomicReference<>();
    AtomicReference<String> payload = new AtomicReference<>();
    AtomicReference<String> path = new AtomicReference<>();
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/responses", exchange -> {
      path.set(exchange.getRequestURI().getPath());
      auth.set(exchange.getRequestHeaders().getFirst("Authorization"));
      payload.set(new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
      String body =
          """
          {"output":[{"type":"message","content":[{"type":"output_text","text":"依据 [1]"}]}],
           "usage":{"input_tokens":36,"output_tokens":12}}
          """;
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "application/json");
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    });
    server.start();

    AnswerModel.Rendered rendered = adapter().ask(
        "http://127.0.0.1:" + server.getAddress().getPort() + "/v1",
        "auto/deepseek-v4.1-flash", "vault:magpie", "报销时限？", "只依据资料回答。",
        evidence(), piece -> {});

    assertThat(path.get()).isEqualTo("/v1/responses");
    assertThat(auth.get()).isEqualTo("Bearer test-key");
    // Responses 协议：系统提示走 instructions，问题走 input，不再有 messages。
    assertThat(payload.get())
        .contains("\"instructions\"", "只依据资料回答。", "\"input\"", "报销时限？", "\"stream\":true")
        .doesNotContain("messages");
    assertThat(rendered.text()).isEqualTo("依据 [1]");
    assertThat(rendered.citedEvidenceIndexes()).containsExactly(0);
    // 用量字段是 input_tokens/output_tokens，不是 prompt/completion_tokens。
    assertThat(rendered.inputTokens()).isEqualTo(36);
    assertThat(rendered.outputTokens()).isEqualTo(12);
  }

  @Test
  void nonStreamingResponseSkipsReasoningItems() throws Exception {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/responses", exchange -> {
      // 带推理的模型会把 reasoning 项排在前面，它的 summary 不是回答。
      String body =
          """
          {"output":[
             {"type":"reasoning","summary":[{"type":"summary_text","text":"用户问的是报销时限"}]},
             {"type":"message","content":[{"type":"output_text","text":"返程后 15 个工作日内。"}]}
           ],
           "usage":{"input_tokens":40,"output_tokens":9}}
          """;
      byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "application/json");
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    });
    server.start();

    AnswerModel.Rendered rendered = adapter().ask(
        "http://127.0.0.1:" + server.getAddress().getPort() + "/v1",
        "m", "vault:magpie", "问题", "模板", evidence(), piece -> {});

    assertThat(rendered.text()).isEqualTo("返程后 15 个工作日内。");
    assertThat(rendered.text()).doesNotContain("用户问的是");
  }

  @Test
  void streamIgnoresReasoningDeltasAndReadsUsageFromCompleted() throws Exception {
    server = HttpServer.create(new InetSocketAddress("127.0.0.1", 0), 0);
    server.createContext("/v1/responses", exchange -> {
      String events =
          """
          event: response.created
          data: {"type":"response.created","response":{"status":"in_progress"}}

          event: response.reasoning_text.delta
          data: {"type":"response.reasoning_text.delta","delta":"先想一下问题"}

          event: response.output_text.delta
          data: {"type":"response.output_text.delta","delta":"返程后"}

          event: response.output_text.delta
          data: {"type":"response.output_text.delta","delta":" 15 个工作日内。"}

          event: response.completed
          data: {"type":"response.completed","response":{"usage":{"input_tokens":33,"output_tokens":55}}}

          data: [DONE]

          """;
      byte[] bytes = events.getBytes(StandardCharsets.UTF_8);
      exchange.getResponseHeaders().set("Content-Type", "text/event-stream");
      exchange.sendResponseHeaders(200, bytes.length);
      exchange.getResponseBody().write(bytes);
      exchange.close();
    });
    server.start();

    List<String> deltas = new ArrayList<>();
    AnswerModel.Rendered rendered = adapter().ask(
        "http://127.0.0.1:" + server.getAddress().getPort() + "/v1",
        "m", "vault:magpie", "问题", "模板", evidence(), deltas::add);

    assertThat(rendered.text()).isEqualTo("返程后 15 个工作日内。");
    // 推理增量不能出现在回答里，也不能下发给前端逐字渲染。
    assertThat(deltas).containsExactly("返程后", " 15 个工作日内。");
    assertThat(deltas).noneMatch(piece -> piece.contains("先想一下"));
    assertThat(rendered.inputTokens()).isEqualTo(33);
    assertThat(rendered.outputTokens()).isEqualTo(55);
  }
}
