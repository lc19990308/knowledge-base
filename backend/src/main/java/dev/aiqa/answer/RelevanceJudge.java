package dev.aiqa.answer;

import java.util.List;

/**
 * 语义相关性判定：候选证据能否支撑这次提问。
 *
 * <p>词法门控只能判断"词是否出现、是否被否定"，判断不了"被问的对象在资料里根本没有"。
 * 例如「差旅早餐可以报销多少元」会命中报销时限条款。这里把这一步交给已配置的模型：
 * 模型认为资料不能支撑时，回答按无依据返回且不写引用。
 *
 * <p>判定不可用时的行为由 {@code aiqa.answer.relevance-failure} 决定：默认 {@code closed}
 * 按无依据拒答（政策场景不让可能编造的回答过关），{@code open} 继续回答以保可用性。
 */
public interface RelevanceJudge {

  /** 判定使用的模型网关；与回答所用配置一致。 */
  record Model(String protocol, String baseUrl, String modelName, String credentialRef) {}

  /**
   * @param sufficient 是否足以支撑回答
   * @param available 判定是否真正执行（false 表示跳过或失败）
   * @param reason 便于日志与测试的简短原因，不直接展示给用户
   * @param order 可选的证据排序（1 起序号，对应本次发送的证据列表）；空表示不重排
   */
  record Verdict(
      boolean sufficient,
      boolean available,
      String reason,
      Long inputTokens,
      Long outputTokens,
      List<Integer> order) {

    /** 兼容不关心排序的调用方：order 缺省为空，行为与「不重排」一致。 */
    public Verdict(
        boolean sufficient, boolean available, String reason, Long inputTokens, Long outputTokens) {
      this(sufficient, available, reason, inputTokens, outputTokens, List.of());
    }

    public static Verdict pass(String reason) {
      return new Verdict(true, true, reason, null, null, List.of());
    }

    public static Verdict unavailable(String reason) {
      return new Verdict(true, false, reason, null, null, List.of());
    }
  }

  Verdict judge(Model model, String question, List<String> evidenceTexts);
}
