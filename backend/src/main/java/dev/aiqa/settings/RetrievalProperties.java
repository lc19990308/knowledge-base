package dev.aiqa.settings;

import dev.aiqa.answer.EvidenceSupport;
import dev.aiqa.answer.HybridRanker;
import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

/**
 * 检索与重排配置（{@code aiqa.retrieval.*}）。
 *
 * <p>默认值与历史行为一致；权重与融合模式调整前先用 scripts/retrieval-eval 在评测库上重跑。
 */
@ConfigurationProperties(prefix = "aiqa.retrieval")
public record RetrievalProperties(
    @DefaultValue("0.45") double lexicalWeight,
    @DefaultValue("0.55") double vectorWeight,
    @DefaultValue("0.75") double vectorFloorRatio,
    @DefaultValue("24") int candidateLimit,
    @DefaultValue("60") int vectorTop,
    @DefaultValue("3") int perDocumentChunks,
    @DefaultValue("weighted") String fusion,
    @DefaultValue("60") int rrfK,
    @DefaultValue Rerank rerank) {

  /** 规则重排分项权重：实词、数值、条款号、版本号。 */
  public record Rerank(
      @DefaultValue("2") int termWeight,
      @DefaultValue("1") int numericWeight,
      @DefaultValue("0") int clauseWeight,
      @DefaultValue("0") int versionWeight) {}

  /** 混合排序融合参数，封装为值对象，避免调用方各自拼装。 */
  public HybridRanker.Weights weights() {
    return new HybridRanker.Weights(lexicalWeight, vectorWeight, vectorFloorRatio);
  }

  /**
   * 解析融合模式：只认 weighted 与 rrf（大小写不敏感）。
   *
   * <p>空值按默认 weighted；拼错时启动即报错，避免配置写错却静默退回旧行为。
   */
  public HybridRanker.Fusion fusionMode() {
    if (fusion == null || fusion.isBlank()) {
      return HybridRanker.Fusion.WEIGHTED;
    }
    return switch (fusion.strip().toLowerCase(java.util.Locale.ROOT)) {
      case "weighted" -> HybridRanker.Fusion.WEIGHTED;
      case "rrf" -> HybridRanker.Fusion.RRF;
      default -> throw new IllegalArgumentException(
          "aiqa.retrieval.fusion 只支持 weighted 或 rrf：" + fusion);
    };
  }

  /** 规则重排分项权重的值对象。 */
  public EvidenceSupport.TermWeights termWeights() {
    return new EvidenceSupport.TermWeights(
        rerank.termWeight(), rerank.numericWeight(), rerank.clauseWeight(), rerank.versionWeight());
  }
}
