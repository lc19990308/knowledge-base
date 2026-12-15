package dev.aiqa.answer;

import static org.assertj.core.api.Assertions.assertThat;

import java.util.List;
import org.junit.jupiter.api.Test;

/** 精排顺序的应用规则：越界与重复忽略、未列出的证据不丢。 */
class AnswerRerankOrderTest {

  @Test
  void reordersByGivenIndexesAndKeepsTheRest() {
    List<String> evidence = List.of("a", "b", "c", "d");
    assertThat(AnswerService.applyOrder(evidence, List.of(3, 1)))
        .containsExactly("c", "a", "b", "d");
  }

  @Test
  void ignoresOutOfRangeAndDuplicateIndexes() {
    List<String> evidence = List.of("a", "b");
    assertThat(AnswerService.applyOrder(evidence, List.of(0, 5, 2, 2)))
        .containsExactly("b", "a");
  }

  @Test
  void emptyOrderKeepsOriginalOrder() {
    List<String> evidence = List.of("a", "b");
    assertThat(AnswerService.applyOrder(evidence, List.of())).containsExactly("a", "b");
  }
}
