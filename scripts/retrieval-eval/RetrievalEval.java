import dev.aiqa.answer.HybridRanker;
import dev.aiqa.ingest.ChineseAnalyzer;
import dev.aiqa.search.EmbeddingClient;
import dev.aiqa.search.KeywordSearch;
import java.io.File;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.time.Duration;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.UUID;
import java.util.regex.Pattern;
import tools.jackson.databind.ObjectMapper;
import tools.jackson.databind.node.ArrayNode;
import tools.jackson.databind.node.ObjectNode;

/**
 * 离线检索命中评测（只读，不启动后端、不调生成模型）。
 *
 * <p>为什么不走 E2E：命中评测要回答的是「候选排序对不对」，而 {@code frontend/e2e/quality.mjs}
 * 必须拉起整套前后端与真实模型，测的是「回答对不对」，排一次权重等几分钟。本脚本直接连库，
 * 复现 {@code AnswerService.evidence} 的召回顺序，对固定题卡算 Recall / Hit / MRR。
 *
 * <p>为了不与线上漂移，词法分词、打分 SQL、混合排序、余弦计算全部复用项目自身的类
 * （{@code ChineseAnalyzer}、{@code KeywordSearch}、{@code HybridRanker}、{@code EmbeddingClient}），
 * 本类只负责取数、串流程、出指标。
 *
 * <p>口径声明：脚本不模拟空间授权与助手绑定，作用域就是 {@code --space} 指定的那个空间的
 * 当前发布快照。权限与发布链路由集成测试覆盖，不在本脚本职责内。
 */
public final class RetrievalEval {

  /** 一个可检索文本块：评测的最小单位，附向量（纯词法模式可为 null）。 */
  record Chunk(UUID id, String name, String body, String location, float[] vector) {}

  /** 题卡里的一条标注证据：文号 + 正文锚点 + 可选版本名与位置。 */
  record Requirement(String code, Pattern anchor, Pattern name, Pattern location) {}

  /** 一道题：问题文本 + 它的全部标注证据（无标注的题不参与召回指标）。 */
  /** 一道题：问题文本、所属空间（题卡可逐题指定）与它的全部标注证据。 */
  record Case(String id, String space, String split, String question, String kind,
      List<Requirement> requirements) {}

  /** 一种排序策略在全部题上的逐题排名与汇总指标。 */
  record Scorecard(String mode, List<int[]> positions, int scored) {
    /** Recall 按「标注证据条数」算，不按题数：复合题有两条证据，漏一条就是漏召回。 */
    double recallAt(int topN) {
      int found = 0;
      int total = 0;
      for (int[] position : positions) {
        found += hits(position, topN);
        total += position.length;
      }
      return total == 0 ? 0 : (double) found / total;
    }

    int hitAt(int topN) {
      int found = 0;
      for (int[] position : positions) {
        if (best(position) >= 0 && best(position) < topN) {
          found++;
        }
      }
      return found;
    }

    double mrrAt(int topN) {
      double sum = 0;
      for (int[] position : positions) {
        int best = best(position);
        sum += best >= 0 && best < topN ? 1.0 / (best + 1) : 0;
      }
      return positions.isEmpty() ? 0 : sum / positions.size();
    }
  }

  /** 规则重排的分项权重，与后端 aiqa.retrieval.rerank.* 一一对应。 */
  record TermParams(int term, int numeric, int clause, int version) {
    static final TermParams DEFAULT = new TermParams(2, 1, 0, 0);
  }

  /** 命令行参数；默认值即当前线上配置，便于「不传参数就能复现现状」。 */
  record Options(
      String space, String casesPath, String embeddingUrl, String embeddingModel,
      boolean lexicalOnly, boolean json, int top, int perDocument, int lexicalLimit,
      int vectorTop, double lexicalWeight, double vectorWeight, TermParams termParams,
      String fusion, int rrfK, String split) {

    static Options parse(String[] args) {
      String space = "评测基准（合成）20261125";
      String cases = "";
      String url = System.getenv().getOrDefault("EMBEDDING_URL", "http://127.0.0.1:3437/v1");
      String model = System.getenv().getOrDefault("EMBEDDING_MODEL", "qwen3-embed");
      boolean lexicalOnly = false;
      boolean json = false;
      int top = 24;
      int perDocument = 3;
      int lexicalLimit = 200;
      int vectorTop = 60;
      double lexicalWeight = 0.45;
      double vectorWeight = 0.55;
      TermParams termParams = TermParams.DEFAULT;
      String fusion = "weighted";
      int rrfK = 60;
      String split = "all";
      for (int index = 0; index < args.length; index++) {
        String argument = args[index];
        switch (argument) {
          case "--space" -> space = args[++index];
          case "--cases" -> cases = args[++index];
          case "--embedding-url" -> url = args[++index];
          case "--embedding-model" -> model = args[++index];
          case "--lexical-only" -> lexicalOnly = true;
          case "--json" -> json = true;
          case "--top" -> top = Integer.parseInt(args[++index]);
          case "--per-doc" -> perDocument = Integer.parseInt(args[++index]);
          case "--lexical-limit" -> lexicalLimit = Integer.parseInt(args[++index]);
          case "--vector-top" -> vectorTop = Integer.parseInt(args[++index]);
          case "--rerank-weights" -> {
            String[] parts = args[++index].split(",");
            if (parts.length != 4) {
              throw new IllegalArgumentException("--rerank-weights 需要「实词,数值,条款号,版本号」四个整数，例如 2,1,0,0");
            }
            termParams = new TermParams(
                Integer.parseInt(parts[0].strip()), Integer.parseInt(parts[1].strip()),
                Integer.parseInt(parts[2].strip()), Integer.parseInt(parts[3].strip()));
          }
          case "--fusion" -> fusion = args[++index];
          case "--rrf-k" -> rrfK = Integer.parseInt(args[++index]);
          case "--split" -> split = args[++index];
          case "--weights" -> {
            String[] weights = args[++index].split(",");
            if (weights.length != 2) {
              throw new IllegalArgumentException("--weights 需要「词法,向量」两个数，例如 0.45,0.55");
            }
            lexicalWeight = Double.parseDouble(weights[0]);
            vectorWeight = Double.parseDouble(weights[1]);
          }
          case "--help", "-h" -> {
            printUsage();
            System.exit(0);
          }
          default -> throw new IllegalArgumentException("未知参数：" + argument);
        }
      }
      if (cases.isEmpty()) {
        throw new IllegalArgumentException("缺少 --cases（用 dump-cases.mjs 生成，或直接传 qualityCases 导出文件）");
      }
      return new Options(space, cases, url, model, lexicalOnly, json, top, perDocument,
          lexicalLimit, vectorTop, lexicalWeight, vectorWeight, termParams, fusion, rrfK, split);
    }

    static void printUsage() {
      System.out.println("""
          用法：run.sh [选项]

            --space <名称>          要评测的知识空间（默认 评测基准（合成）20261125）
            --cases <路径>          题卡 JSON，必填，由 dump-cases.mjs 从 quality.mjs 导出
            --embedding-url <URL>   OpenAI 兼容 /embeddings 端点（默认取 EMBEDDING_URL 或本机 3437）
            --embedding-model <名>  嵌入模型名（默认取 EMBEDDING_MODEL 或 qwen3-embed）
            --lexical-only          只跑纯词法，不依赖嵌入服务
            --top <N>               进入证据的候选数（默认 24，同线上 CANDIDATE_LIMIT）
            --per-doc <N>           单份文档最多几块（默认 3，同线上 PER_DOCUMENT_CHUNKS）
            --lexical-limit <N>     词法候选数（默认 200，同线上）
            --vector-top <N>        向量候选数（默认 60，同线上 VECTOR_TOP）
            --weights <词法,向量>   混合权重（默认 0.45,0.55，同线上）
            --rerank-weights <实词,数值,条款号,版本号>
                                    规则重排权重（默认 2,1,0,0，同线上）
            --fusion <weighted|rrf> 混合融合模式（默认 weighted，同线上）
            --rrf-k <N>             RRF 平滑常量（默认 60）
            --split <tune|validation|all>
                                    只跑题卡某个 split（默认 all）
            --json                  输出机器可读 JSON（默认输出人读表格）
            --help                  显示本说明
          """);
    }
  }

  private static final String CHUNK_SQL =
      """
      SELECT c.id, c.body, c.source_location, v.display_filename, c.embedding
      FROM space s
      JOIN space_publication pub ON pub.id = s.current_publication_id AND pub.space_id = s.id
      JOIN space_snapshot_document sd ON sd.snapshot_id = pub.snapshot_id AND sd.space_id = s.id
      JOIN document_version v ON v.id = sd.document_version_id AND v.space_id = s.id
      JOIN document_chunk c ON c.document_version_id = v.id
      WHERE s.id = ?::uuid AND v.parse_state = 'READY'
      ORDER BY v.display_filename, c.ordinal
      """;

  private static final String LEXICAL_SQL =
      """
      SELECT c.id, c.body, c.source_location, v.display_filename,
             ts_rank(c.search_vector, to_tsquery('simple', ?)) AS score
      FROM space s
      JOIN space_publication pub ON pub.id = s.current_publication_id AND pub.space_id = s.id
      JOIN space_snapshot_document sd ON sd.snapshot_id = pub.snapshot_id AND sd.space_id = s.id
      JOIN document_version v ON v.id = sd.document_version_id AND v.space_id = s.id
      JOIN document_chunk c ON c.document_version_id = v.id
      WHERE s.id = ?::uuid AND v.parse_state = 'READY'
        AND c.search_vector @@ to_tsquery('simple', ?)
      ORDER BY score DESC, s.id, v.id, c.ordinal
      LIMIT ?
      """;

  public static void main(String[] args) throws Exception {
    Options options = Options.parse(args);
    String db = System.getenv("DB_URL");
    String user = System.getenv("DB_USER");
    String password = System.getenv("DB_PASSWORD");
    if (db == null || db.isBlank() || user == null || password == null) {
      throw new IllegalStateException("缺少 DB_URL / DB_USER / DB_PASSWORD，先 set -a; . ~/.config/ai-qa/dev.env; set +a");
    }
    ObjectMapper mapper = new ObjectMapper();
    List<Case> cases = loadCases(mapper, options.casesPath(), options.split());
    if (cases.isEmpty()) {
      throw new IllegalStateException("题卡里没有可评测的题（需要 requiredEvidence 非空）");
    }

    ChineseAnalyzer analyzer = new ChineseAnalyzer();
    KeywordSearch keywords = new KeywordSearch(analyzer);
    EmbeddingClient embedder = new EmbeddingClient(
        !options.lexicalOnly(), options.embeddingUrl(), options.embeddingModel(), Duration.ofSeconds(30));

    try (Connection conn = DriverManager.getConnection(db, user, password)) {
      conn.setReadOnly(true);
      boolean needDefault = cases.stream().anyMatch(testCase -> testCase.space().isBlank());
      UUID spaceId = null;
      List<Chunk> chunks = List.of();
      if (needDefault) {
        spaceId = findSpace(conn, options.space());
        chunks = loadChunks(conn, spaceId, !options.lexicalOnly());
        if (chunks.isEmpty()) {
          throw new IllegalStateException("空间「%s」的当前发布快照里没有可检索块".formatted(options.space()));
        }
      }
      boolean embeddingAvailable = !options.lexicalOnly() && embedder.enabled()
          && (needDefault ? chunks.stream().allMatch(chunk -> chunk.vector() != null) : true);

      List<Scorecard> cards = evaluate(conn, options, keywords, embedder, spaceId, chunks, cases,
          embeddingAvailable);
      if (options.json()) {
        System.out.println(toJson(mapper, options, chunks, cases, cards).toPrettyString());
      } else {
        printTable(options, chunks, cases, cards, embeddingAvailable);
      }
    }
  }

  /**
   * 逐题跑四种排序：纯词法、线上混合、现有规则重排、纯向量（有嵌入时）。
   *
   * <p>题卡可以逐题指定空间（多空间评测库）：每道题只在自己的空间里检索，模拟「助手绑定单空间」；
   * 题卡没写 space 的题用 --space 指定的空间。块池按空间名缓存，避免逐题重复查库。
   */
  static List<Scorecard> evaluate(
      Connection conn, Options options, KeywordSearch keywords, EmbeddingClient embedder,
      UUID defaultSpaceId, List<Chunk> defaultChunks, List<Case> cases, boolean embeddingAvailable)
      throws Exception {
    Map<String, List<Chunk>> poolCache = new LinkedHashMap<>();
    Map<String, UUID> spaceIdCache = new LinkedHashMap<>();
    List<int[]> lexicalPositions = new ArrayList<>();
    List<int[]> hybridPositions = new ArrayList<>();
    List<int[]> rulePositions = new ArrayList<>();
    List<int[]> vectorPositions = new ArrayList<>();

    for (Case testCase : cases) {
      UUID spaceId = defaultSpaceId;
      List<Chunk> chunks = defaultChunks;
      if (!testCase.space().isBlank()) {
        spaceId = spaceIdCache.computeIfAbsent(testCase.space(), name -> {
          try {
            return findSpace(conn, name);
          } catch (Exception ex) {
            throw new IllegalStateException("题卡指定的空间不存在：" + name, ex);
          }
        });
        chunks = poolCache.computeIfAbsent(testCase.space(),
            name -> {
              try {
                return loadChunks(conn, spaceIdCache.get(name), embeddingAvailable);
              } catch (Exception ex) {
                throw new IllegalStateException("读取空间块失败：" + name, ex);
              }
            });
      }
      String query = keywords.query(testCase.question());
      List<Chunk> lexical = lexical(conn, spaceId, query, options.lexicalLimit());
      List<Chunk> lexicalTop = diversify(lexical, options.perDocument(), options.top());

      List<Chunk> hybridTop = lexicalTop;
      List<Chunk> ruleTop = ruleRerank(lexicalTop, testCase.question(), keywords, options.termParams());
      List<Chunk> vectorTop = List.of();
      if (embeddingAvailable) {
        float[] queryVector = embedder.embed(testCase.question());
        List<HybridRanker.VectorCandidate<Chunk>> vectors = vectors(chunks, queryVector, options.vectorTop());
        hybridTop = diversify(
            merge(lexical, vectors, queryVector, options), options.perDocument(), options.top());
        ruleTop = ruleRerank(hybridTop, testCase.question(), keywords, options.termParams());
        vectorTop = vectors.stream().map(HybridRanker.VectorCandidate::candidate)
            .limit(options.top()).toList();
      }
      lexicalPositions.add(positions(lexicalTop, testCase.requirements()));
      hybridPositions.add(positions(hybridTop, testCase.requirements()));
      rulePositions.add(positions(ruleTop, testCase.requirements()));
      if (embeddingAvailable) {
        vectorPositions.add(positions(vectorTop, testCase.requirements()));
      }
    }

    List<Scorecard> cards = new ArrayList<>();
    cards.add(new Scorecard("lexical", lexicalPositions, cases.size()));
    if (embeddingAvailable) {
      cards.add(new Scorecard("hybrid", hybridPositions, cases.size()));
      cards.add(new Scorecard("rule", rulePositions, cases.size()));
      cards.add(new Scorecard("vector", vectorPositions, cases.size()));
    }
    return cards;
  }

  /**
   * 读题卡；requiredEvidence 为空的题（无答案题）不参与召回指标，直接跳过。
   *
   * <p>兼容两种形状：`dump-cases.mjs` 的包装对象（`{source,total,scored,cases}`）与直接导出的
   * 题卡数组。前者带元信息便于核对来源，后者便于手工拼一个临时子集做定向排查。
   */
  static List<Case> loadCases(ObjectMapper mapper, String path, String splitFilter) {
    var root = mapper.readTree(new File(path));
    var nodes = root.isArray() ? root : root.path("cases");
    if (!nodes.isArray()) {
      throw new IllegalStateException("题卡格式不对：需要数组，或带 cases 数组的对象（" + path + "）");
    }
    List<Case> cases = new ArrayList<>();
    for (var node : nodes) {
      List<Requirement> requirements = new ArrayList<>();
      for (var req : node.path("requiredEvidence")) {
        requirements.add(new Requirement(
            req.path("code").asString(""),
            req.path("anchor").isNull() ? null : Pattern.compile(req.path("anchor").asString()),
            req.path("name").isNull() ? null : Pattern.compile(req.path("name").asString()),
            req.path("location").isNull() ? null : Pattern.compile(req.path("location").asString())));
      }
      if (requirements.isEmpty()) {
        continue;
      }
      String splitValue = node.path("split").asString("");
      if (!"all".equals(splitFilter) && !splitValue.isBlank() && !splitFilter.equals(splitValue)) {
        continue;
      }
      cases.add(new Case(node.path("id").asString(), node.path("space").asString(""), splitValue,
          node.path("question").asString(), node.path("kind").asString(), requirements));
    }
    return cases;
  }

  static UUID findSpace(Connection conn, String name) throws Exception {
    try (PreparedStatement ps = conn.prepareStatement("SELECT id FROM space WHERE name = ?")) {
      ps.setString(1, name);
      try (ResultSet rs = ps.executeQuery()) {
        if (!rs.next()) {
          throw new IllegalStateException("找不到空间：" + name);
        }
        UUID id = UUID.fromString(rs.getString(1));
        if (rs.next()) {
          throw new IllegalStateException("存在重名空间，请先改名或改用空间 ID：" + name);
        }
        return id;
      }
    }
  }

  static List<Chunk> loadChunks(Connection conn, UUID spaceId, boolean withVectors) throws Exception {
    List<Chunk> chunks = new ArrayList<>();
    try (PreparedStatement ps = conn.prepareStatement(CHUNK_SQL)) {
      ps.setString(1, spaceId.toString());
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          chunks.add(new Chunk(UUID.fromString(rs.getString("id")),
              rs.getString("display_filename"), rs.getString("body"), rs.getString("source_location"),
              withVectors ? readVector(rs) : null));
        }
      }
    }
    return chunks;
  }

  static float[] readVector(ResultSet rs) {
    try {
      Object raw = rs.getArray("embedding") == null ? null : rs.getArray("embedding").getArray();
      if (!(raw instanceof Object[] items)) {
        return null;
      }
      float[] vector = new float[items.length];
      for (int index = 0; index < items.length; index++) {
        vector[index] = ((Number) items[index]).floatValue();
      }
      return vector;
    } catch (Exception ex) {
      return null;
    }
  }

  static List<Chunk> lexical(Connection conn, UUID spaceId, String query, int limit) {
    if (query == null || query.isEmpty()) {
      return List.of();
    }
    List<Chunk> chunks = new ArrayList<>();
    try (PreparedStatement ps = conn.prepareStatement(LEXICAL_SQL)) {
      ps.setString(1, query);
      ps.setString(2, spaceId.toString());
      ps.setString(3, query);
      ps.setInt(4, limit);
      try (ResultSet rs = ps.executeQuery()) {
        while (rs.next()) {
          chunks.add(new Chunk(UUID.fromString(rs.getString("id")),
              rs.getString("display_filename"), rs.getString("body"), rs.getString("source_location"),
              null));
        }
      }
    } catch (Exception ex) {
      throw new IllegalStateException("词法查询失败：" + ex.getMessage(), ex);
    }
    return chunks;
  }

  /** 向量候选：与线上 ann 模式一致，按余弦取最近 N 条；维度不一致的块跳过。 */
  static List<HybridRanker.VectorCandidate<Chunk>> vectors(List<Chunk> chunks, float[] queryVector, int top) {
    if (queryVector == null) {
      return List.of();
    }
    List<HybridRanker.VectorCandidate<Chunk>> candidates = new ArrayList<>();
    for (Chunk chunk : chunks) {
      if (chunk.vector() != null && chunk.vector().length == queryVector.length) {
        candidates.add(new HybridRanker.VectorCandidate<>(chunk, chunk.vector()));
      }
    }
    candidates.sort(Comparator.comparingDouble(
        (HybridRanker.VectorCandidate<Chunk> candidate) ->
            -EmbeddingClient.cosine(queryVector, candidate.embedding())));
    return candidates.size() > top ? candidates.subList(0, top) : candidates;
  }


  /**
   * 混合排序入口。
   *
   * <p>默认权重（0.45/0.55）直接委托给线上的 {@link HybridRanker#merge}，保证脚本与线上逐字节一致；
   * 传了别的权重才走 {@link #mergeWithWeights}——那里的公式与线上同构，只是把写死的常量变成参数，
   * 用于扫参。线上默认权重仍然写在 {@code HybridRanker} 里，P1 才会把它做成配置。
   */
  static List<Chunk> merge(
      List<Chunk> lexical, List<HybridRanker.VectorCandidate<Chunk>> vectors,
      float[] queryVector, Options options) {
    // 权重、融合模式都委托线上 HybridRanker：脚本只负责取数与算指标，不复制打分逻辑。
    // 这样默认加权与 RRF 两条路径的排序与线上逐字节一致。
    HybridRanker.Weights weights = isDefaultWeights(options)
        ? HybridRanker.Weights.DEFAULT
        : new HybridRanker.Weights(
            options.lexicalWeight(), options.vectorWeight(), VECTOR_FLOOR_RATIO);
    HybridRanker.Fusion fusion = "rrf".equalsIgnoreCase(options.fusion())
        ? HybridRanker.Fusion.RRF : HybridRanker.Fusion.WEIGHTED;
    return HybridRanker.merge(lexical, vectors, queryVector, options.top(), Chunk::id,
        weights, fusion, options.rrfK());
  }

  static boolean isDefaultWeights(Options options) {
    return Math.abs(options.lexicalWeight() - 0.45) < 1e-9
        && Math.abs(options.vectorWeight() - 0.55) < 1e-9;
  }

  /** 线上 HybridRanker 的纯向量下限比例，扫参时保持一致，避免与线上语义分叉。 */
  static final double VECTOR_FLOOR_RATIO = 0.75;

  /**
   * 与 {@link HybridRanker#merge} 同构的权重可调版本：词法分按序线性衰减、向量分按本次最高分归一化、
   * 纯向量候选要求相似度达到最高分的 {@code floor} 才允许进入。
   */
  static List<Chunk> mergeWithWeights(
      List<Chunk> lexical, List<HybridRanker.VectorCandidate<Chunk>> vectors, float[] query,
      int limit, double lexicalWeight, double vectorWeight, double floor) {
    if (lexical.isEmpty() && vectors.isEmpty()) {
      return List.of();
    }
    Map<UUID, Double> lexicalScore = new LinkedHashMap<>();
    for (int index = 0; index < lexical.size(); index++) {
      lexicalScore.put(lexical.get(index).id(),
          lexical.size() == 1 ? 1 : 1 - (double) index / (lexical.size() - 1));
    }
    Map<UUID, Double> cosine = new LinkedHashMap<>();
    double best = 0;
    for (HybridRanker.VectorCandidate<Chunk> vector : vectors) {
      double similarity = EmbeddingClient.cosine(query, vector.embedding());
      cosine.put(vector.candidate().id(), similarity);
      best = Math.max(best, similarity);
    }
    Map<UUID, Chunk> ordered = new LinkedHashMap<>();
    Map<UUID, Double> score = new LinkedHashMap<>();
    for (Chunk chunk : lexical) {
      double lexicalPart = lexicalScore.getOrDefault(chunk.id(), 0.0);
      double vectorPart = best > 0 ? Math.max(0, cosine.getOrDefault(chunk.id(), 0.0)) / best : 0;
      ordered.put(chunk.id(), chunk);
      score.put(chunk.id(), lexicalWeight * lexicalPart + vectorWeight * vectorPart);
    }
    for (HybridRanker.VectorCandidate<Chunk> vector : vectors) {
      UUID key = vector.candidate().id();
      if (ordered.containsKey(key)) {
        continue;
      }
      double similarity = best > 0 ? Math.max(0, cosine.getOrDefault(key, 0.0)) / best : 0;
      if (similarity < floor) {
        continue;
      }
      ordered.put(key, vector.candidate());
      score.put(key, vectorWeight * similarity);
    }
    return ordered.values().stream()
        .sorted(Comparator.comparingDouble((Chunk chunk) -> -score.get(chunk.id())))
        .limit(limit)
        .toList();
  }

  /** 与线上 diversify 一致：单份文档最多 perDocument 块，保持原顺序。 */
  static List<Chunk> diversify(List<Chunk> candidates, int perDocument, int limit) {
    Map<String, Integer> used = new LinkedHashMap<>();
    List<Chunk> picked = new ArrayList<>();
    for (Chunk candidate : candidates) {
      int count = used.getOrDefault(candidate.name(), 0);
      if (count >= perDocument) {
        continue;
      }
      used.put(candidate.name(), count + 1);
      picked.add(candidate);
      if (picked.size() >= limit) {
        break;
      }
    }
    return picked;
  }

  /**
   * 复现 AnswerService 里 S1 落地的确定性重排：命中实词数 ×2 + 是否带数值，降序稳定排序。
   * 它只改顺序，不增减候选，便于单独观察它对 MRR 的影响。
   */
  static List<Chunk> ruleRerank(
      List<Chunk> ordered, String question, KeywordSearch keywords, TermParams weights) {
    List<String> tokens = keywords.tokens(question);
    List<String> terms = dev.aiqa.answer.EvidenceSupport.contentTerms(tokens);
    java.util.Set<String> clauses = dev.aiqa.answer.EvidenceSupport.clausesOf(question);
    java.util.Set<String> versions = dev.aiqa.answer.EvidenceSupport.versionsOf(question);
    return ordered.stream()
        .sorted(Comparator.comparingInt(
            (Chunk chunk) -> -rankScore(chunk, tokens, terms, clauses, versions, weights)))
        .toList();
  }

  /**
   * 与 AnswerService.rankByTerms 同构的打分：命中实词、数值共现、命中条款号、命中版本号。
   * 数值判定复用 EvidenceSupport.hasNumericSupport，避免脚本与线上口径分叉。
   */
  static int rankScore(
      Chunk chunk, List<String> tokens, List<String> terms,
      java.util.Set<String> clauses, java.util.Set<String> versions, TermParams weights) {
    String text = chunk.body() == null ? "" : chunk.body();
    int hits = 0;
    for (String term : terms) {
      if (text.contains(term)) {
        hits++;
      }
    }
    boolean numeric = dev.aiqa.answer.EvidenceSupport.hasNumericSupport(
        List.of(new dev.aiqa.answer.EvidenceSupport.Candidate(chunk.name(), text)), tokens);
    int score = hits * weights.term() + (numeric ? weights.numeric() : 0);
    if (!clauses.isEmpty() && weights.clause() != 0) {
      for (String clause : clauses) {
        if (text.contains(clause)) {
          score += weights.clause();
          break;
        }
      }
    }
    if (!versions.isEmpty() && weights.version() != 0) {
      String name = chunk.name() == null ? "" : chunk.name();
      for (String version : versions) {
        if (name.contains("v" + version) || name.contains("V" + version)) {
          score += weights.version();
          break;
        }
      }
    }
    return score;
  }

  /** 与 quality.mjs 的 sourceMatchesRequirement 对齐：文号 → 版本名 → 位置 → 正文锚点。 */
  static boolean matches(Chunk chunk, Requirement requirement) {
    if (!chunk.name().contains(requirement.code())) {
      return false;
    }
    if (requirement.name() != null && !requirement.name().matcher(chunk.name()).find()) {
      return false;
    }
    String location = Optional.ofNullable(chunk.location()).orElse("");
    if (requirement.location() != null && !requirement.location().matcher(location).find()) {
      return false;
    }
    String body = Optional.ofNullable(chunk.body()).orElse("");
    return requirement.anchor() == null
        || requirement.anchor().matcher(body).find()
        || requirement.anchor().matcher(location).find();
  }

  static int[] positions(List<Chunk> ranked, List<Requirement> requirements) {
    int[] out = new int[requirements.size()];
    for (int index = 0; index < requirements.size(); index++) {
      out[index] = -1;
      for (int position = 0; position < ranked.size(); position++) {
        if (matches(ranked.get(position), requirements.get(index))) {
          out[index] = position;
          break;
        }
      }
    }
    return out;
  }

  static int best(int[] positions) {
    int best = -1;
    for (int position : positions) {
      if (position >= 0 && (best < 0 || position < best)) {
        best = position;
      }
    }
    return best;
  }

  static int hits(int[] positions, int topN) {
    int found = 0;
    for (int position : positions) {
      if (position >= 0 && position < topN) {
        found++;
      }
    }
    return found;
  }

  static void printTable(
      Options options, List<Chunk> chunks, List<Case> cases, List<Scorecard> cards,
      boolean embeddingAvailable) {
    long spaces = cases.stream().map(Case::space).filter(name -> !name.isBlank()).distinct().count();
    String scope = spaces > 0 ? "题卡内 " + spaces + " 个空间" : options.space();
    System.out.printf("范围=%s  默认空间块数=%d  题数=%d  候选=%d  融合=%s  权重=%.2f/%.2f%n",
        scope, chunks.size(), cases.size(), options.top(), options.fusion(),
        options.lexicalWeight(), options.vectorWeight());
    if (!isDefaultWeights(options)) {
      System.out.printf("注意：权重 %.2f/%.2f 由脚本内同构实现计算（线上仍是写死的 0.45/0.55，P1 才配置化）%n",
          options.lexicalWeight(), options.vectorWeight());
    }
    if (options.lexicalOnly()) {
      System.out.println("已指定 --lexical-only：只跑纯词法基线，不接触嵌入服务");
    } else if (!embeddingAvailable) {
      System.out.println("嵌入服务不可用或块缺向量：已回退纯词法基线，向量与混合档不可用");
    }
    System.out.println();
    System.out.printf("%-8s %8s %8s %8s %8s %8s%n", "排序", "Recall@20", "Hit@1", "Hit@3", "Hit@5", "MRR@10");
    for (Scorecard card : cards) {
      System.out.printf("%-8s %8.3f %6d/%d %6d/%d %6d/%d %8.3f%n",
          card.mode(), card.recallAt(20), card.hitAt(1), card.scored(),
          card.hitAt(3), card.scored(), card.hitAt(5), card.scored(), card.mrrAt(10));
    }
  }

  static ObjectNode toJson(
      ObjectMapper mapper, Options options, List<Chunk> chunks, List<Case> cases,
      List<Scorecard> cards) {
    ObjectNode root = mapper.createObjectNode();
    long scopedSpaces = cases.stream().map(Case::space).filter(name -> !name.isBlank()).distinct().count();
    root.put("space", scopedSpaces > 0 ? "cases-scoped" : options.space());
    root.put("blocks", chunks.size());
    root.put("spaces", scopedSpaces);
    root.put("cases", cases.size());
    ObjectNode params = root.putObject("params");
    params.put("top", options.top());
    params.put("perDocument", options.perDocument());
    params.put("lexicalLimit", options.lexicalLimit());
    params.put("vectorTop", options.vectorTop());
    params.put("lexicalWeight", options.lexicalWeight());
    params.put("vectorWeight", options.vectorWeight());
    params.put("weightsImpl", "hybrid-ranker");
    params.put("fusion", options.fusion());
    params.put("rrfK", options.rrfK());
    params.put("split", options.split());
    ObjectNode rerank = params.putObject("rerankWeights");
    rerank.put("term", options.termParams().term());
    rerank.put("numeric", options.termParams().numeric());
    rerank.put("clause", options.termParams().clause());
    rerank.put("version", options.termParams().version());
    ObjectNode modes = root.putObject("modes");
    for (Scorecard card : cards) {
      ObjectNode mode = modes.putObject(card.mode());
      mode.put("recallAt20", round(card.recallAt(20)));
      mode.put("hitAt1", card.hitAt(1));
      mode.put("hitAt3", card.hitAt(3));
      mode.put("hitAt5", card.hitAt(5));
      mode.put("mrrAt10", round(card.mrrAt(10)));
      mode.put("scored", card.scored());
      ArrayNode perCase = mode.putArray("positions");
      for (int index = 0; index < card.positions().size(); index++) {
        ObjectNode item = perCase.addObject();
        item.put("case", cases.get(index).id());
        ArrayNode ranks = item.putArray("ranks");
        for (int rank : card.positions().get(index)) {
          // 未进入候选记 0，避免 JSON 里出现负数的歧义。
          ranks.add(Math.max(rank + 1, 0));
        }
      }
    }
    return root;
  }

  static double round(double value) {
    return Math.round(value * 1000.0) / 1000.0;
  }

  /** 便于外部脚本按语言无关的方式取指标值。 */
  static String formatPercent(double value) {
    return String.format(Locale.ROOT, "%.1f%%", value * 100);
  }
}
