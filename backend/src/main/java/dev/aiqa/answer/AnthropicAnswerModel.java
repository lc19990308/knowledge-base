package dev.aiqa.answer;

import dev.aiqa.common.ApiException;
import dev.aiqa.common.ErrorCode;
import java.io.IOException;
import java.io.InputStream;
import java.net.http.HttpRequest;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import java.util.function.Consumer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * Anthropic 原生 Messages 协议适配器。
 * 端点 {base_url}/v1/messages；鉴权 x-api-key + anthropic-version；
 * system 为顶层参数；用量 usage.input_tokens/output_tokens；max_tokens 必填。
 *
 * <p>请求带 {@code stream:true}，文本增量来自 {@code content_block_delta} 事件；
 * 网关不支持流式直接返回 JSON 时，按原方式一次性解析，行为与改造前一致。
 */
@Component("anthropicAnswerModel")
public class AnthropicAnswerModel extends GatewayAnswerModel {

  public AnthropicAnswerModel(
      @Value("${aiqa.model.timeout:PT60S}") Duration timeout,
      @Value("${aiqa.model.stream-timeout:PT180S}") Duration streamTimeout,
      Environment environment) {
    super(timeout, streamTimeout, environment);
  }

  @Override
  String endpoint(String baseUrl) {
    return baseUrl.replaceAll("/+$", "") + "/v1/messages";
  }

  @Override
  String payload(String modelName, String systemPrompt, String question) {
    return json(Map.of(
        "model", modelName,
        "max_tokens", 4096,
        "stream", true,
        "system", systemPrompt,
        "messages", List.of(Map.of("role", "user", "content", question))));
  }

  @Override
  void applyAuth(HttpRequest.Builder builder, String credential) {
    builder.header("x-api-key", credential)
        .header("anthropic-version", "2023-06-01");
  }

  /**
   * 逐行读取 SSE：文本在 {@code content_block_delta} 里，入参 Tokens 在 {@code message_start}，
   * 出参 Tokens 在 {@code message_delta}；{@code message_stop} 结束。
   *
   * <p>事件类型写在 data 的 type 字段里，所以这里只解析 data 行，不依赖 event 行。
   */
  @Override
  Rendered parseStream(InputStream body, int evidenceSize, Consumer<String> onDelta)
      throws IOException {
    StringBuilder text = new StringBuilder();
    Long[] usage = new Long[2];
    readSse(
        body,
        event -> "message_stop".equals(event.path("type").asText("")),
        event -> {
          switch (event.path("type").asText("")) {
            case "message_start" ->
                readUsageField(event.path("message").path("usage"), usage, 0, "input_tokens");
            case "message_delta" ->
                readUsageField(event.path("usage"), usage, 1, "output_tokens");
            case "content_block_delta" -> {
              JsonNode delta = event.path("delta");
              if ("text_delta".equals(delta.path("type").asText(""))) {
                String piece = delta.path("text").asText("");
                if (!piece.isEmpty()) {
                  text.append(piece);
                  onDelta.accept(piece);
                }
              }
            }
            case "error" -> throw new ApiException(
                ErrorCode.DEPENDENCY_UNAVAILABLE,
                org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
                "模型网关返回错误：" + event.path("error").path("message").asText("未知错误"));
            default -> {
              // ping 等事件与正文无关。
            }
          }
        });
    return rendered(text.toString(), evidenceSize, usage);
  }

  private Rendered rendered(String text, int evidenceSize, Long[] usage) {
    return new Rendered(text, parseCitations(text, evidenceSize), usage[0], usage[1]);
  }

  /** 非流式响应解析，与改造前保持一致，供忽略 stream 的网关使用。 */
  @Override
  Rendered parse(String body, int evidenceSize) {
    try {
      JsonNode root = JSON.readTree(body);
      StringBuilder text = new StringBuilder();
      for (JsonNode block : root.path("content")) {
        if ("text".equals(block.path("type").asText())) {
          text.append(block.path("text").asText());
        }
      }
      JsonNode usage = root.path("usage");
      Long input = tokenCount(usage.path("input_tokens"));
      Long output = tokenCount(usage.path("output_tokens"));
      return new Rendered(
          text.toString(), parseCitations(text.toString(), evidenceSize), input, output);
    } catch (Exception ex) {
      throw gatewayUnparseable();
    }
  }
}
