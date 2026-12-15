package dev.aiqa.answer;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.List;
import java.util.Map;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

/**
 * 用已配置的网关做语义相关性判定。
 *
 * <p>开关 {@code aiqa.answer.relevance}：
 *
 * <ul>
 *   <li>{@code model}（默认）—— 有默认模型时调用网关；没有配置模型时旁路，行为与之前一致；
 *   <li>{@code fake} —— 一律通过，用于隔离 E2E：基准分数不能被判定器"垫"出来；
 *   <li>{@code off} —— 关闭判定。
 * </ul>
 *
 * <p>判定不可用（超时、HTTP 错误、响应无法解析）时按 {@code aiqa.answer.relevance-failure}
 * 处理：默认 {@code closed} 拒答，{@code open} 放行。只用一行 JSON 决策，
 * 证据条数与单条长度与回答共用配置（默认 10 条 × 800 字），避免把整篇文档再发一遍。
 */
@Component
public class ModelRelevanceJudge implements RelevanceJudge {

  private static final org.slf4j.Logger log =
      org.slf4j.LoggerFactory.getLogger(ModelRelevanceJudge.class);

  /** 判定与生成看同一批证据：条数与单条长度都由配置决定，默认 10 条 × 800 字。 */
  private final int maxEvidence;

  private final int maxChars;

  static final String SYSTEM_PROMPT =
      """
      你是检索相关性判定器。判断「资料」能否直接支持回答「问题」。
      判定为 false 的情况：资料里完全没有问到对象、金额、条件或期限；只有字面重合但答非所问；
      资料只以否定形式提到该对象（如"不含早餐"）而问题问的是它的具体额度。
      判定为 true 的情况：资料直接给出条款或数值；资料明确说明某项"待核实/待生效/讨论稿"——
      这类仍是有依据的，回答应说明其状态，而不是拒答。
      同义表述按同一对象处理：例如"报销上限/住宿限额/一晚最多能报多少/住宿标准"都指向住宿限额条款，
      "几天内交单/报销期限/多久内提交"都指向报销时限条款；资料给出对应数值或期限即判 true，
      不要因为问法与原文措辞不同就判 false。
      判定前逐条核对每个编号的资料，表格要按行读：例如"| A 档 | 北京、上海、深圳、广州 | 680 |"
      说明北京住宿限额 680，问北京住宿额度时应判 true；其它编号里出现别的城市，不代表没有北京，
      只要有一个编号给出问题对象对应的数值或期限，就判 true。
      资料够用时，可以额外给出候选编号的排序：先放能直接回答问题的编号，再放其余；
      不确定就不要给 order。只输出一行 JSON，不要解释：{"sufficient":true,"reason":"不超过40字","order":[1,3,2]}
      """;

  /**
   * 判定为 false 后的复核：只要求模型逐条找出一句原文。
   *
   * <p>判定模型偶尔会漏读表格里的一行（例如只看台账里的几个城市），直接采信会误拒正常问题。
   * 复核要求它给出原文片段，再用「片段是否真实出现在证据里 + 是否带数字」做落地校验，
   * 校验不过就不改变原判定，不会因为模型编造理由而放行。
   */
  static final String RECHECK_PROMPT =
      """
      从「资料」里找出能直接回答问题的一句话原文（表格按行读，逐条检查每个编号）。
      找不到任何直接依据时输出空字符串。
      只输出一行 JSON，不要解释：{"quote":"原文片段"}
      """;

  private final Environment environment;
  private final io.micrometer.core.instrument.MeterRegistry meters;
  private final String mode;
  private final Duration timeout;
  /** 判定不可用时是否放行：closed（默认）按无依据拒答，open 继续回答。 */
  private final String failureMode;
  private final HttpClient http = HttpClient.newBuilder().connectTimeout(Duration.ofSeconds(5)).build();
  private final ObjectMapper mapper = new ObjectMapper();

  public ModelRelevanceJudge(
      Environment environment,
      io.micrometer.core.instrument.MeterRegistry meters,
      @Value("${aiqa.answer.relevance:model}") String mode,
      @Value("${aiqa.answer.relevance-timeout:PT20S}") Duration timeout,
      @Value("${aiqa.answer.relevance-failure:closed}") String failureMode,
      @Value("${aiqa.answer.evidence-max-count:10}") int maxEvidence,
      @Value("${aiqa.answer.evidence-max-chars:800}") int maxChars) {
    this.environment = environment;
    this.meters = meters;
    this.mode = mode == null ? "model" : mode.strip().toLowerCase(java.util.Locale.ROOT);
    this.timeout = timeout;
    this.failureMode =
        failureMode == null ? "closed" : failureMode.strip().toLowerCase(java.util.Locale.ROOT);
    this.maxEvidence = Math.max(1, maxEvidence);
    this.maxChars = Math.max(200, maxChars);
  }

  /** 判定候选证据能否支撑这次提问；未配置模型时旁路，判定不可用时按配置放行或拒答。 */
  @Override
  public Verdict judge(Model model, String question, List<String> evidenceTexts) {
    if ("off".equals(mode)) {
      return Verdict.pass("相关性判定已关闭");
    }
    if ("fake".equals(mode)) {
      // 隔离 E2E 只验证接线：判定器不能替基准题"判赢"。
      return Verdict.pass("本地替身判定");
    }
    if (model == null || isBlank(model.baseUrl()) || isBlank(model.modelName())) {
      return Verdict.pass("未配置模型，相关性判定旁路");
    }
    if (evidenceTexts.isEmpty()) {
      return new Verdict(false, true, "没有候选证据", null, null);
    }
    String user = userPrompt(question, evidenceTexts);
    try {
      String endpoint = askEndpoint(model);
      HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(endpoint))
          .timeout(timeout)
          .header("Content-Type", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(payload(model, user)));
      if ("anthropic".equals(model.protocol())) {
        builder.header("x-api-key", credential(model.credentialRef()))
            .header("anthropic-version", "2023-06-01");
      } else {
        builder.header("Authorization", "Bearer " + credential(model.credentialRef()));
      }
      HttpResponse<String> response = sendWithRetry(builder.build(), endpoint);
      if (response.statusCode() / 100 != 2) {
        return counted(unavailable("HTTP " + response.statusCode()));
      }
      Verdict verdict = counted(parse(response.body(), model.protocol()));
      if (verdict.available() && !verdict.sufficient()) {
        String quote = groundedQuote(model, question, evidenceTexts);
        if (quote != null) {
          meters.counter("aiqa.relevance.recheck_hit").increment();
          log.info("判定复核命中：{}", abbreviate(quote, 40));
          return new Verdict(true, true, "复核命中原文：" + abbreviate(quote, 40), null, null);
        }
      }
      return verdict;
    } catch (RuntimeException | java.io.IOException | InterruptedException ex) {
      if (ex instanceof InterruptedException) {
        Thread.currentThread().interrupt();
      }
      log.warn(
          "相关性判定失败（failure={}，{}）：{}",
          failureMode,
          "open".equals(failureMode) ? "按失败开放继续回答" : "按无依据拒答",
          ex.toString());
      return counted(unavailable("判定调用失败"));
    }
  }

  /**
   * 判定不可用的统一出口。
   *
   * <p>默认 {@code closed}：判定没跑成就不当作「有依据」，宁可返回无依据，也不让网关抖动
   * 把可能编造的回答放过去；配置 {@code open} 可恢复失败开放。
   */
  /**
   * 发送判定请求；传输层失败或网关 5xx/429 时重试一次。
   *
   * <p>为什么只重试一次：判定失败按 {@code closed} 策略拒答，一次网关抖动就等于一整题「无依据」，
   * 实测 180 题里有 7 次这种偶发失败。重试一次能把瞬时故障吃掉；重试更多次没必要——
   * 真故障时拒答本来就是预期行为，而且判定与回答共用同一个网关，网关真挂了重试也救不回来。
   *
   * <p>解析失败不重试：那是模型输出格式问题，同一提示重发大概率同样失败，还可能放大成本。
   */
  private HttpResponse<String> sendWithRetry(HttpRequest request, String endpoint)
      throws java.io.IOException, InterruptedException {
    try {
      HttpResponse<String> response = http.send(request, HttpResponse.BodyHandlers.ofString());
      if (!shouldRetry(response.statusCode())) {
        return response;
      }
      meters.counter("aiqa.relevance.retry").increment();
      log.info("判定返回 {} ，重试一次：{}", response.statusCode(), endpoint);
      return http.send(request, HttpResponse.BodyHandlers.ofString());
    } catch (java.io.IOException first) {
      // 连接被重置、超时这类传输层失败通常是瞬时的；重试一次再放弃。
      meters.counter("aiqa.relevance.retry").increment();
      log.info("判定请求失败（{}），重试一次：{}", first.toString(), endpoint);
      Thread.sleep(300);
      return http.send(request, HttpResponse.BodyHandlers.ofString());
    }
  }

  /** 5xx 与 429 属于可重试的网关侧状态；4xx 是请求本身的问题，重发没有意义。 */
  private static boolean shouldRetry(int status) {
    return status == 429 || status / 100 == 5;
  }

  private Verdict unavailable(String reason) {
    if ("open".equals(failureMode)) {
      return Verdict.unavailable(reason);
    }
    return new Verdict(false, false, reason, null, null);
  }

  private Verdict counted(Verdict verdict) {
    String outcome =
        !verdict.available() ? "unavailable" : verdict.sufficient() ? "sufficient" : "insufficient";
    meters.counter("aiqa.relevance." + outcome).increment();
    // 精排的可见性：模型给了可解析的排序才算产出，否则调用方回退原顺序。
    meters.counter(verdict.order().isEmpty() ? "aiqa.rerank.without-order" : "aiqa.rerank.with-order")
        .increment();
    return verdict;
  }

  private String askEndpoint(Model model) {
    String base = model.baseUrl().replaceAll("/+$", "");
    return switch (model.protocol()) {
      case "anthropic" -> base + "/v1/messages";
      case "openai_responses" -> base + "/responses";
      default -> base + "/chat/completions";
    };
  }

  private String payload(Model model, String user) {
    return payload(model, SYSTEM_PROMPT, user);
  }

  /** 把判定/复核请求组装成网关需要的最小 JSON 请求体（三种协议的差异都在这里收敛）。 */
  private String payload(Model model, String system, String user) {
    Map<String, Object> body;
    if ("anthropic".equals(model.protocol())) {
      body = Map.of(
          "model", model.modelName(),
          "max_tokens", 200,
          "system", system,
          "messages", List.of(Map.of("role", "user", "content", user)));
    } else if ("openai_responses".equals(model.protocol())) {
      // Responses 协议：系统提示走 instructions，输入走 input，长度上限是 max_output_tokens。
      body = Map.of(
          "model", model.modelName(),
          "temperature", 0,
          // 带推理的模型会先输出思考过程再给 JSON；上限给得太小（曾设 300）会把 JSON 截断，
          // 解析失败后按 closed 策略拒答，表现就是「资料里有答案却回答无依据」。
          // 4000 是给推理留余量：实测单次推理最长约 300 tokens，但模型版本间波动较大。
          "max_output_tokens", 4000,
          "instructions", system,
          "input", user);
    } else {
      body = Map.of(
          "model", model.modelName(),
          "temperature", 0,
          "max_tokens", 200,
          "messages", List.of(
              Map.of("role", "system", "content", system),
              Map.of("role", "user", "content", user)));
    }
    return mapper.writeValueAsString(body);
  }

  /**
   * 让模型从证据里引用一句原文，并校验这句确实出现在证据中且带数字。
   * 任何一步不成立都返回 null，保持原判定不变。
   */
  private String groundedQuote(Model model, String question, List<String> evidenceTexts) {
    try {
      String prompt = userPrompt(question, evidenceTexts);
      HttpRequest.Builder builder = HttpRequest.newBuilder(URI.create(askEndpoint(model)))
          .timeout(timeout)
          .header("Content-Type", "application/json")
          .POST(HttpRequest.BodyPublishers.ofString(payload(model, RECHECK_PROMPT, prompt)));
      if ("anthropic".equals(model.protocol())) {
        builder.header("x-api-key", credential(model.credentialRef()))
            .header("anthropic-version", "2023-06-01");
      } else {
        builder.header("Authorization", "Bearer " + credential(model.credentialRef()));
      }
      HttpResponse<String> response = http.send(builder.build(), HttpResponse.BodyHandlers.ofString());
      if (response.statusCode() / 100 != 2) {
        return null;
      }
      String content;
      JsonNode root = mapper.readTree(response.body());
      if ("anthropic".equals(model.protocol())) {
        content = root.path("content").path(0).path("text").asText("");
      } else if ("openai_responses".equals(model.protocol())) {
        content = responsesText(root);
      } else {
        content = root.path("choices").path(0).path("message").path("content").asText("");
      }
      String json = jsonObject(content);
      if (json == null) {
        return null;
      }
      String quote = mapper.readTree(json).path("quote").asText("").strip();
      if (quote.length() < 8 || quote.chars().noneMatch(Character::isDigit)) {
        log.info("判定复核未命中：引用为空或不含数字：{}", abbreviate(quote, 60));
        return null;
      }
      String flatQuote = quote.replaceAll("\\s+", "");
      boolean grounded = evidenceTexts.stream()
          .map(text -> text.replaceAll("\\s+", ""))
          .anyMatch(text -> text.contains(flatQuote));
      if (!grounded) {
        log.info("判定复核未命中：引用不在证据里：{}", abbreviate(quote, 60));
      }
      return grounded ? quote : null;
    } catch (RuntimeException | java.io.IOException | InterruptedException ex) {
      if (ex instanceof InterruptedException) {
        Thread.currentThread().interrupt();
      }
      return null;
    }
  }

  /** 日志里截断长文本。 */
  private static String abbreviate(String text, int max) {
    return text.length() <= max ? text : text.substring(0, max) + "…";
  }

  /** 问题 + 编号证据；证据按字符截断，避免判定请求比回答请求还大。 */
  String userPrompt(String question, List<String> evidenceTexts) {
    StringBuilder prompt = new StringBuilder("问题：").append(question).append("\n\n资料：\n");
    int limit = Math.min(maxEvidence, evidenceTexts.size());
    for (int index = 0; index < limit; index++) {
      String text = evidenceTexts.get(index);
      String body = text.length() > maxChars ? text.substring(0, maxChars) + "…" : text;
      prompt.append('[').append(index + 1).append("] ").append(body).append('\n');
    }
    return prompt.toString();
  }

  Verdict parse(String body, String protocol) {
    String content;
    Long input = null;
    Long output = null;
    try {
      JsonNode root = mapper.readTree(body);
      if ("anthropic".equals(protocol)) {
        content = root.path("content").path(0).path("text").asText("");
        input = optionalLong(root.path("usage").path("input_tokens"));
        output = optionalLong(root.path("usage").path("output_tokens"));
      } else if ("openai_responses".equals(protocol)) {
        content = responsesText(root);
        input = optionalLong(root.path("usage").path("input_tokens"));
        output = optionalLong(root.path("usage").path("output_tokens"));
      } else {
        content = root.path("choices").path(0).path("message").path("content").asText("");
        input = optionalLong(root.path("usage").path("prompt_tokens"));
        output = optionalLong(root.path("usage").path("completion_tokens"));
      }
    } catch (RuntimeException ex) {
      return unavailable("判定响应无法解析");
    }
    Boolean sufficient = readSufficient(content);
    if (sufficient == null) {
      return unavailable("判定响应缺少 sufficient 字段");
    }
    String reason = readReason(content);
    List<Integer> order = readOrder(content, maxEvidence);
    return new Verdict(sufficient, true, reason, input, output, order);
  }

  /**
   * 读取模型给出的候选排序（1 起序号）。
   *
   * <p>只接受本次真正发送的证据范围，越界、重复、非整数一律丢弃；整段不可用时返回空列表，
   * 调用方按原顺序处理——精排是可选的增强，解析失败不能影响回答与判定。
   */
  private static List<Integer> readOrder(String content, int maxEvidence) {
    JsonNode root = firstJson(content, "order");
    if (root == null) {
      return List.of();
    }
    JsonNode node = root.path("order");
    if (!node.isArray()) {
      return List.of();
    }
    java.util.LinkedHashSet<Integer> order = new java.util.LinkedHashSet<>();
    for (JsonNode item : node) {
      if (!item.isNumber() || !item.canConvertToInt()) {
        continue;
      }
      int index = item.asInt();
      if (index >= 1 && index <= maxEvidence) {
        order.add(index);
      }
    }
    return List.copyOf(order);
  }

  /**
   * 从 Responses 响应里取文本：只认 type=message 的 output_text。
   *
   * <p>带推理的模型会把 reasoning 项排在 output 前面，它的 summary 是推理摘要，不能当判定内容。
   */
  private static String responsesText(JsonNode root) {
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

  private static Boolean readSufficient(String content) {
    JsonNode root = firstJson(content, "sufficient");
    if (root == null) {
      root = firstJson(content, null);
    }
    if (root == null) {
      return null;
    }
    // 兼容模型把结论放进嵌套字段（data/result/verdict）的写法。
    for (String key : List.of("sufficient", "is_sufficient", "sufficientEvidence",
        "result", "verdict", "answer")) {
      Boolean value = asBoolean(root.path(key));
      if (value != null) {
        return value;
      }
    }
    return asBoolean(root.path("data").path("sufficient"));
  }

  /** 把 true/false、"是"/"否" 这类取值收敛成布尔，其它情况返回 null 表示无法判定。 */
  private static Boolean asBoolean(JsonNode node) {
    if (node.isBoolean()) {
      return node.asBoolean();
    }
    if (node.isTextual()) {
      String value = node.asText().strip().toLowerCase(java.util.Locale.ROOT);
      if (List.of("true", "yes", "是").contains(value)) {
        return true;
      }
      if (List.of("false", "no", "否").contains(value)) {
        return false;
      }
    }
    return null;
  }

  private static String readReason(String content) {
    JsonNode root = firstJson(content, "reason");
    if (root == null) {
      root = firstJson(content, null);
    }
    return root == null ? "" : root.path("reason").asText("");
  }

  /**
   * 在模型输出里找出第一个能解析、且包含指定字段的 JSON 对象。
   *
   * <p>真实网关的模型常把推理过程一起输出（"资料1 直接给出 15 个工作日…… 输出 {...}"），
   * 旧实现取「第一个 { 到最后一个 }」会把多段 JSON 或尾随解释一起吞掉，导致解析失败、
   * 精排静默退回原顺序。这里按花括号配平逐段尝试，只认真正可解析的对象。
   */
  private static JsonNode firstJson(String content, String field) {
    if (content == null || content.isBlank()) {
      return null;
    }
    for (String candidate : jsonCandidates(content)) {
      try {
        JsonNode node = new ObjectMapper().readTree(candidate);
        if (node.isObject() && (field == null || node.has(field))) {
          return node;
        }
      } catch (RuntimeException ex) {
        // 该片段不是合法 JSON，继续试下一个。
      }
    }
    return null;
  }

  /** 按花括号配平扫描所有对象片段；字符串内的括号与转义不影响配平。 */
  private static List<String> jsonCandidates(String content) {
    List<String> candidates = new java.util.ArrayList<>();
    int depth = 0;
    int start = -1;
    boolean inString = false;
    boolean escaped = false;
    for (int index = 0; index < content.length(); index++) {
      char current = content.charAt(index);
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (current == '\\') {
          escaped = true;
        } else if (current == '"') {
          inString = false;
        }
        continue;
      }
      if (current == '"') {
        inString = true;
      } else if (current == '{') {
        if (depth == 0) {
          start = index;
        }
        depth++;
      } else if (current == '}' && depth > 0) {
        depth--;
        if (depth == 0 && start >= 0) {
          candidates.add(content.substring(start, index + 1));
          start = -1;
        }
      }
    }
    return candidates;
  }

  /** 允许模型在 JSON 前后带上解释；只取最外层的一对花括号。 */
  private static String jsonObject(String content) {
    if (content == null) {
      return null;
    }
    int start = content.indexOf('{');
    int end = content.lastIndexOf('}');
    return start < 0 || end <= start ? null : content.substring(start, end + 1);
  }

  private static Long optionalLong(JsonNode node) {
    return node.isMissingNode() || node.isNull() ? null : node.asLong();
  }

  private String credential(String credentialRef) {
    String suffix = credentialRef == null ? "" : credentialRef.replaceAll("[^A-Za-z0-9]", "_")
        .toLowerCase(java.util.Locale.ROOT);
    String value = environment.getProperty("aiqa.model.credentials." + suffix);
    if (value == null || value.isBlank()) {
      throw new IllegalStateException("服务端未配置凭据引用 " + credentialRef);
    }
    return value;
  }

  private static boolean isBlank(String value) {
    return value == null || value.isBlank();
  }
}
