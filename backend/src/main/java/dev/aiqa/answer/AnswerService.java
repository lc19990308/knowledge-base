package dev.aiqa.answer;

import dev.aiqa.conversation.ConversationRepository;
import dev.aiqa.conversation.ConversationTitles;
import dev.aiqa.conversation.QuestionRepository;
import dev.aiqa.search.KeywordSearch;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

@Service
public class AnswerService {

  private static final org.slf4j.Logger log = org.slf4j.LoggerFactory.getLogger(AnswerService.class);

  /** 内存余弦模式最多扫描的候选条数；启用 pgvector 后由数据库按余弦取最近邻，不再受此限制。 */
  private static final int VECTOR_SCAN_LIMIT = 2000;

  /**
   * 读取权限的唯一口径：显式成员授权，或系统管理员默认最高权限。
   *
   * <p>与 {@code SpaceRepository.findForUser} 保持同一规则；管理员在空间详情、空间搜索里能看到的内容，
   * 问答取证不能用更窄的条件把它排除掉。这里只放宽"是否可读"，
   * 助手绑定、当前发布、快照与发布代次等约束仍然逐条生效。
   */
  private static final String CAN_READ =
      """
      (COALESCE(m.can_read, FALSE) OR EXISTS (
        SELECT 1 FROM user_role r WHERE r.user_id = :user AND r.role = 'SYSTEM_ADMIN'
      ))
      """;

  private static final String NO_EVIDENCE_TEXT = "当前可访问且已发布的资料中没有能够支持回答的内容。";

  /** 判定服务不可用且按拒答处理时的文案：与「资料中没有」区分，避免用户误以为语料缺失。 */
  private static final String NO_EVIDENCE_UNAVAILABLE_TEXT = "暂时无法确认回答依据，请稍后重试。";

  private final JdbcClient jdbc;
  private final KeywordSearch keywords;
  private final QuestionRepository questions;
  private final ConversationRepository conversations;
  private final Map<String, AnswerModel> models;
  private final dev.aiqa.settings.ModelConfigRepository modelConfigs;
  private final io.micrometer.core.instrument.MeterRegistry meters;
  private final TemplateResolver templates;
  private final dev.aiqa.template.AnswerTemplateRepository templateRows;
  private final RelevanceJudge relevance;
  private final dev.aiqa.search.EmbeddingClient embeddings;
  private final dev.aiqa.search.VectorIndex vectors;
  private final AnswerStreams streams;
  /** 发给模型的证据条数：判定、生成与落库共用，避免三处看到不同输入。 */
  private final int evidenceMaxCount;

  /** 单条证据进 prompt 前截断到与判定器相同的长度，保证两边文本一致。 */
  private final int evidenceMaxChars;

  /** 混合排序的融合参数：默认与历史行为一致，可用 aiqa.retrieval.* 调整。 */
  private final HybridRanker.Weights weights;

  /** 混合排序返回的候选条数；默认 24，与改造前一致。 */
  private final int candidateLimit;

  /** 向量召回保留的最相似条数（pgvector 与内存扫描共用截断上限）；默认 60。 */
  private final int vectorTop;

  /** 同一份文档最多进候选的块数：长表格（如按城市逐行的台账）否则会把名额占满；默认 3。 */
  private final int perDocumentChunks;

  /** 融合模式：weighted=加权（默认，历史行为），rrf=倒数排名融合。 */
  private final HybridRanker.Fusion fusion;

  /** RRF 的平滑常量 k；默认 60，越大越弱化排名差异。 */
  private final int rrfK;

  /** 规则重排的分项权重：默认只启用「实词 + 数值」，条款号与版本号默认不参与。 */
  private final EvidenceSupport.TermWeights termWeights;

  /** 是否采用判定器给出的证据排序（listwise 精排）；关闭后行为与改造前一致。 */
  private final boolean rerankEnabled;

  /**
   * 判定器能看到的候选条数（精排开启时生效）。
   *
   * <p>默认等于 {@code evidence-max-count}（10）：判定只看将要发给模型的那些证据，行为与改造前一致。
   * 调到 24 时判定能看到全部候选，order 才可能把第 11–24 名的证据提上来；代价是判定输入变长。
   */
  private final int rerankCandidates;

  public AnswerService(
      JdbcClient jdbc,
      KeywordSearch keywords,
      QuestionRepository questions,
      ConversationRepository conversations,
      Map<String, AnswerModel> models,
      io.micrometer.core.instrument.MeterRegistry meters,
      dev.aiqa.settings.ModelConfigRepository modelConfigs,
      TemplateResolver templates,
      dev.aiqa.template.AnswerTemplateRepository templateRows,
      RelevanceJudge relevance,
      dev.aiqa.search.EmbeddingClient embeddings,
      dev.aiqa.search.VectorIndex vectors,
      AnswerStreams streams,
      @org.springframework.beans.factory.annotation.Value("${aiqa.answer.evidence-max-count:10}")
          int evidenceMaxCount,
      @org.springframework.beans.factory.annotation.Value("${aiqa.answer.evidence-max-chars:800}")
          int evidenceMaxChars,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.lexical-weight:0.45}")
          double lexicalWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.vector-weight:0.55}")
          double vectorWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.vector-floor-ratio:0.75}")
          double vectorFloorRatio,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.rerank.term-weight:2}")
          int rankTermWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.rerank.numeric-weight:1}")
          int rankNumericWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.rerank.clause-weight:0}")
          int rankClauseWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.rerank.version-weight:0}")
          int rankVersionWeight,
      @org.springframework.beans.factory.annotation.Value("${aiqa.answer.rerank:true}")
          boolean rerankEnabled,
      @org.springframework.beans.factory.annotation.Value("${aiqa.answer.rerank-candidates:10}")
          int rerankCandidates,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.candidate-limit:24}")
          int candidateLimit,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.vector-top:60}")
          int vectorTop,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.per-document-chunks:3}")
          int perDocumentChunks,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.fusion:weighted}")
          String fusionMode,
      @org.springframework.beans.factory.annotation.Value("${aiqa.retrieval.rrf-k:60}")
          int rrfK) {
    this.jdbc = jdbc;
    this.keywords = keywords;
    this.questions = questions;
    this.conversations = conversations;
    this.models = models;
    this.meters = meters;
    this.modelConfigs = modelConfigs;
    this.templates = templates;
    this.templateRows = templateRows;
    this.relevance = relevance;
    this.embeddings = embeddings;
    this.vectors = vectors;
    this.streams = streams;
    this.evidenceMaxCount = Math.max(1, evidenceMaxCount);
    this.evidenceMaxChars = Math.max(200, evidenceMaxChars);
    this.weights = new HybridRanker.Weights(lexicalWeight, vectorWeight, vectorFloorRatio);
    this.candidateLimit = Math.max(1, candidateLimit);
    this.vectorTop = Math.max(1, vectorTop);
    this.perDocumentChunks = Math.max(1, perDocumentChunks);
    this.fusion = parseFusion(fusionMode);
    this.rrfK = Math.max(0, rrfK);
    this.termWeights = new EvidenceSupport.TermWeights(
        rankTermWeight, rankNumericWeight, rankClauseWeight, rankVersionWeight);
    this.rerankEnabled = rerankEnabled;
    this.rerankCandidates = Math.max(1, rerankCandidates);
  }

  /**
   * 解析融合模式配置：只认 weighted 与 rrf（大小写不敏感）。
   *
   * <p>空值按默认 weighted；拼错时启动即报错，避免配置写错却静默退回旧行为。
   */
  private static HybridRanker.Fusion parseFusion(String value) {
    if (value == null || value.isBlank()) {
      return HybridRanker.Fusion.WEIGHTED;
    }
    return switch (value.strip().toLowerCase(java.util.Locale.ROOT)) {
      case "weighted" -> HybridRanker.Fusion.WEIGHTED;
      case "rrf" -> HybridRanker.Fusion.RRF;
      default -> throw new IllegalArgumentException(
          "aiqa.retrieval.fusion 只支持 weighted 或 rrf：" + value);
    };
  }

  public record EvidenceCandidate(
      UUID spaceId, UUID publicationId, long epoch, UUID documentVersionId, String documentName,
      String text, String sourceLocation, PolicyValidity.State validity, String policyState,
      java.time.LocalDate effectiveUntil, int versionNumber, UUID chunkId) {}

  public List<EvidenceCandidate> evidence(UUID questionId, UUID userId, List<UUID> requested) {
    List<UUID> allowed = allowedSpaces(questionId, userId, requested);
    if (allowed.isEmpty()) {
      return List.of();
    }
    String questionText = jdbc.sql("SELECT text FROM question WHERE id = :id")
        .param("id", questionId).query(String.class).optional().orElse("");
    String query = keywords.query(questionText);
    if (query.isEmpty()) {
      return List.of();
    }
    // 启用嵌入时多取一些词法候选，再与向量候选混合；关闭时行为与之前完全一致。
    // 多取几倍候选：按文档去重后还要回填，不能让前 24 条被同一份长表格占满。
    int lexicalLimit = Math.max(200, candidateLimit * 6);
    List<EvidenceCandidate> lexical = lexicalCandidates(
        questionId, userId, allowed, query, lexicalLimit);
    List<EvidenceCandidate> candidates = lexical;
    if (embeddings.enabled()) {
      float[] queryVector = embeddings.embed(questionText);
      if (queryVector != null) {
        List<HybridRanker.VectorCandidate<EvidenceCandidate>> vectors =
            vectorCandidates(questionId, userId, allowed, queryVector);
        if (!vectors.isEmpty()) {
          candidates = HybridRanker.merge(lexical, vectors, queryVector, candidateLimit,
              EvidenceCandidate::chunkId, weights, fusion, rrfK);
        }
      }
    }
    return diversify(candidates, perDocumentChunks, candidateLimit);
  }


  /**
   * 限制单份文档进入候选的块数，保持原有相关度顺序。
   *
   * <p>按城市逐行的台账、很长的政策表格会被切成很多块，词法命中时容易占满全部候选，
   * 把真正给出条款的另一份文档挤出去；按文档限流后仍能取满 {@code limit} 条。
   */
  private static List<EvidenceCandidate> diversify(
      List<EvidenceCandidate> candidates, int perDocument, int limit) {
    java.util.Map<UUID, Integer> used = new java.util.HashMap<>();
    List<EvidenceCandidate> picked = new ArrayList<>();
    for (EvidenceCandidate candidate : candidates) {
      UUID key = candidate.documentVersionId();
      int count = used.getOrDefault(key, 0);
      if (count >= perDocument) {
        continue;
      }
      used.put(key, count + 1);
      picked.add(candidate);
      if (picked.size() >= limit) {
        break;
      }
    }
    return picked;
  }

  /** 按关键词取候选，顺序即词法相关度。 */
  private List<EvidenceCandidate> lexicalCandidates(
      UUID questionId, UUID userId, List<UUID> allowed, String query, int limit) {
    List<Map<String, Object>> rows =
        candidateRows(questionId, userId, allowed, query, limit, false, null);
    List<EvidenceCandidate> evidence = new ArrayList<>(rows.size());
    for (Map<String, Object> row : rows) {
      evidence.add(candidate(row));
    }
    return evidence;
  }

  /** 向量候选：有 pgvector 时由数据库按余弦取最近邻，否则内存扫描后截断。 */
  private List<HybridRanker.VectorCandidate<EvidenceCandidate>> vectorCandidates(
      UUID questionId, UUID userId, List<UUID> allowed, float[] queryVector) {
    boolean ann = vectors.ann();
    int limit = ann ? vectorTop : VECTOR_SCAN_LIMIT;
    List<Map<String, Object>> rows =
        candidateRows(questionId, userId, allowed, "", limit, true, queryVector);
    meters.counter("aiqa.retrieval.vector.scanned").increment(rows.size());
    if (!ann && rows.size() >= VECTOR_SCAN_LIMIT) {
      // 内存模式只能扫固定条数；到上限说明候选被截断，向量召回已经不完整。
      meters.counter("aiqa.retrieval.vector.truncated").increment();
    }
    List<HybridRanker.VectorCandidate<EvidenceCandidate>> candidates =
        new ArrayList<>(rows.size());
    for (Map<String, Object> row : rows) {
      float[] embedding = toVector(row.get("embedding"));
      if (embedding == null || embedding.length != queryVector.length) {
        continue;
      }
      candidates.add(new HybridRanker.VectorCandidate<>(candidate(row), embedding));
    }
    // 只保留最相似的一批，避免把整个空间的向量都参与排序。
    candidates.sort((left, right) -> Double.compare(
        dev.aiqa.search.EmbeddingClient.cosine(queryVector, right.embedding()),
        dev.aiqa.search.EmbeddingClient.cosine(queryVector, left.embedding())));
    return candidates.size() > vectorTop
        ? candidates.subList(0, vectorTop)
        : candidates;
  }

  /** 候选查询的公共骨架：授权、当前发布、快照与助手绑定条件完全一致，只切换过滤与排序。 */
  private List<Map<String, Object>> candidateRows(
      UUID questionId, UUID userId, List<UUID> allowed, String query, int limit,
      boolean withEmbedding, float[] queryVector) {
    boolean ann = withEmbedding && vectors.ann();
    String filter =
        !withEmbedding
            ? KeywordSearch.MATCH
            : ann ? "c.embedding_vec IS NOT NULL" : "c.embedding IS NOT NULL";
    String order =
        !withEmbedding
            ? KeywordSearch.SCORE + " DESC, s.id, v.id, c.ordinal"
            : ann ? "c.embedding_vec <=> CAST(:queryVec AS vector)" : "c.id";
    String sql =
        """
        SELECT s.id AS space_id, pub.id AS publication_id, pub.epoch,
               v.id AS document_id, v.display_filename, c.body, c.source_location,
               sd.policy_state, sd.effective_from, sd.effective_until,
               v.version_number, c.id AS chunk_id, c.embedding
        FROM space s
        JOIN space_publication pub ON pub.id = s.current_publication_id AND pub.space_id = s.id
        JOIN space_snapshot_document sd
          ON sd.snapshot_id = pub.snapshot_id AND sd.space_id = s.id
        JOIN document_version v ON v.id = sd.document_version_id AND v.space_id = s.id
        JOIN document_chunk c ON c.document_version_id = v.id
        LEFT JOIN space_member m ON m.space_id = s.id AND m.user_id = :user
        WHERE s.id IN (:spaces) AND v.parse_state = 'READY'
          AND %s
          AND %s
          AND EXISTS (
             SELECT 1 FROM question q JOIN conversation conv ON conv.id = q.conversation_id
             JOIN assistant_space binding ON binding.assistant_id = conv.assistant_id
             WHERE q.id = :question AND q.user_id = :user AND binding.space_id = s.id
           )
         ORDER BY %s
         LIMIT :limit
         """.formatted(filter, CAN_READ, order);
    var statement = jdbc.sql(sql)
        .param("question", questionId)
        .param("limit", limit)
        .param("user", userId)
        .param("spaces", allowed);
    if (!withEmbedding) {
      statement = statement.param("query", query);
    }
    if (ann) {
      statement =
          statement.param(
              "queryVec", dev.aiqa.search.EmbeddingClient.vectorLiteral(queryVector));
    }
    return statement.query().listOfRows();
  }

  /**
   * 术语重排：按「命中实词数 + 是否带数值 + 命中条款号 + 命中版本号」加权排序。
   *
   * <p>默认权重（2/1/0/0）与历史行为一致；条款号与版本号依赖问题里显式写出编号
   * （如「3.2 条」「v2.1」），默认关闭——开启前要用离线评测确认它对 MRR 是正收益。
   * 这里只调整顺序，不增减候选，也不影响权限与有效性判定。
   */
  private List<EvidenceCandidate> rankByTerms(
      List<EvidenceCandidate> ordered, List<String> questionTokens, String questionText) {
    List<String> rankTerms = EvidenceSupport.contentTerms(questionTokens);
    java.util.Set<String> clauses = EvidenceSupport.clausesOf(questionText);
    java.util.Set<String> versions = EvidenceSupport.versionsOf(questionText);
    return ordered.stream()
        .sorted(java.util.Comparator.comparingInt((EvidenceCandidate candidate) -> {
          String text = candidate.text() == null ? "" : candidate.text();
          int hits = 0;
          for (String term : rankTerms) {
            if (text.contains(term)) {
              hits++;
            }
          }
          boolean numeric = EvidenceSupport.hasNumericSupport(
              List.of(new EvidenceSupport.Candidate(candidate.documentName(), text)), questionTokens);
          int score = hits * termWeights.term() + (numeric ? termWeights.numeric() : 0);
          if (!clauses.isEmpty() && termWeights.clause() != 0) {
            for (String clause : clauses) {
              if (text.contains(clause)) {
                score += termWeights.clause();
                break;
              }
            }
          }
          if (!versions.isEmpty() && termWeights.version() != 0) {
            String name = candidate.documentName() == null ? "" : candidate.documentName();
            for (String version : versions) {
              if (name.contains("v" + version) || name.contains("V" + version)) {
                score += termWeights.version();
                break;
              }
            }
          }
          return -score;
        }))
        .toList();
  }

  /**
   * 按判定器给出的序号重排证据（序号 1 起，对应本次发送的证据列表）。
   *
   * <p>越界与重复序号忽略；没有出现在排序里的证据按原顺序追加在后——保证既不丢证据，
   * 也不会因为模型给了半个排序就改变候选集合。
   */
  static <T> List<T> applyOrder(List<T> items, List<Integer> order) {
    List<T> reordered = new ArrayList<>(items.size());
    boolean[] used = new boolean[items.size()];
    for (Integer index : order) {
      if (index == null) {
        continue;
      }
      int position = index - 1;
      if (position >= 0 && position < items.size() && !used[position]) {
        reordered.add(items.get(position));
        used[position] = true;
      }
    }
    for (int index = 0; index < items.size(); index++) {
      if (!used[index]) {
        reordered.add(items.get(index));
      }
    }
    return reordered;
  }

  /**
   * 取前 N 条证据并截断。
   *
   * <p>判定与生成默认同取 {@code evidence-max-count} 条；精排开启且调大 {@code rerank-candidates} 时，
   * 判定先看 N 条（可能是 24），生成仍然只拿前 10 条。
   */
  private List<EvidenceCandidate> selectEvidence(List<EvidenceCandidate> ordered, int limit) {
    return ordered.stream().limit(limit).map(this::truncateEvidence).toList();
  }

  /** 单条证据超长时截断并保留省略号；与判定器使用同一上限。 */
  private EvidenceCandidate truncateEvidence(EvidenceCandidate candidate) {
    String text = candidate.text();
    if (text == null || text.length() <= evidenceMaxChars) {
      return candidate;
    }
    return new EvidenceCandidate(
        candidate.spaceId(), candidate.publicationId(), candidate.epoch(),
        candidate.documentVersionId(), candidate.documentName(),
        text.substring(0, evidenceMaxChars) + "…", candidate.sourceLocation(),
        candidate.validity(), candidate.policyState(), candidate.effectiveUntil(),
        candidate.versionNumber(), candidate.chunkId());
  }

  /** 把一行查询结果转成证据候选，政策有效性在此统一折算。 */
  private static EvidenceCandidate candidate(Map<String, Object> row) {
    java.time.LocalDate effectiveFrom = toDate(row.get("effective_from"));
    java.time.LocalDate effectiveUntil = toDate(row.get("effective_until"));
    String policyState = (String) row.get("policy_state");
    return new EvidenceCandidate(
        (UUID) row.get("space_id"), (UUID) row.get("publication_id"),
        ((Number) row.get("epoch")).longValue(), (UUID) row.get("document_id"),
        (String) row.get("display_filename"), (String) row.get("body"),
        (String) row.get("source_location"),
        PolicyValidity.evaluate(policyState, effectiveFrom, effectiveUntil), policyState,
        effectiveUntil, ((Number) row.get("version_number")).intValue(),
        (UUID) row.get("chunk_id"));
  }

  /** PostgreSQL real[] → float[]；类型不符或读取失败时返回 null（该块只参与词法）。 */
  private static float[] toVector(Object value) {
    try {
      Object raw = value instanceof java.sql.Array array ? array.getArray() : value;
      if (!(raw instanceof Object[] items)) {
        return null;
      }
      float[] vector = new float[items.length];
      for (int index = 0; index < items.length; index++) {
        vector[index] = ((Number) items[index]).floatValue();
      }
      return vector;
    } catch (java.sql.SQLException | RuntimeException ex) {
      return null;
    }
  }

  private static java.time.LocalDate toDate(Object value) {
    if (value == null) {
      return null;
    }
    if (value instanceof java.sql.Date date) {
      return date.toLocalDate();
    }
    if (value instanceof java.time.LocalDate date) {
      return date;
    }
    return java.time.LocalDate.parse(value.toString());
  }

  /** Assistant bindings ∩ current user read permission ∩ currently published. */
  public List<UUID> allowedSpaces(UUID questionId, UUID userId, List<UUID> requested) {
    List<UUID> allowed =
        jdbc.sql(
                """
                SELECT s.id
                FROM space s
                LEFT JOIN space_member m ON m.space_id = s.id AND m.user_id = :user
                JOIN assistant_space a ON a.space_id = s.id
                JOIN conversation c ON c.assistant_id = a.assistant_id
                WHERE c.id = (SELECT conversation_id FROM question WHERE id = :question)
                  AND s.current_publication_id IS NOT NULL
                  AND %s
                ORDER BY s.id
                """.formatted(CAN_READ))
            .param("user", userId)
            .param("question", questionId)
            .query(UUID.class)
            .list();
    if (requested == null || requested.isEmpty()) {
      return allowed;
    }
    return allowed.stream().filter(requested::contains).toList();
  }

  /**
   * 生成一条回答：取证、判定、调模型、落库。
   *
   * <p>返回 true 表示这次调用确实抢到了执行权；false 表示已被其它 worker 处理或已经结束，
   * 调用方不要据此收尾增量流，否则会把仍在生成的回答误判为结束。
   */
  @Transactional
  public boolean answer(UUID questionId) {
    if (!questions.markRunning(questionId)) {
      return false;
    }
    QuestionRepository.QuestionRow question = questions.findAny(questionId).orElseThrow();
    List<UUID> requested = new ArrayList<>();
    if (question.requestedSpaceIds() != null && !question.requestedSpaceIds().isBlank()) {
      for (String value : question.requestedSpaceIds().split(",")) {
        if (!value.isBlank()) {
          requested.add(UUID.fromString(value.strip()));
        }
      }
    }
    List<UUID> allowed = allowedSpaces(questionId, question.userId(), requested);
    if (requested != null && !requested.isEmpty() && allowed.size() != requested.size()) {
      questions.fail(questionId, "CONTEXT_CHANGED");
      return true;
    }
    List<EvidenceCandidate> candidates = evidence(questionId, question.userId(), requested);
    if (candidates.isEmpty()) {
      returnNoEvidence(questionId, question.conversationId());
      return true;
    }
    List<String> questionTokens = keywords.tokens(question.text());
    List<EvidenceSupport.Candidate> supportCandidates =
        candidates.stream()
            .map(c -> new EvidenceSupport.Candidate(c.documentName(), c.text()))
            .toList();
    EvidenceSupport.Assessment support =
        EvidenceSupport.assess(question.text(), questionTokens, supportCandidates);
    if (!support.sufficient()) {
      // 关键词到但内容不支持所问：按无依据处理，不写引用，避免把顺带出现的片段讲成结论。
      log.info("证据不足 question={} reason={} terms={}",
          questionId, support.reason(), support.negatedOnlyTerms());
      returnNoEvidence(questionId, question.conversationId());
      return true;
    }
    // 覆盖优先重排：复合问题的各个方面都进入靠前候选，而不是被同一文档的相近片段占满。
    List<EvidenceCandidate> ordered =
        EvidenceSupport.rerank(questionTokens, candidates, EvidenceCandidate::text);
    // 表格行常被同名的长文档或台账挤到第 10 条之外：按「命中实词数 + 是否带数值」重新排序，
    // 让同时包含所问城市/对象与金额的那一行进入前十，判定、生成、落库共用同一批证据。
    ordered = rankByTerms(ordered, questionTokens, question.text());
    // 判定、生成、落库共用同一批证据：三处输入不一致会出现「判定说够、模型却没看到」。
    // 精排开启时可以多给判定器几条候选：否则第 11–24 名的正确证据永远没有机会被 order 提到前面。
    // 关闭精排或 rerankCandidates 未调时，这里等价于只取 evidenceMaxCount 条，行为与改造前一致。
    int judgeLimit = rerankEnabled ? Math.max(evidenceMaxCount, rerankCandidates) : evidenceMaxCount;
    List<EvidenceCandidate> judged = selectEvidence(ordered, judgeLimit);
    String callId = UUID.randomUUID().toString();
    // The template entity is the single source; an unset or disabled template falls through.
    UUID assistantId =
        jdbc.sql(
                """
                SELECT c.assistant_id
                FROM question q JOIN conversation c ON c.id = q.conversation_id
                WHERE q.id = :question
                """)
            .param("question", questionId)
            .query(UUID.class)
            .single();
    String template =
        templates
            .resolve(templateRows.effectiveBody(assistantId).orElse(null), null)
            .template();
    UUID requestedModelId = question.requestedModelId();
    var gateway = requestedModelId == null
        ? modelConfigs.findDefaultConfig()
            .filter(config -> config.enabled() && !config.baseUrl().isBlank() && !config.modelName().isBlank())
            .orElse(null)
        : modelConfigs.findSelectable(requestedModelId).orElse(null);
    if (requestedModelId != null && gateway == null) {
      questions.fail(questionId, "MODEL_UNAVAILABLE");
      conversations.touch(question.conversationId());
      return true;
    }
    AnswerModel adapter = adapterFor(gateway);
    if (gateway != null) {
      log.debug("使用模型配置 {} ({}) 生成回答 question={}",
          gateway.alias(), gateway.protocol(), questionId);
    }
    // 词法门控判断不了"被问对象不存在"；配置了模型时再做一次语义相关性判定。
    RelevanceJudge.Verdict verdict = relevance.judge(
        gateway == null ? null
            : new RelevanceJudge.Model(
                gateway.protocol(), gateway.baseUrl(), gateway.modelName(), gateway.credentialRef()),
        question.text(),
        judged.stream().map(c -> c.validity().name() + "｜" + c.text()).toList());
    if (verdict.inputTokens() != null || verdict.outputTokens() != null) {
      // 判定本身也花 Tokens，单独记一条用量，统计里不吞掉。
      questions.recordUsage(UUID.randomUUID().toString(), questionId, question.userId(),
          verdict.inputTokens(), verdict.outputTokens());
    }
    // 判定模型漏读表格行时，用「实词 + 近邻数字」的确定性规则兜底；
    // 只在有数值共现时放行，无关主题的问题仍会被拒答。
    boolean numericFallback = !verdict.sufficient() && verdict.available()
        && EvidenceSupport.hasNumericSupport(supportCandidates, questionTokens);
    if (!verdict.sufficient() && numericFallback) {
      log.info("判定漏读但证据含数值，按数值共现放行 question={} reason={}",
          questionId, verdict.reason());
    }
    // 精排：判定器在同一行 JSON 里可选给出候选顺序，只调整顺序与前 N 条的选择，
    // 不改变候选集合、不影响权限与有效性判定；关闭开关或解析失败时保持原顺序。
    if (rerankEnabled && !verdict.order().isEmpty()) {
      judged = applyOrder(judged, verdict.order());
      meters.counter("aiqa.rerank.applied").increment();
      log.debug("判定器精排生效 question={} order={}", questionId, verdict.order());
    }
    // 生成、落库、历史屏蔽都只看这批：判定可以多看，交给模型的仍是 evidenceMaxCount 条。
    List<EvidenceCandidate> selected = judged.subList(0, Math.min(evidenceMaxCount, judged.size()));
    if (!verdict.sufficient() && !numericFallback) {
      log.info("相关性判定为无依据 question={} reason={}", questionId, verdict.reason());
      // 判定真正执行过（available）才说明"资料里没有"；不可用是服务问题，文案要区分。
      returnNoEvidence(
          questionId,
          question.conversationId(),
          verdict.available() ? NO_EVIDENCE_TEXT : NO_EVIDENCE_UNAVAILABLE_TEXT);
      return true;
    }
    List<AnswerModel.EvidenceSource> sources =
        selected.stream()
            .map(c -> new AnswerModel.EvidenceSource(
                c.spaceId().toString(), c.publicationId().toString(), c.epoch(),
                c.documentVersionId().toString(), c.documentName(), c.text(),
                c.validity().name()))
            .toList();
    AnswerModel.Rendered rendered;
    try {
      if (adapter instanceof dev.aiqa.answer.GatewayAnswerModel gatewayModel
          && gateway != null) {
        rendered = gatewayModel.ask(
            gateway.baseUrl(), gateway.modelName(), gateway.credentialRef(),
            question.text(), template, sources,
            delta -> streams.delta(questionId, delta));
      } else {
        rendered = adapter.answer(question.text(), template, sources);
        // 本地替身一次性返回整段：同样按增量下发，前端只走一套打字机渲染。
        streams.delta(questionId, rendered.text());
      }
    } catch (RuntimeException ex) {
      questions.fail(questionId, "MODEL_UNAVAILABLE");
      conversations.touch(question.conversationId());
      log.warn("模型网关调用失败 question={}", questionId, ex);
      return true;
    }
    if (!stillCurrent(selected, questionId, question.userId())) {
      questions.fail(questionId, "CONTEXT_CHANGED");
      return true;
    }
    // Usage row first: model_call_evidence references the call.
    questions.recordUsage(
        callId, questionId, question.userId(),
        rendered.inputTokens(), rendered.outputTokens());
    if (rendered.inputTokens() == null && rendered.outputTokens() == null) {
      meters.counter("aiqa.model.usage.unreported").increment();
    }
    // 政策有效性决定段落类型：全失效、待核实、或同一文件名多版本并存时冲突。
    if (rendered.citedEvidenceIndexes().isEmpty()) {
      // 模型没有标注任何引用：引用列表为空、前端提示「未标注来源」，这里记指标便于发现退化。
      meters.counter("aiqa.answer.uncited").increment();
      log.info("回答未标注引用 question={} evidence={}", questionId, selected.size());
    }
    String kind = paragraphKind(selected, rendered.citedEvidenceIndexes());
    UUID paragraphId = questions.insertParagraph(questionId, 0, rendered.text(), kind);
    for (int index = 0; index < selected.size(); index++) {
      EvidenceCandidate candidate = selected.get(index);
      questions.insertEvidence(paragraphId, callId, index, candidate.spaceId(),
          candidate.publicationId(), candidate.epoch(), candidate.documentVersionId(),
           candidate.text(), candidate.sourceLocation());
    }
    for (Integer cited : rendered.citedEvidenceIndexes().stream().distinct().toList()) {
      if (cited >= 0 && cited < selected.size()) {
        EvidenceCandidate candidate = selected.get(cited);
        questions.insertCitation(paragraphId, callId, cited, candidate.documentName());
      }
    }
    questions.succeed(questionId);
    // 首轮回答完成后按问答上下文补全标题；多轮会话与用户显式命名的标题不覆盖。
    conversations.setGeneratedTitle(
        question.conversationId(), ConversationTitles.fromExchange(question.text(), rendered.text()));
    conversations.touch(question.conversationId());
    return true;
  }

  /**
   * 段落类型由证据的有效性分布决定，优先级：冲突 → 全部失效 → 全部待核实 → 普通回答。
   *
   * <p>只有"全部引用证据都过期"才标 EXPIRED。问答同时引用现行版与历史版时，
   * 整段标成失效会让用户以为当前规则已作废；这种情况下按普通回答返回，
   * 由每条引用的有效期各自标注效力。
   *
   * <p>冲突判定依据可核对的事实：同一文件名在同一快照里存在多个版本，且都处于生效状态。
   *
   * <p>模型没有标注引用时按「无引用」判断，不再回退到全部候选证据：回退会让未使用的证据参与
   * 冲突与失效判定，把正常回答误标成 CONFLICT/EXPIRED。
   */
  private String paragraphKind(List<EvidenceCandidate> candidates, List<Integer> cited) {
    List<EvidenceCandidate> used =
        cited.stream()
            .filter(index -> index >= 0 && index < candidates.size())
            .map(candidates::get)
            .toList();
    java.util.Map<String, java.util.Set<Integer>> versionsByName = new java.util.HashMap<>();
    for (EvidenceCandidate candidate : used) {
      if (candidate.validity() == PolicyValidity.State.EFFECTIVE) {
        versionsByName
            .computeIfAbsent(candidate.documentName(), key -> new java.util.HashSet<>())
            .add(candidate.versionNumber());
      }
    }
    boolean conflict = versionsByName.values().stream().anyMatch(versions -> versions.size() > 1);
    if (conflict) {
      return "CONFLICT";
    }
    boolean allExpired =
        !used.isEmpty() && used.stream().allMatch(c -> c.validity() == PolicyValidity.State.EXPIRED);
    if (allExpired) {
      return "EXPIRED";
    }
    boolean allUncertain =
        !used.isEmpty() && used.stream().allMatch(c -> c.validity() == PolicyValidity.State.UNCERTAIN);
    return allUncertain ? "UNCERTAIN" : "ANSWER";
  }

  /** 协议 → 适配器 bean 名；未知协议回退 fake。 */
  private AnswerModel adapterFor(dev.aiqa.settings.ModelConfigRepository.ConfigRow gateway) {
    if (gateway == null) {
      return models.get("fakeAnswerModel");
    }
    String bean = switch (gateway.protocol()) {
      case "openai_compatible" -> "openAiCompatibleAnswerModel";
      case "openai_responses" -> "openAiResponsesAnswerModel";
      case "anthropic" -> "anthropicAnswerModel";
      default -> "fakeAnswerModel";
    };
    AnswerModel adapter = models.get(bean);
    return adapter != null ? adapter : models.get("fakeAnswerModel");
  }

  /** 无依据收尾：写一条不带引用的 NO_EVIDENCE 段落，不产生用量与引用记录。 */
  private void returnNoEvidence(UUID questionId, UUID conversationId) {
    returnNoEvidence(questionId, conversationId, NO_EVIDENCE_TEXT);
  }

  /** 指定文案的无依据收尾：判定不可用时用「暂时无法确认」，区别于「资料中没有」。 */
  private void returnNoEvidence(UUID questionId, UUID conversationId, String text) {
    questions.insertParagraph(questionId, 0, text, "NO_EVIDENCE");
    questions.succeed(questionId);
    conversations.touch(conversationId);
  }

  private boolean stillCurrent(List<EvidenceCandidate> candidates, UUID questionId, UUID userId) {
    for (EvidenceCandidate candidate : candidates) {
      Long matches =
          jdbc.sql(
                  """
                  SELECT count(*) FROM space s
                  JOIN space_publication pub ON pub.id = s.current_publication_id AND pub.space_id = s.id
                  JOIN space_snapshot_document sd
                    ON sd.snapshot_id = pub.snapshot_id AND sd.space_id = s.id
                       AND sd.document_version_id = :doc
                  LEFT JOIN space_member m ON m.space_id = s.id AND m.user_id = :user
                   WHERE s.id = :space AND pub.id = :publication AND pub.epoch = :epoch
                     AND %s
                     AND EXISTS (
                       SELECT 1 FROM question q JOIN conversation conv ON conv.id = q.conversation_id
                       JOIN assistant_space binding ON binding.assistant_id = conv.assistant_id
                       WHERE q.id = :question AND q.user_id = :user AND binding.space_id = s.id
                     )
                  """.formatted(CAN_READ))
              .param("user", userId)
               .param("question", questionId)
               .param("doc", candidate.documentVersionId())
              .param("space", candidate.spaceId())
              .param("publication", candidate.publicationId())
              .param("epoch", candidate.epoch())
              .query(Long.class).single();
      if (matches != 1) {
        return false;
      }
    }
    return true;
  }
}
