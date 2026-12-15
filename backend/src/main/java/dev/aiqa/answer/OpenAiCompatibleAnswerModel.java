package dev.aiqa.answer;

import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * OpenAI 兼容协议适配器：覆盖 OpenAI / DeepSeek / Kimi / 智谱 / 通义 / 豆包 / 百度 v2 /
 * 腾讯混元，以及 Gemini 官方兼容层与 OpenRouter 等聚合网关。
 * 端点 {base_url}/chat/completions；鉴权 Bearer；用量 usage.prompt_tokens/completion_tokens。
 *
 * <p>请求带 {@code stream:true}，增量来自 {@code choices[0].delta.content}；
 * 网关若不支持流式而直接返回 JSON，则一次性解析并把整段作为一段增量交给调用方，行为与之前一致。
 */
@Component("openAiCompatibleAnswerModel")
public class OpenAiCompatibleAnswerModel extends GatewayAnswerModel {

  public OpenAiCompatibleAnswerModel(
      @Value("${aiqa.model.timeout:PT60S}") Duration timeout,
      @Value("${aiqa.model.stream-timeout:PT180S}") Duration streamTimeout,
      Environment environment) {
    super(timeout, streamTimeout, environment);
  }

  @Override
  String endpoint(String baseUrl) {
    return baseUrl.replaceAll("/+$", "") + "/chat/completions";
  }

  @Override
  String payload(String modelName, String systemPrompt, String question) {
    return json(Map.of(
        "model", modelName,
        "temperature", 0.2,
        "stream", true,
        "stream_options", Map.of("include_usage", true),
        "messages", List.of(
            Map.of("role", "system", "content", systemPrompt),
            Map.of("role", "user", "content", question))));
  }

  /**
   * 逐行读取 SSE：每行形如 {@code data: {...}}，{@code data: [DONE]} 结束。
   *
   * <p>用量通常在最后一条只有 usage、没有 choices 的分片里，读到就记下；
   * 非 JSON 的行（心跳、空行）直接跳过，不让个别异常分片打断整段回答。
   */
  @Override
  Rendered parseStream(InputStream body, int evidenceSize, Consumer<String> onDelta)
      throws IOException {
    StringBuilder text = new StringBuilder();
    Long[] usage = new Long[2];
    readSse(body, null, event -> {
      readUsageField(event.path("usage"), usage, 0, "prompt_tokens");
      readUsageField(event.path("usage"), usage, 1, "completion_tokens");
      for (JsonNode choice : event.path("choices")) {
        JsonNode delta = choice.path("delta").path("content");
        if (delta.isTextual() && !delta.asText().isEmpty()) {
          String piece = delta.asText();
          text.append(piece);
          onDelta.accept(piece);
        }
      }
    });
    String whole = text.toString();
    return new Rendered(whole, parseCitations(whole, evidenceSize), usage[0], usage[1]);
  }

  /** 非流式响应解析，与改造前保持一致，供忽略 stream 的网关使用。 */
  @Override
  Rendered parse(String body, int evidenceSize) {
    try {
      JsonNode root = JSON.readTree(body);
      String text = root.path("choices").path(0).path("message").path("content").asText("");
      JsonNode usage = root.path("usage");
      Long input = tokenCount(usage.path("prompt_tokens"));
      Long output = tokenCount(usage.path("completion_tokens"));
      return new Rendered(text, parseCitations(text, evidenceSize), input, output);
    } catch (Exception ex) {
      throw gatewayUnparseable();
    }
  }
}
