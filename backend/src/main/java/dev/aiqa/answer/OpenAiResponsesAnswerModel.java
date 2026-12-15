package dev.aiqa.answer;

import dev.aiqa.common.ApiException;
import java.io.IOException;
import java.io.InputStream;
import java.time.Duration;
import java.util.Map;
import java.util.function.Consumer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;

/**
 * OpenAI Responses 协议适配器：端点 {base_url}/responses，鉴权 Bearer。
 *
 * <p>与 chat/completions 的三处差异都在这里消化：
 *
 * <ul>
 *   <li>系统提示走顶层 {@code instructions}，不再是 messages 里的一条；
 *   <li>回答文本在 {@code output[].content[].text}（只认 type=message 的 output_text），
 *       {@code output[]} 里还可能混着 type=reasoning 的推理项，其 summary 不是回答；
 *   <li>流式增量只来自 {@code response.output_text.delta}，推理增量
 *       {@code response.reasoning_text.delta} 不计入回答；用量在 {@code response.completed}。
 * </ul>
 *
 * <p>网关忽略 {@code stream} 直接返回 JSON 时，一次性解析并把整段作为一段增量下发，
 * 前端表现与流式一致。
 */
@Component("openAiResponsesAnswerModel")
public class OpenAiResponsesAnswerModel extends GatewayAnswerModel {

  public OpenAiResponsesAnswerModel(
      @Value("${aiqa.model.timeout:PT60S}") Duration timeout,
      @Value("${aiqa.model.stream-timeout:PT180S}") Duration streamTimeout,
      Environment environment) {
    super(timeout, streamTimeout, environment);
  }

  @Override
  String endpoint(String baseUrl) {
    return baseUrl.replaceAll("/+$", "") + "/responses";
  }

  /**
   * Responses 协议把系统提示放在 instructions，而不是 messages 里的一条。
   */
  @Override
  String payload(String modelName, String systemPrompt, String question) {
    return json(Map.of(
        "model", modelName,
        "temperature", 0.2,
        "stream", true,
        "instructions", systemPrompt,
        "input", question));
  }

  /**
   * 从 Responses 的响应根节点或事件节点里取回答文本：只认 type=message 的 output_text。
   *
   * <p>不能直接取 output[0]：带推理的模型会把 reasoning 项排在前面，它的 summary 是推理摘要，
   * 拿它当回答等于把模型的思考过程返回给用户。判定器也从这里取文本，避免两处遍历逻辑分叉。
   */
  static String answerText(JsonNode root) {
    StringBuilder text = new StringBuilder();
    for (JsonNode item : root.path("output")) {
      if (!"message".equals(item.path("type").asText(""))) {
        continue;
      }
      for (JsonNode part : item.path("content")) {
        if ("output_text".equals(part.path("type").asText("")) && part.path("text").isTextual()) {
          text.append(part.path("text").asString());
        }
      }
    }
    return text.toString();
  }

  /**
   * 逐行读 SSE：只处理 {@code data:} 行。
   *
   * <p>回答增量只取 {@code response.output_text.delta}；{@code response.reasoning_text.delta}
   * 是模型的推理过程，混进回答会让用户看到「数到三」之前的思考。用量在
   * {@code response.completed} 的 {@code response.usage} 上，读不到就保持未上报。
   */
  @Override
  Rendered parseStream(InputStream body, int evidenceSize, Consumer<String> onDelta)
      throws IOException {
    StringBuilder text = new StringBuilder();
    Long[] usage = new Long[2];
    readSse(body, null, event -> {
      String type = event.path("type").asText("");
      if ("response.output_text.delta".equals(type)) {
        String piece = event.path("delta").asText("");
        if (!piece.isEmpty()) {
          text.append(piece);
          onDelta.accept(piece);
        }
      } else if ("response.completed".equals(type) || "response.incomplete".equals(type)) {
        readUsage(event.path("response").path("usage"), usage);
      } else if ("response.failed".equals(type) || "error".equals(type)) {
        throw gatewayError(502);
      }
    });
    String whole = text.toString();
    if (whole.isEmpty()) {
      throw gatewayUnparseable("模型网关未返回回答内容");
    }
    return new Rendered(whole, parseCitations(whole, evidenceSize), usage[0], usage[1]);
  }

  /** Responses 的用量字段是 input_tokens / output_tokens，与 chat 的 prompt/completion 不同。 */
  private static void readUsage(JsonNode usage, Long[] target) {
    readUsageField(usage, target, 0, "input_tokens");
    readUsageField(usage, target, 1, "output_tokens");
  }

  /** 非流式响应解析：遍历 output，只取 type=message 项的 output_text。 */
  @Override
  Rendered parse(String body, int evidenceSize) {
    try {
      JsonNode root = JSON.readTree(body);
      String whole = answerText(root);
      if (whole.isEmpty()) {
        throw gatewayUnparseable("模型网关响应里没有回答文本");
      }
      Long[] usage = new Long[2];
      readUsage(root.path("usage"), usage);
      return new Rendered(whole, parseCitations(whole, evidenceSize), usage[0], usage[1]);
    } catch (ApiException ex) {
      throw ex;
    } catch (Exception ex) {
      throw gatewayUnparseable();
    }
  }
}
