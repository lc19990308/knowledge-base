package dev.aiqa.answer;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import java.util.UUID;
import org.junit.jupiter.api.Test;

/** 混合排序：词法优先、向量补充、噪声截断。 */
class HybridRankerTest {

  private record Doc(UUID id, String label) {}

  private static Doc doc(String label) {
    return new Doc(UUID.randomUUID(), label);
  }

  private static float[] vector(float x, float y) {
    return new float[] {x, y};
  }

  @Test
  void withoutVectorsLexicalOrderIsKept() {
    Doc first = doc("a");
    Doc second = doc("b");
    List<Doc> merged = HybridRanker.merge(
        List.of(first, second), List.of(), vector(1, 0), 20, Doc::id);
    assertThat(merged).containsExactly(first, second);
  }

  @Test
  void vectorCandidateNearTheBestEntersResults() {
    Doc lexical = doc("lexical");
    Doc paraphrase = doc("paraphrase");
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(lexical, vector(1, 0)),
        new HybridRanker.VectorCandidate<>(paraphrase, vector(0.95f, 0.05f)));

    List<Doc> merged = HybridRanker.merge(
        List.of(lexical), vectors, vector(1, 0), 20, Doc::id);

    assertThat(merged).hasSize(2).contains(paraphrase);
  }

  @Test
  void distantVectorCandidateIsDropped() {
    Doc lexical = doc("lexical");
    Doc noise = doc("noise");
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(lexical, vector(1, 0)),
        new HybridRanker.VectorCandidate<>(noise, vector(0.2f, 0.98f)));

    List<Doc> merged = HybridRanker.merge(
        List.of(lexical), vectors, vector(1, 0), 20, Doc::id);

    assertThat(merged).containsExactly(lexical);
  }

  @Test
  void sameChunkAppearsOnceAndKeepsLexicalCredit() {
    Doc only = doc("only");
    List<HybridRanker.VectorCandidate<Doc>> vectors =
        List.of(new HybridRanker.VectorCandidate<>(only, vector(1, 0)));

    List<Doc> merged = HybridRanker.merge(List.of(only), vectors, vector(1, 0), 20, Doc::id);

    assertThat(merged).containsExactly(only);
  }

  @Test
  void weightsCanFlipLexicalAndVectorPreference() {
    Doc lexicalFirst = doc("lexical-first");
    Doc vectorFirst = doc("vector-first");
    // 词法第一的块向量相似度只有 0.5；纯向量候选的相似度是 1.0。
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(lexicalFirst, vector(0.5f, 0.866f)),
        new HybridRanker.VectorCandidate<>(vectorFirst, vector(1, 0)));

    List<Doc> byDefault = HybridRanker.merge(
        List.of(lexicalFirst), vectors, vector(1, 0), 10, Doc::id);
    List<Doc> vectorHeavy = HybridRanker.merge(
        List.of(lexicalFirst), vectors, vector(1, 0), 10, Doc::id,
        new HybridRanker.Weights(0.0, 1.0, 0.75));

    assertThat(byDefault).startsWith(lexicalFirst);
    assertThat(vectorHeavy).startsWith(vectorFirst);
  }

  @Test
  void limitCapsResultAndVectorOnlyCanOutrankWeakLexical() {
    Doc strong = doc("strong");
    Doc weak = doc("weak");
    Doc semantic = doc("semantic");
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(strong, vector(1, 0)),
        new HybridRanker.VectorCandidate<>(semantic, vector(0.99f, 0.01f)),
        new HybridRanker.VectorCandidate<>(weak, vector(0.1f, 0.99f)));

    List<Doc> merged = HybridRanker.merge(
        List.of(strong, weak), vectors, vector(1, 0), 2, Doc::id);

    assertThat(merged).hasSize(2).contains(strong, semantic);
  }

  @Test
  void rrfKeepsCandidatesThatAppearInOnlyOneList() {
    Doc lexicalOnly = doc("lexical-only");
    Doc shared = doc("shared");
    Doc vectorOnly = doc("vector-only");
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(shared, vector(1, 0)),
        new HybridRanker.VectorCandidate<>(vectorOnly, vector(0.8f, 0.6f)));

    List<Doc> merged = HybridRanker.merge(
        List.of(lexicalOnly, shared), vectors, vector(1, 0), 10, Doc::id,
        HybridRanker.Weights.DEFAULT, HybridRanker.Fusion.RRF, 60);

    // 只在一边出现的候选也保留：shared 两侧都有名次因此最高；lexicalOnly 只拿词法名次，
    // vectorOnly 只拿向量名次。
    assertThat(merged).containsExactly(shared, lexicalOnly, vectorOnly);
  }

  @Test
  void rrfRanksCanReorderAcrossListsAndWeightedDefaultIsUnchanged() {
    Doc lexicalFirst = doc("lexical-first");
    Doc lexicalSecond = doc("lexical-second");
    Doc vectorOnly = doc("vector-only");
    // 向量输入顺序故意与相似度顺序相反：X（lexicalSecond）相似度 1.0，vectorOnly 相似度约 0.9。
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(vectorOnly, vector(0.9f, 0.4359f)),
        new HybridRanker.VectorCandidate<>(lexicalSecond, vector(1, 0)));
    List<Doc> lexical = List.of(lexicalFirst, lexicalSecond);

    List<Doc> weighted = HybridRanker.merge(
        lexical, vectors, vector(1, 0), 10, Doc::id);
    List<Doc> weightedWithWeights = HybridRanker.merge(
        lexical, vectors, vector(1, 0), 10, Doc::id, HybridRanker.Weights.DEFAULT);
    List<Doc> rrf = HybridRanker.merge(
        lexical, vectors, vector(1, 0), 10, Doc::id,
        HybridRanker.Weights.DEFAULT, HybridRanker.Fusion.RRF, 60);

    // weighted 默认行为不变：词法第一的 lexicalFirst 向量缺失，总分不如只在向量里靠前的候选。
    assertThat(weighted).containsExactly(lexicalSecond, vectorOnly, lexicalFirst);
    assertThat(weightedWithWeights).containsExactlyElementsOf(weighted);
    // RRF 两侧都出现的 lexicalSecond 排第一；lexicalFirst 只靠词法名次，反而高于只靠向量名次的 vectorOnly。
    assertThat(rrf).containsExactly(lexicalSecond, lexicalFirst, vectorOnly);
  }

  @Test
  void rrfStillDropsDistantPureVectorCandidate() {
    Doc lexical = doc("lexical");
    Doc noise = doc("noise");
    List<HybridRanker.VectorCandidate<Doc>> vectors = List.of(
        new HybridRanker.VectorCandidate<>(lexical, vector(1, 0)),
        new HybridRanker.VectorCandidate<>(noise, vector(0.2f, 0.98f)));

    List<Doc> merged = HybridRanker.merge(
        List.of(lexical), vectors, vector(1, 0), 10, Doc::id,
        HybridRanker.Weights.DEFAULT, HybridRanker.Fusion.RRF, 60);

    assertThat(merged).containsExactly(lexical);
  }
}
