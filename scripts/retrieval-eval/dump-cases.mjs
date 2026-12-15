#!/usr/bin/env node
/**
 * 把 E2E 质量题库导出成检索评测用的 JSON 题卡。
 *
 * 为什么不在评测脚本里手工维护题卡：`frontend/e2e/quality.mjs` 里的 `qualityCases` 是唯一来源，
 * 包含问题原文、预期答案、标注证据（文号、版本、位置、正文锚点）与无答案题的判定规则。
 * 两处各写一份，必然漂移：改了 E2E 题卡而离线评测还在用旧锚点，命中的就是上一版语料。
 *
 * 只导出检索需要的字段：
 *   - id / question：题目与提问原文；
 *   - kind：ANSWER 或 NO_EVIDENCE（后者没有标注证据，评测侧自动跳过召回指标）；
 *   - requiredEvidence：code + anchor/name/location 的**正则源码字符串**，
 *     JSON 不能装 RegExp，Java 侧用 Pattern.compile 还原。
 *
 * 用法：
 *   node scripts/retrieval-eval/dump-cases.mjs > /tmp/cases.json
 *   node scripts/retrieval-eval/dump-cases.mjs --pretty   # 带缩进，便于人工核对
 */

import { qualityCases } from "../../frontend/e2e/quality.mjs";

/** RegExp → 源码字符串；非正则（如字符串）原样返回，保持与题卡写法一致。 */
const source = (pattern) =>
  pattern instanceof RegExp ? pattern.source : (pattern ?? null);

const cases = qualityCases.map((testCase) => ({
  id: testCase.id,
  title: testCase.title,
  question: testCase.question,
  kind: testCase.kind,
  scope: testCase.scope,
  role: testCase.role,
  requiredEvidence: (testCase.requiredEvidence ?? []).map((evidence) => ({
    code: evidence.code,
    anchor: source(evidence.anchor),
    name: source(evidence.name),
    location: source(evidence.location),
  })),
}));

const withEvidence = cases.filter(
  (testCase) => testCase.requiredEvidence.length > 0,
).length;
const payload = {
  source: "frontend/e2e/quality.mjs",
  total: cases.length,
  scored: withEvidence,
  cases,
};

const pretty = process.argv.includes("--pretty");
process.stdout.write(`${JSON.stringify(payload, null, pretty ? 2 : 0)}\n`);
