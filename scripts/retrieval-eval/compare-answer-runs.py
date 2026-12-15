#!/usr/bin/env python3
"""对比两轮真实问答评测答案，复现「证据顺序」指标与显著性结论。

为什么需要它：run-answer-eval.mjs 只负责把题问完并记录 questionId；真正发给模型的
证据顺序落在数据库 model_call_evidence（按 ordinal 保存，由 AnswerService 写入）。
本脚本把「数据库里的实际证据顺序」与题卡锚点对齐，计算 Hit@K、MRR@10，并对两轮
配对结果做 McNemar 精确检验和 MRR 差值的 bootstrap 置信区间。

数据来源：
- --baseline / --candidate：run-answer-eval.mjs 输出的 JSONL（每行 caseId、questionId、status 等）；
- --cases：gen-corpus.py 的 cases.json（含 cases 节点或直接数组），或 dump-cases.mjs 的导出；
- Postgres：默认读 --schema（eval2）下的 model_call_evidence / model_call_usage，
  通过 psql 子进程查询，不引入 Python 数据库驱动。

用法：
    python3 scripts/retrieval-eval/compare-answer-runs.py \\
      --cases /tmp/corpus/cases.json \\
      --baseline /tmp/order-eval/rerank.jsonl \\
      --candidate /tmp/order-eval/candidates24.jsonl

常用参数：
    --cases PATH          题卡 JSON（必填）
    --baseline PATH       baseline 跑批结果 JSONL（必填）
    --candidate PATH      实验组跑批结果 JSONL（必填）
    --schema NAME         数据库 schema，默认 eval2
    --db-url URL          数据库连接串，默认环境变量 DB_URL；支持 jdbc:postgresql://...
    --db-user USER        数据库用户，默认环境变量 DB_USER（或连接串中的用户名）
    --db-password PASS    数据库密码，默认环境变量 DB_PASSWORD（或连接串中的密码）
    --split SPLIT         按题卡 split 过滤：tune / validation / all，默认 all
                          题卡没有 split 字段时只有 all 会纳入该题
    --bootstrap N         bootstrap 重采样次数，默认 2000
    --seed N              随机种子，默认 42（保证置信区间可复现）

输出：指标对比表（Hit@1/3/5/10、MRR@10、变化、McNemar 精确二项检验 p 值）
以及 MRR 差值的 bootstrap 95% 置信区间。psql 默认在 /opt/homebrew/bin 查找，
找不到时会把该目录拼进 PATH 再找一次。
"""

import argparse
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import unicodedata
import urllib.parse
from collections import defaultdict

# 题卡锚点匹配、指标阈值等一次性算法参数，集中放常量便于核对。
HIT_CUTOFFS = (1, 3, 5, 10)
MRR_CUTOFF = 10
PSQL_EXTRA_PATH = ("/opt/homebrew/bin", "/usr/local/bin")

# model_call_usage.question_id 是 UUID 类型，查询前先校验，避免把非法值拼进 SQL。
UUID_PATTERN = re.compile(
    r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
)


def display_width(text):
    """按终端显示宽度计算字符串宽度：中文等全角字符占两列，用于对齐表格。"""
    return sum(
        2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
        for char in text
    )


def pad(text, width, align="left"):
    """把字符串补齐到指定显示宽度，保证含中文的表格列能对齐。"""
    padding = " " * max(0, width - display_width(text))
    return padding + text if align == "right" else text + padding


def render_table(headers, rows):
    """渲染二维文本表格，列宽按显示宽度自适应。"""
    widths = [
        max(display_width(row[index]) for row in [headers, *rows])
        for index in range(len(headers))
    ]
    lines = []
    for index, row in enumerate([headers, *rows]):
        cells = [
            pad(cell, widths[column], align="right" if column > 0 else "left")
            for column, cell in enumerate(row)
        ]
        lines.append("  ".join(cells).rstrip())
        if index == 0:
            lines.append("  ".join("-" * width for width in widths))
    return "\n".join(lines)


def load_cases(path):
    """读题卡 JSON，兼容 gen-corpus.py 的 {cases:[...]} 与 dump-cases.mjs 的数组。"""
    with open(path, encoding="utf-8") as handle:
        payload = json.load(handle)
    if isinstance(payload, dict):
        cases = payload.get("cases", [])
    elif isinstance(payload, list):
        cases = payload
    else:
        raise SystemExit("题卡格式不支持：需要数组或含 cases 字段的对象")
    if not isinstance(cases, list):
        raise SystemExit("题卡 cases 字段不是数组")
    return cases


def load_runs(path):
    """读 run-answer-eval 输出的 JSONL，按 caseId 建索引；空行与非 JSON 行跳过。"""
    runs = {}
    with open(path, encoding="utf-8") as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue
            case_id = item.get("caseId")
            if case_id:
                runs[case_id] = item
    return runs


def split_matches(case, split):
    """判断题卡是否属于目标 split；题卡没有 split 时只有 all 会纳入。"""
    if split == "all":
        return True
    value = case.get("split")
    if isinstance(value, (list, tuple, set)):
        return split in value
    return value == split


def find_psql():
    """定位 psql，优先 /opt/homebrew/bin（本机安装位置），避免依赖当前 PATH。"""
    search_path = os.pathsep.join(
        [*PSQL_EXTRA_PATH, os.environ.get("PATH", "")]
    )
    psql = shutil.which("psql", path=search_path)
    if psql:
        return psql
    raise SystemExit(
        "找不到 psql。请安装 PostgreSQL 客户端，或把 psql 所在目录加入 PATH"
    )


def parse_db_url(db_url):
    """把 --db-url 拆成 psql 需要的 host/port/dbname；兼容 jdbc: 前缀。"""
    raw = db_url.strip()
    if raw.startswith("jdbc:"):
        raw = raw[len("jdbc:"):]
    parsed = urllib.parse.urlsplit(raw)
    if parsed.scheme not in ("postgresql", "postgres"):
        raise SystemExit(
            "数据库连接串格式不支持：需要 postgresql://... 或 jdbc:postgresql://..."
        )
    try:
        port = parsed.port or 5432
    except ValueError as error:
        raise SystemExit(f"数据库连接串端口非法：{error}")
    database = urllib.parse.unquote(parsed.path.lstrip("/"))
    if not database:
        raise SystemExit("数据库连接串缺少数据库名，例如 postgresql://host:5432/ai_qa_dev")
    return {
        "host": parsed.hostname or "127.0.0.1",
        "port": port,
        "database": database,
        "user": urllib.parse.unquote(parsed.username) if parsed.username else None,
        "password": urllib.parse.unquote(parsed.password) if parsed.password else None,
    }


def resolve_connection(args):
    """确定数据库连接参数：命令行优先，其次连接串，最后环境变量。"""
    db_url = args.db_url or os.environ.get("DB_URL")
    if not db_url:
        raise SystemExit("缺少数据库连接串：请传 --db-url 或设置环境变量 DB_URL")
    parsed = parse_db_url(db_url)
    user = (
        args.db_user
        or parsed["user"]
        or os.environ.get("DB_USER")
    )
    password = (
        args.db_password
        or parsed["password"]
        or os.environ.get("DB_PASSWORD")
    )
    return {
        "host": parsed["host"],
        "port": parsed["port"],
        "database": parsed["database"],
        "user": user,
        "password": password,
    }


def query_evidence_rows(question_ids, schema, connection):
    """用 psql 查回 evidence 行（JSON 每行一条），避免引入 psycopg2 等驱动依赖。"""
    if not question_ids:
        return []
    # 域名或 schema 只允许合法标识符，防止拼接出额外 SQL 语句。
    if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", schema):
        raise SystemExit(f"schema 名称非法：{schema}")
    valid_ids = sorted(
        {qid for qid in question_ids if isinstance(qid, str) and UUID_PATTERN.match(qid)}
    )
    invalid_count = len({qid for qid in question_ids if qid}) - len(valid_ids)
    if invalid_count:
        print(f"警告：忽略 {invalid_count} 个非法 questionId（不是 UUID）", file=sys.stderr)
    if not valid_ids:
        return []
    literals = ",".join("'%s'" % qid for qid in valid_ids)
    sql = (
        "SELECT json_build_object("
        "'questionId', u.question_id::text, "
        "'callId', e.call_id, "
        "'ordinal', e.ordinal, "
        "'excerpt', e.evidence_excerpt, "
        "'receivedAt', to_char(u.received_at AT TIME ZONE 'UTC', "
        "'YYYY-MM-DD\"T\"HH24:MI:SS.US')"
        ") "
        f"FROM {schema}.model_call_evidence e "
        f"JOIN {schema}.model_call_usage u ON u.call_id = e.call_id "
        f"WHERE u.question_id IN ({literals}) "
        "ORDER BY u.question_id, u.received_at, e.ordinal"
    )
    psql = find_psql()
    command = [
        psql,
        "-X",
        "-v",
        "ON_ERROR_STOP=1",
        "-h",
        connection["host"],
        "-p",
        str(connection["port"]),
        "-d",
        connection["database"],
        "-At",
        "-c",
        sql,
    ]
    if connection["user"]:
        command.extend(["-U", connection["user"]])
    environment = os.environ.copy()
    environment["PATH"] = os.pathsep.join(
        [*PSQL_EXTRA_PATH, environment.get("PATH", "")]
    )
    environment["PGCLIENTENCODING"] = "UTF8"
    environment["PGCONNECT_TIMEOUT"] = "10"
    if connection["password"]:
        environment["PGPASSWORD"] = connection["password"]
    else:
        environment.pop("PGPASSWORD", None)
    completed = subprocess.run(
        command,
        capture_output=True,
        text=True,
        encoding="utf-8",
        env=environment,
        stdin=subprocess.DEVNULL,
    )
    if completed.returncode != 0:
        raise SystemExit("psql 查询失败：" + completed.stderr.strip()[:500])
    rows = []
    for line in completed.stdout.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except json.JSONDecodeError:
            raise SystemExit(f"psql 返回了无法解析的行：{line[:200]}")
    return rows


def evidence_map(rows):
    """按 questionId 归并证据：同一问题多次调用时取证据最全的一次（并列取最新）。"""
    grouped = defaultdict(lambda: defaultdict(list))
    latest = {}
    for row in rows:
        question_id = row.get("questionId")
        call_id = row.get("callId")
        if not question_id or call_id is None:
            continue
        ordinal = int(row.get("ordinal", 0))
        excerpt = row.get("excerpt")
        grouped[question_id][call_id].append(
            (ordinal, excerpt if isinstance(excerpt, str) else "")
        )
        latest[(question_id, call_id)] = row.get("receivedAt") or ""
    result = {}
    for question_id, calls in grouped.items():
        # 重试可能只留下部分证据，所以取证据条数最多的那次调用。
        best_call = max(
            calls,
            key=lambda call_id: (
                len(calls[call_id]),
                latest.get((question_id, call_id), ""),
            ),
        )
        result[question_id] = [
            text for _, text in sorted(calls[best_call], key=lambda item: item[0])
        ]
    return result


def rank_of(texts, requirement):
    """正确证据在证据列表里的位置（1 起）；未出现或没有 anchor 返回 None。"""
    anchor = requirement.get("anchor")
    if not anchor:
        return None
    try:
        pattern = re.compile(anchor)
    except re.error as error:
        raise SystemExit(f"题卡 anchor 不是合法正则：{anchor}（{error}）")
    for index, text in enumerate(texts, start=1):
        if pattern.search(text):
            return index
    return None


def best_rank(case, evidences, run):
    """一道题所有 requiredEvidence 中最靠前的命中名次，未命中返回 None。"""
    question_id = run.get("questionId")
    texts = evidences.get(question_id, []) if question_id else []
    ranks = []
    for requirement in case.get("requiredEvidence") or []:
        rank = rank_of(texts, requirement)
        if rank is not None:
            ranks.append(rank)
    return min(ranks) if ranks else None


def reciprocal_rank(rank, cutoff=MRR_CUTOFF):
    """MRR@10 的单题贡献：名次在 cutoff 内取倒数，否则记 0。"""
    if rank is None or rank > cutoff:
        return 0.0
    return 1.0 / rank


def is_hit(rank, cutoff):
    """名次不超过 cutoff 即命中。"""
    return rank is not None and rank <= cutoff


def exact_mcnemar(n01, n10):
    """配对 McNemar 精确二项检验（双侧），n01/n10 为两个方向的 Discordant 对数。"""
    total = n01 + n10
    if total == 0:
        return 1.0
    tail = sum(math.comb(total, i) for i in range(0, min(n01, n10) + 1)) / (2**total)
    return min(1.0, 2 * tail)


def bootstrap_ci(differences, iterations, seed):
    """对逐题 MRR 差值做配对 bootstrap，返回 95% 分位置信区间。"""
    if not differences:
        return 0.0, 0.0
    if iterations <= 0:
        return 0.0, 0.0
    rng = random.Random(seed)
    count = len(differences)
    estimates = []
    for _ in range(iterations):
        sampled = rng.choices(differences, k=count)
        estimates.append(sum(sampled) / count)
    estimates.sort()

    def quantile(probability):
        index = int(round(probability * (len(estimates) - 1)))
        return estimates[index]

    return quantile(0.025), quantile(0.975)


def paired_rows(cases, baseline_runs, candidate_runs, split, evidences):
    """筛出两轮都跑过且有标注的题，返回每题的 baseline/candidate 最佳名次。"""
    rows = []
    for case in cases:
        case_id = case.get("id")
        if not case_id or not case.get("requiredEvidence"):
            continue
        if not split_matches(case, split):
            continue
        baseline_run = baseline_runs.get(case_id)
        candidate_run = candidate_runs.get(case_id)
        if baseline_run is None or candidate_run is None:
            continue
        rows.append(
            {
                "caseId": case_id,
                "baseline": best_rank(case, evidences, baseline_run),
                "candidate": best_rank(case, evidences, candidate_run),
            }
        )
    return rows


def build_metric_rows(rows):
    """计算 Hit 与 MRR 指标，并为每个 Hit 阈值算配对 McNemar p 值。"""
    total = len(rows)
    metric_rows = []
    if total == 0:
        return total, metric_rows, {}
    summary = {}
    for cutoff in HIT_CUTOFFS:
        baseline_hits = sum(1 for row in rows if is_hit(row["baseline"], cutoff))
        candidate_hits = sum(1 for row in rows if is_hit(row["candidate"], cutoff))
        n01 = sum(
            1
            for row in rows
            if not is_hit(row["baseline"], cutoff) and is_hit(row["candidate"], cutoff)
        )
        n10 = sum(
            1
            for row in rows
            if is_hit(row["baseline"], cutoff) and not is_hit(row["candidate"], cutoff)
        )
        p_value = exact_mcnemar(n01, n10)
        summary[cutoff] = {
            "baselineHits": baseline_hits,
            "candidateHits": candidate_hits,
            "n01": n01,
            "n10": n10,
            "p": p_value,
        }
        metric_rows.append(
            [
                f"Hit@{cutoff}",
                f"{baseline_hits}/{total} ({baseline_hits / total * 100:.1f}%)",
                f"{candidate_hits}/{total} ({candidate_hits / total * 100:.1f}%)",
                f"{candidate_hits - baseline_hits:+d}",
                f"{p_value:.4f}",
            ]
        )
    baseline_mrr = sum(reciprocal_rank(row["baseline"]) for row in rows) / total
    candidate_mrr = sum(reciprocal_rank(row["candidate"]) for row in rows) / total
    metric_rows.append(
        [
            "MRR@10",
            f"{baseline_mrr:.3f}",
            f"{candidate_mrr:.3f}",
            f"{candidate_mrr - baseline_mrr:+.3f}",
            "—",
        ]
    )
    summary["mrr"] = {
        "baseline": baseline_mrr,
        "candidate": candidate_mrr,
        "difference": candidate_mrr - baseline_mrr,
    }
    return total, metric_rows, summary


def main():
    """命令行入口：解析参数、读数据、算指标并打印对比表与显著性。"""
    parser = argparse.ArgumentParser(
        description="对比两轮真实问答评测的 Hit@K、MRR@10 与配对显著性"
    )
    parser.add_argument("--cases", required=True, help="题卡 JSON 路径")
    parser.add_argument("--baseline", required=True, help="baseline 跑批结果 JSONL")
    parser.add_argument("--candidate", required=True, help="实验组跑批结果 JSONL")
    parser.add_argument("--schema", default="eval2", help="数据库 schema，默认 eval2")
    parser.add_argument("--db-url", default=None, help="数据库连接串，默认取 DB_URL")
    parser.add_argument("--db-user", default=None, help="数据库用户，默认取 DB_USER")
    parser.add_argument(
        "--db-password", default=None, help="数据库密码，默认取 DB_PASSWORD"
    )
    parser.add_argument(
        "--split",
        choices=("tune", "validation", "all"),
        default="all",
        help="按题卡 split 过滤，默认 all",
    )
    parser.add_argument(
        "--bootstrap", type=int, default=2000, help="bootstrap 次数，默认 2000"
    )
    parser.add_argument("--seed", type=int, default=42, help="bootstrap 随机种子，默认 42")
    args = parser.parse_args()
    if args.bootstrap < 0:
        raise SystemExit("--bootstrap 不能为负数")

    cases = load_cases(args.cases)
    baseline_runs = load_runs(args.baseline)
    candidate_runs = load_runs(args.candidate)

    # 先筛出两轮都有的题，再只查这些 questionId 的证据，避免无谓的数据库传输。
    eligible_cases = [
        case
        for case in cases
        if case.get("id")
        and case.get("requiredEvidence")
        and split_matches(case, args.split)
        and case.get("id") in baseline_runs
        and case.get("id") in candidate_runs
    ]
    question_ids = []
    for case in eligible_cases:
        case_id = case.get("id")
        for run in (baseline_runs.get(case_id), candidate_runs.get(case_id)):
            question_id = run.get("questionId") if run else None
            if question_id:
                question_ids.append(question_id)
    connection = resolve_connection(args)
    rows = query_evidence_rows(question_ids, args.schema, connection)
    evidences = evidence_map(rows)
    per_case = paired_rows(
        cases, baseline_runs, candidate_runs, args.split, evidences
    )

    total, metric_rows, summary = build_metric_rows(per_case)
    label = (
        f"题卡：{args.cases}（split={args.split}，配对题数={total}）\n"
        f"baseline：{args.baseline}\n"
        f"candidate：{args.candidate}"
    )
    print(label)
    if total == 0:
        print("没有可配对的题（检查题卡、split 或两轮跑批结果）")
        return

    table = render_table(
        ["指标", "baseline", "candidate", "变化", "McNemar p（精确）"],
        metric_rows,
    )
    print()
    print(table)

    differences = []
    for row in per_case:
        baseline_rr = reciprocal_rank(row["baseline"])
        candidate_rr = reciprocal_rank(row["candidate"])
        differences.append(candidate_rr - baseline_rr)
    low, high = bootstrap_ci(differences, args.bootstrap, args.seed)
    print()
    print(
        f"MRR@10 差值（candidate - baseline）bootstrap 95% CI："
        f"[{low:+.3f}, {high:+.3f}]（{args.bootstrap} 次，seed={args.seed}）"
    )
    hit3 = summary.get(3)
    if hit3:
        print(
            f"Hit@3 配对变化：baseline 未命中→candidate 命中 {hit3['n01']} 题，"
            f"反向 {hit3['n10']} 题（p={hit3['p']:.4f}）"
        )


if __name__ == "__main__":
    main()
