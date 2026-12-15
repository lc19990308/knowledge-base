package dev.aiqa.answer;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * 词法候选与向量候选的混合排序。
 *
 * <p>词法命中给 1 分并按顺序线性衰减；向量命中按余弦相似度并相对本次最高分归一化。
 * 两者加权后取前 N：词法保证"精确词面"仍然靠前，向量把换了说法但语义相同的片段带进来。
 * 只有向量命中且余弦明显低于本次最高分的片段会被丢弃，避免长尾噪声挤进证据。
 */
public final class HybridRanker {

  /** 融合模式：weighted 是词法/向量加权（历史行为），rrf 是倒数排名融合。 */
  public enum Fusion {
    WEIGHTED,
    RRF
  }

  /** RRF 的默认平滑常量 k：业界常用 60，与配置默认值一致。 */
  public static final int DEFAULT_RRF_K = 60;

  /**
   * 融合参数：两个权重决定词法与向量各占多少，floor 决定「纯向量候选」要有多接近最高分才放行。
   *
   * <p>写成可注入的值而不是常量，是因为权重效果依赖语料：在合成评测库上（820 块、180 题），
   * 提高向量权重会让 MRR 下降，而在小语料上结论相反。默认值保持线上既有行为，
   * 调整只能通过配置，并需要用离线评测脚本重新验证。
   */
  public record Weights(double lexical, double vector, double floor) {
    /** 与历史行为一致：词法 0.45、向量 0.55、纯向量下限为最高分的 75%。 */
    public static final Weights DEFAULT = new Weights(0.45, 0.55, 0.75);
  }

  private HybridRanker() {}

  /** 一个向量候选：与词法候选相同的内容，附带该文本块的向量。 */
  public record VectorCandidate<T>(T candidate, float[] embedding) {}

  public record Ranked<T>(T candidate, double lexical, double vector, double score) {}

  /**
   * @param lexical 词法候选，按相关度从高到低排列
   * @param vectors 向量候选，顺序无关
   * @param query 提问向量
   * @param limit 最多返回多少条
   */
  public static <T> List<T> merge(
      List<T> lexical,
      List<VectorCandidate<T>> vectors,
      float[] query,
      int limit,
      java.util.function.Function<T, Object> identity) {
    return merge(lexical, vectors, query, limit, identity, Weights.DEFAULT);
  }

  /** 带融合参数的版本；参数由 {@code aiqa.retrieval.*} 注入，评测脚本可用同一套参数扫参。 */
  public static <T> List<T> merge(
      List<T> lexical,
      List<VectorCandidate<T>> vectors,
      float[] query,
      int limit,
      java.util.function.Function<T, Object> identity,
      Weights weights) {
    return merge(lexical, vectors, query, limit, identity, weights, Fusion.WEIGHTED, DEFAULT_RRF_K);
  }

  /**
   * 可选融合模式的版本。
   *
   * <p>weighted 与 6 参版本完全一致；rrf 对词法列表与按余弦排序后的向量列表分别按名次计分
   * {@code 1/(k + rank)}，rank 从 1 开始，两边相加得到总分。词法列表顺序就是入参顺序，
   * 向量列表顺序按余弦相似度与最高分归一化后从高到低排；纯向量候选仍要满足 {@link Weights#floor()}。
   */
  public static <T> List<T> merge(
      List<T> lexical,
      List<VectorCandidate<T>> vectors,
      float[] query,
      int limit,
      java.util.function.Function<T, Object> identity,
      Weights weights,
      Fusion fusion,
      int rrfK) {
    if (lexical.isEmpty() && vectors.isEmpty()) {
      return List.of();
    }
    Map<Object, Double> lexicalScore = new LinkedHashMap<>();
    for (int index = 0; index < lexical.size(); index++) {
      double score = lexical.size() == 1 ? 1 : 1 - (double) index / (lexical.size() - 1);
      lexicalScore.put(identity.apply(lexical.get(index)), score);
    }
    Map<Object, Double> cosine = new LinkedHashMap<>();
    double best = 0;
    for (VectorCandidate<T> vector : vectors) {
      double similarity = dev.aiqa.search.EmbeddingClient.cosine(query, vector.embedding());
      cosine.put(identity.apply(vector.candidate()), similarity);
      best = Math.max(best, similarity);
    }
    // 与历史加权行为同一套归一化：相对本次最高分取比例，负余弦按 0 处理。
    Map<Object, Double> normalized = new LinkedHashMap<>();
    for (Map.Entry<Object, Double> entry : cosine.entrySet()) {
      normalized.put(entry.getKey(), best > 0 ? Math.max(0, entry.getValue()) / best : 0);
    }
    if (fusion == Fusion.RRF) {
      return mergeRrf(lexical, vectors, identity, limit, weights, normalized, rrfK);
    }
    Map<Object, Ranked<T>> ranked = new LinkedHashMap<>();
    for (T candidate : lexical) {
      Object key = identity.apply(candidate);
      double lexicalPart = lexicalScore.getOrDefault(key, 0.0);
      double vectorPart = normalized.getOrDefault(key, 0.0);
      ranked.put(key, new Ranked<>(candidate,
          lexicalPart, vectorPart,
          weights.lexical() * lexicalPart + weights.vector() * vectorPart));
    }
    for (VectorCandidate<T> vector : vectors) {
      Object key = identity.apply(vector.candidate());
      if (ranked.containsKey(key)) {
        continue;
      }
      double similarity = normalized.getOrDefault(key, 0.0);
      if (similarity < weights.floor()) {
        continue;
      }
      ranked.put(key, new Ranked<>(vector.candidate(), 0, similarity,
          weights.vector() * similarity));
    }
    return top(ranked, limit);
  }

  /**
   * 倒数排名融合：词法列表与向量列表各自按名次计分并相加。
   *
   * <p>词法名次就是入参顺序；向量名次按归一化余弦从高到低排（同分保持输入顺序）。
   * 某条候选只在一个列表里出现时，另一个列表贡献 0；纯向量候选低于 floor 仍被丢弃。
   */
  private static <T> List<T> mergeRrf(
      List<T> lexical,
      List<VectorCandidate<T>> vectors,
      java.util.function.Function<T, Object> identity,
      int limit,
      Weights weights,
      Map<Object, Double> normalized,
      int rrfK) {
    double k = Math.max(0, rrfK);
    Map<Object, Integer> lexicalRank = new LinkedHashMap<>();
    for (int index = 0; index < lexical.size(); index++) {
      lexicalRank.put(identity.apply(lexical.get(index)), index + 1);
    }
    List<Object> vectorKeys = new ArrayList<>(normalized.keySet());
    vectorKeys.sort((left, right) -> Double.compare(normalized.get(right), normalized.get(left)));
    Map<Object, Integer> vectorRank = new LinkedHashMap<>();
    for (int index = 0; index < vectorKeys.size(); index++) {
      vectorRank.put(vectorKeys.get(index), index + 1);
    }
    Map<Object, Ranked<T>> ranked = new LinkedHashMap<>();
    for (T candidate : lexical) {
      Object key = identity.apply(candidate);
      double lexicalPart = 1.0 / (k + lexicalRank.get(key));
      double vectorPart = vectorRank.containsKey(key) ? 1.0 / (k + vectorRank.get(key)) : 0;
      ranked.put(key, new Ranked<>(candidate, lexicalPart, vectorPart, lexicalPart + vectorPart));
    }
    for (VectorCandidate<T> vector : vectors) {
      Object key = identity.apply(vector.candidate());
      if (ranked.containsKey(key)) {
        continue;
      }
      double similarity = normalized.getOrDefault(key, 0.0);
      if (similarity < weights.floor()) {
        continue;
      }
      double vectorPart = 1.0 / (k + vectorRank.get(key));
      ranked.put(key, new Ranked<>(vector.candidate(), 0, vectorPart, vectorPart));
    }
    return top(ranked, limit);
  }

  /** 按总分从高到低取前 limit 条；同分保持候选进入排名表的顺序。 */
  private static <T> List<T> top(Map<Object, Ranked<T>> ranked, int limit) {
    List<Ranked<T>> ordered = new ArrayList<>(ranked.values());
    ordered.sort((left, right) -> Double.compare(right.score(), left.score()));
    List<T> result = new ArrayList<>(Math.min(limit, ordered.size()));
    for (Ranked<T> item : ordered) {
      if (result.size() >= limit) {
        break;
      }
      result.add(item.candidate());
    }
    return result;
  }
}
