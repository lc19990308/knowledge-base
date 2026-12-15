package dev.aiqa.answer;

import dev.aiqa.common.ApiException;
import dev.aiqa.common.ErrorCode;
import java.io.BufferedReader;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.springframework.core.env.Environment;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * 真实模型网关适配器的公共骨架：凭据解析、引用标注、占位符替换、错误归一化。
 * 协议差异（鉴权头、请求体、用量字段名、流式分片格式）由各协议适配器实现。
 */
public abstract class GatewayAnswerModel implements AnswerModel {

  /**
   * 流式读取的兜底看门狗：HttpClient 的请求超时只管到响应头，网关如果只握手不吐字，
   * 读响应体的线程会一直阻塞。到点关闭连接，让读取抛错并归一化成网关不可达。
   */
  private static final ScheduledExecutorService WATCHDOG =
      Executors.newSingleThreadScheduledExecutor(
          runnable -> {
            Thread thread = new Thread(runnable, "model-stream-watchdog");
            thread.setDaemon(true);
            return thread;
          });

  /** 解析后的协议实现钩子：端点、请求体、流式与非流式响应解析。 */
  abstract String endpoint(String baseUrl);

  /** 协议请求体 JSON；systemPrompt 已包含模板与引用规则。 */
  abstract String payload(String modelName, String systemPrompt, String question);

  /** 解析一次 SSE 流式响应。 */
  abstract Rendered parseStream(InputStream body, int evidenceSize, Consumer<String> onDelta)
      throws IOException;

  /** 解析非流式响应（网关忽略 stream 参数时）。 */
  abstract Rendered parse(String body, int evidenceSize);

  /** 默认 Bearer 鉴权；Anthropic 原生协议覆盖为 x-api-key + anthropic-version。 */
  void applyAuth(HttpRequest.Builder builder, String credential) {
    builder.header("Authorization", "Bearer " + credential);
  }

  /**
   * 各协议共享的真实调用流程：凭据解析、渲染模板、发请求、状态码检查、流式/非流式分流与错误归一化。
   *
   * <p>模型每产生一段文本就交给 {@code onDelta}，调用方据此推给前端；
   * 返回值仍是完整回答，引用与用量在流结束后统一计算。
   */
  public final Rendered ask(
      String baseUrl, String modelName, String credentialRef,
      String question, String template, List<EvidenceSource> evidence,
      Consumer<String> onDelta) {
    String key = resolveCredential(environment, credentialRef);
    String system = renderTemplate(template, question, evidence) + CITATION_RULE;
    HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(endpoint(baseUrl)))
        .timeout(timeout)
        .header("Content-Type", "application/json")
        .POST(HttpRequest.BodyPublishers.ofString(payload(modelName, system, question)));
    applyAuth(builder, key);
    HttpRequest request = builder.build();
    HttpResponse<InputStream> response;
    try {
      response = http.send(request, HttpResponse.BodyHandlers.ofInputStream());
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
        // 网关忽略了 stream：一次性取完整回答，仍按一段增量下发，前端表现一致。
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

  /** 主流引用标注：证据编号 1 起始，模型在正文中以 [n] 标注。 */
  static final Pattern CITED = Pattern.compile("\\[(\\d{1,2})\\]");

  /** 协议适配器共享的 JSON 解析器（ObjectMapper 线程安全，配置不变）。 */
  static final ObjectMapper JSON = new ObjectMapper();

  /** 序列化请求体；失败属于编程错误，统一转成 IllegalStateException。 */
  static String json(Object value) {
    try {
      return JSON.writeValueAsString(value);
    } catch (Exception ex) {
      throw new IllegalStateException(ex);
    }
  }

  /** 读取用量对象里的单个数值字段；缺失或非数值时保持未上报（null）。 */
  static void readUsageField(JsonNode usage, Long[] target, int slot, String field) {
    if (usage == null || !usage.isObject()) {
      return;
    }
    if (usage.path(field).isNumber()) {
      target[slot] = usage.path(field).asLong();
    }
  }

  /** 非流式响应的 token 数；缺失或 null 时返回 null（不记为 0）。 */
  static Long tokenCount(JsonNode node) {
    return node != null && node.isNumber() ? node.asLong() : null;
  }

  /**
   * 逐行读取 SSE：只处理 data 行，跳过空行与无法解析的分片；data 为 [DONE] 或 stop 命中时结束。
   *
   * <p>三个协议的事件格式不同，但「跳过非 data 行、忽略坏分片、到 [DONE] 停」是共用的；
   * 这里只做读取与解析，事件语义由各协议自己在回调里处理。
   */
  final void readSse(InputStream body, Predicate<JsonNode> stop, Consumer<JsonNode> onEvent)
      throws IOException {
    try (BufferedReader reader = streamReader(body)) {
      String line;
      while ((line = reader.readLine()) != null) {
        if (!line.startsWith("data:")) {
          continue;
        }
        String data = line.substring(5).strip();
        if (data.isEmpty()) {
          continue;
        }
        if ("[DONE]".equals(data)) {
          break;
        }
        JsonNode event;
        try {
          event = JSON.readTree(data);
        } catch (Exception malformed) {
          continue;
        }
        if (stop != null && stop.test(event)) {
          break;
        }
        onEvent.accept(event);
      }
    }
  }

  final HttpClient http;
  final Duration timeout;
  /** 流式响应体的总读取时限；比请求超时宽松，因为长回答本身就要慢慢输出。 */
  final Duration streamTimeout;
  private final Environment environment;

  GatewayAnswerModel(Duration timeout, Duration streamTimeout, Environment environment) {
    this.timeout = timeout;
    this.streamTimeout = streamTimeout;
    this.environment = environment;
    this.http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(10)).build();
  }

  /**
   * 给响应体套一个到点自动关闭的壳，并把字节流解码成按行读取。
   *
   * <p>读不到新数据时 {@code readLine} 会阻塞；到 {@code streamTimeout} 由看门狗关连接，
   * 使读取抛 IOException，调用方据此返回「网关不可达」，不会把 worker 线程永久挂住。
   */
  final BufferedReader streamReader(InputStream body) {
    return new BufferedReader(
        new InputStreamReader(new GuardedBody(body, streamTimeout), StandardCharsets.UTF_8));
  }

  /** 非流式响应（网关忽略 stream 参数时）同样受总读取时限保护。 */
  final InputStream guardedBody(InputStream body) {
    return new GuardedBody(body, streamTimeout);
  }

  /** 带超时关闭的输入流；关闭时取消看门狗，正常读完不留定时任务。 */
  private static final class GuardedBody extends FilterInputStream {

    private final ScheduledFuture<?> guard;

    GuardedBody(InputStream body, Duration timeout) {
      super(body);
      this.guard =
          WATCHDOG.schedule(
              () -> {
                try {
                  close();
                } catch (IOException ignored) {
                  // 连接已经断开，无需再处理。
                }
              },
              timeout.toMillis(),
              TimeUnit.MILLISECONDS);
    }

    @Override
    public void close() throws IOException {
      guard.cancel(false);
      super.close();
    }
  }

  /** 按凭据引用取服务端登记的密钥；缺失时按依赖不可用处理，判定器与回答适配器共用。 */
  static String resolveCredential(Environment environment, String credentialRef) {
    String suffix = credentialRef.replaceAll("[^A-Za-z0-9]", "_").toLowerCase(java.util.Locale.ROOT);
    String propertyName = "aiqa.model.credentials." + suffix;
    String value = environment.getProperty(propertyName);
    if (value == null || value.isBlank()) {
      throw new ApiException(
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
          "服务端未配置凭据引用 " + credentialRef);
    }
    return value;
  }

  static String renderTemplate(
      String template, String question, List<EvidenceSource> evidence) {
    StringBuilder references = new StringBuilder();
    StringBuilder validity = new StringBuilder();
    for (int index = 0; index < evidence.size(); index++) {
      EvidenceSource source = evidence.get(index);
      references.append(index + 1)
          .append(". ").append(source.documentName()).append(": ")
          .append(source.text()).append('\n');
      validity.append(index + 1).append(". ").append(source.validity()).append('\n');
    }
    String base = template == null || template.isBlank() ? DEFAULT_TEMPLATE : template;
    boolean hasReferencesPlaceholder = base.contains("{references}");
    boolean hasValidityPlaceholder = base.contains("{validity}");
    String rendered = base
        .replace("{question}", question)
        .replace("{references}", references.toString().stripTrailing())
        .replace("{validity}", validity.toString().stripTrailing());
    if (!hasReferencesPlaceholder) {
      rendered += "\n\n可用证据（必须只依据以下资料，按编号引用）：\n" + references.toString().stripTrailing();
    }
    // 表格类证据容易被模型整体略过：明确要求逐行核对，避免"表里列了别的城市"被判成缺少所问城市。
    rendered += "\n\n读表要求：证据中的表格请逐行读取，逐个核对问题涉及的城市/档位；"
        + "同一张表里出现其他城市，不代表缺少所问城市的数据。";
    if (!hasValidityPlaceholder) {
      rendered += "\n\n证据有效性：\n" + validity.toString().stripTrailing();
    }
    return rendered;
  }

  private static final String DEFAULT_TEMPLATE =
      "请回答：{question}\n\n可用证据（按编号引用，标注为 [编号]）：\n{references}\n"
          + "证据有效性标注：\n{validity}";

  static final String CITATION_RULE =
      "\n\n输出要求：引用证据时在该句末尾标注 [编号]，例如 [1]；"
          + "不得引用未列出的资料；证据不支持时明确说明无依据。";

  static List<Integer> parseCitations(String text, int evidenceSize) {
    Map<Integer, Integer> ordered = new java.util.LinkedHashMap<>();
    Matcher matcher = CITED.matcher(text);
    while (matcher.find()) {
      int index = Integer.parseInt(matcher.group(1)) - 1;
      if (index >= 0 && index < evidenceSize) {
        ordered.putIfAbsent(index, index);
      }
    }
    if (ordered.isEmpty()) {
      // 模型没有标注任何引用时不能把全部证据都当成引用：那会让「引用可核对」静默失真，
      // 用户会看到一堆模型并未使用的来源。宁可显式返回空，由前端提示「未标注来源」。
      return List.of();
    }
    return List.copyOf(ordered.keySet());
  }

  ApiException gatewayError(int status) {
    return new ApiException(
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
        "模型网关返回 HTTP " + status + "，请检查网关地址与凭据配置");
  }

  /** 网关响应无法解析时的统一错误；协议可传入更具体的文案。 */
  ApiException gatewayUnparseable() {
    return gatewayUnparseable("模型网关响应无法解析");
  }

  ApiException gatewayUnparseable(String message) {
    return new ApiException(
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
        message);
  }

  ApiException gatewayUnreachable() {
    return new ApiException(
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE,
        "模型网关不可达：请检查 base_url 与网络策略");
  }
}
