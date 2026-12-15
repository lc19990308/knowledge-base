#!/bin/sh
# 离线检索命中评测：编译一次、只读连库跑一遍，不启动后端、不调生成模型。
#
# 设计原则：
#   - 只读：脚本对数据库只发 SELECT，不写任何表；
#   - 复用：词法与混合排序用 backend 编译产物里的项目类，不在脚本里重写打分；
#   - 可回放：固定题卡 + 固定快照，同一份数据跑两次结果应完全一致。
#
# 用法：
#   set -a; . ~/.config/ai-qa/dev.env; set +a
#   scripts/retrieval-eval/run.sh --space "评测基准（合成）20261125" --cases /tmp/cases.json
#   scripts/retrieval-eval/run.sh --lexical-only --cases /tmp/cases.json   # 无嵌入服务时
#   scripts/retrieval-eval/run.sh --json --cases /tmp/cases.json > result.json
#
# 依赖：JDK 17、Maven（离线仓库需已存在 backend 依赖）、本机 PostgreSQL；
#       向量档另需 OpenAI 兼容的 /embeddings 端点（EMBEDDING_URL，默认本机 3437）。

set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
REPO_ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
BUILD_DIR="$SCRIPT_DIR/.build"
BACKEND_CLASSES="$REPO_ROOT/backend/target/classes"
CLASSPATH_FILE="$BUILD_DIR/deps.txt"

# JDK：优先 JAVA_HOME，其次 macOS 自带的 java_home 探测，最后用 PATH 里的 java。
if [ -z "${JAVA_HOME:-}" ] && [ -x /usr/libexec/java_home ]; then
  JAVA_HOME=$(/usr/libexec/java_home -v 17 2>/dev/null || true)
  export JAVA_HOME
fi
JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}java"
JAVAC_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}javac"

mkdir -p "$BUILD_DIR"

# 后端未编译或依赖清单缺失时，先补齐；已经编过就跳过，避免每次等 Maven。
if [ ! -d "$BACKEND_CLASSES" ]; then
  echo "编译后端主代码（首次需要）..." >&2
  (cd "$REPO_ROOT/backend" && mvn -o -q -DskipTests compile)
fi
if [ ! -s "$CLASSPATH_FILE" ]; then
  echo "生成后端依赖清单..." >&2
  (cd "$REPO_ROOT/backend" && mvn -o -q dependency:build-classpath "-Dmdep.outputFile=$CLASSPATH_FILE")
fi

DEPS=$(tr -d '\n' < "$CLASSPATH_FILE")
CP="$BUILD_DIR:$BACKEND_CLASSES:$DEPS"

# 每次都重新编译：单文件编译很快，避免改了源码却跑到旧 class。
"$JAVAC_BIN" -encoding UTF-8 -cp "$BACKEND_CLASSES:$DEPS" -d "$BUILD_DIR" \
  "$SCRIPT_DIR/RetrievalEval.java"
exec "$JAVA_BIN" -cp "$CP" RetrievalEval "$@"
