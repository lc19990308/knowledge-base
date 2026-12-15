package dev.aiqa.answer;

import dev.aiqa.common.ApiException;
import dev.aiqa.common.ErrorCode;
import java.io.BufferedReader;
import java.io.InputStream;
import java.net.URI;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.function.Consumer;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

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

  private final ObjectMapper mapper = new ObjectMapper();

  public OpenAiResponsesAnswerModel(
      @Value("${aiqa.model.timeout:PT60S}") Duration timeout,
      @Value("${aiqa.model.stream-timeout:PT180S}") Duration streamTimeout,
      Environment environment) {
    super(timeout, streamTimeout, environment);
  }

  @Override
  public Rendered answer(String question, String template, List<EvidenceSource> evidence) {
    throw new UnsupportedOperationException("由 AnswerService 按配置调用 ask");
  }

  @Override
  public Rendered ask(
      String baseUrl, String modelName, String credentialRef,
      String question, String template, List<EvidenceSource> evidence,
      Consumer<String> onDelta) {
    String key = resolveCredential(credentialRef);
    String endpoint = baseUrl.replaceAll("/+$", "") + "/responses";
    String system = renderTemplate(template, question, evidence) + CITATION_RULE;
    String payload;
    try {
      payload = mapper.writeValueAsString(java.util.Map.of(
          "model", modelName,
          "temperature", 0.2,
          "stream", true,
          // Responses 协议把系统提示放在 instructions，而不是 messages 里的一条。
          "instructions", system,
          "input", question));
    } catch (Exception ex) {
      throw new IllegalStateException(ex);
    }
    HttpRequest request = HttpRequest.newBuilder(URI.create(endpoint))
        .timeout(timeout)
        .header("Authorization", "Bearer " + key)
        .header("Content-Type", "application/json")
        .POST(HttpRequest.BodyPublishers.ofString(payload))
        .build();
    HttpResponse<InputStream> response;
    try {
      response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
    } catch (ApiException ex) {
      throw ex;
    } catch (Exception ex) {
      throw gatewayUnreachable();
    }
    try (InputStream body = response.body()) {
      if (response.statusCode() / 100 != 2) {
        throw gatewayError(response.statusCode());
      }
      String contentType =
          response.headers().firstValue("content-type").orElse("").toLowerCase(Locale.ROOT);
      if (contentType.contains("json")) {
        String whole = new String(guardedBody(body).readAllBytes(), StandardCharsets.UTF_8);
        Rendered rendered = parse(whole, evidence.size());
        if (!rendered.text().isEmpty()) {
          onDelta.accept(rendered.text());
        }
        return rendered;
      }
      return parseStream(body, evidence.size(), onDelta);
    } catch (ApiException ex) {
      throw ex;
    } catch (Exception ex) {
      throw gatewayUnreachable();
    }
  }

  /**
   * 逐行读 SSE：只处理 {@code data:} 行。
   *
   * <p>回答增量只取 {@code response.output_text.delta}；{@code response.reasoning_text.delta}
   * 是模型的推理过程，混进回答会让用户看到「数到三」之前的思考。用量在
   * {@code response.completed} 的 {@code response.usage} 上，读不到就保持未上报。
   */
  private Rendered parseStream(InputStream body, int evidenceSize, Consumer<String> onDelta)
      throws java.io.IOException {
    StringBuilder text = new StringBuilder();
    Long[] usage = new Long[2];
    try (BufferedReader reader = streamReader(body)) {
      String line;
      while ((line = reader.readLine()) != null) {
        if (!line.startsWith("data:")) {
          continue;
        }
        String data = line.substring(5).strip();
        if (data.isEmpty() || "[DONE]".equals(data)) {
          if ("[DONE]".equals(data)) {
            break;
          }
          continue;
        }
        JsonNode event;
        try {
          event = mapper.readTree(data);
        } catch (Exception malformed) {
          continue;
        }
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
      }
    }
    String whole = text.toString();
    if (whole.isEmpty()) {
      throw new ApiException(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
          "模型网关未返回回答内容");
    }
    return new Rendered(whole, parseCitations(whole, evidenceSize), usage[0], usage[1]);
  }

  /** Responses 的用量字段是 input_tokens / output_tokens，与 chat 的 prompt/completion 不同。 */
  private static void readUsage(JsonNode usage, Long[] target) {
    if (usage == null || !usage.isObject()) {
      return;
    }
    if (usage.path("input_tokens").isNumber()) {
      target[0] = usage.path("input_tokens").asLong();
    }
    if (usage.path("output_tokens").isNumber()) {
      target[1] = usage.path("output_tokens").asLong();
    }
  }

  /**
   * 非流式响应解析：遍历 output，只取 type=message 项的 output_text。
   *
   * <p>不能直接取 output[0]：带推理的模型会把 reasoning 项排在前面，它的 summary 是推理摘要，
   * 拿它当回答等于把模型的思考过程返回给用户。
   */
  private Rendered parse(String body, int evidenceSize) {
    try {
      JsonNode root = mapper.readTree(body);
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
      Long[] usage = new Long[2];
      readUsage(root.path("usage"), usage);
      String whole = text.toString();
      if (whole.isEmpty()) {
        throw new ApiException(
            ErrorCode.DEPENDENCY_UNAVAILABLE,
            org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
            "模型网关响应里没有回答文本");
      }
      return new Rendered(whole, parseCitations(whole, evidenceSize), usage[0], usage[1]);
    } catch (ApiException ex) {
      throw ex;
    } catch (Exception ex) {
      throw new ApiException(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
          "模型网关响应无法解析");
    }
  }
}
