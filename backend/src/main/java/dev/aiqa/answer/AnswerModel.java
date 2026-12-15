package dev.aiqa.answer;

import java.util.List;

public interface AnswerModel {

  /** 证据来源；validity 为快照政策状态与生效区间折算出的当前有效性。 */
  record EvidenceSource(
      String spaceId, String publicationId, long epoch, String documentId, String documentName,
      String text, String validity) {}

  /** 用量可为 null：模型未上报时保持「未上报」，不记为零。 */
  record Rendered(
      String text, List<Integer> citedEvidenceIndexes, Long inputTokens, Long outputTokens) {

    public Rendered(String text, List<Integer> cited) {
      this(text, cited, null, null);
    }
  }

  /**
   * 同步回答入口：只有本地替身直接实现；真实网关适配器由 AnswerService 按配置调用 {@code ask}。
   *
   * <p>放在接口上做默认实现，避免每个网关适配器各写一份相同的抛错。
   */
  default Rendered answer(String question, String template, List<EvidenceSource> evidence) {
    throw new UnsupportedOperationException("由 AnswerService 按配置调用 ask");
  }
}
