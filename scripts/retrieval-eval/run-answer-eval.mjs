#!/usr/bin/env node
/**
 * 逐题跑真实问答链路，产出「每道题的回答状态与 questionId」，供离线指标计算使用。
 *
 * 为什么需要它：`RetrievalEval` 只测检索候选顺序，测不到「判定器给出的 order 有没有生效」。
 * order 由模型生成，只有走完 AnswerService 的完整链路才会落到数据库。本脚本负责把 180 道题
 * 依次问出去，另一个脚本再从库里读回「实际发给模型的证据顺序」，算 Hit/MRR。
 *
 * 与检索评测的关系：两者同一套题卡、同一批空间，只是前者截断在候选阶段，后者跑到回答落库。
 *
 * 用法：
 *   node scripts/retrieval-eval/run-answer-eval.mjs \
 *     --base http://127.0.0.1:8081 --password <本地密码> \
 *     --cases /tmp/corpus/cases.json --out /tmp/order-eval/base.jsonl --concurrency 4 \
 *     --tag baseline
 *
 * 输出：每行一条 JSON（caseId、space、status、questionId、耗时），失败不中断。
 */

import { appendFile, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import process from "node:process";

const { fetch } = globalThis;

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const base = arg("base", "http://127.0.0.1:8081");
const captcha = arg("captcha", "EVAL7");
const adminUser = arg("admin", "admin");
const adminPassword = arg("password", "");
const casesPath = arg("cases", "/tmp/corpus/cases.json");
const outPath = arg("out", "/tmp/order-eval/run.jsonl");
const concurrency = Number(arg("concurrency", "4"));
const tag = arg("tag", "run");
const onlyScored = !args.includes("--include-no-evidence");
const split = arg("split", "all");

const cookies = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rememberCookies(response) {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    if (index > 0)
      cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
  }
}

async function api(
  path,
  { method = "GET", json, csrf, idempotency, expected = 200 } = {},
) {
  const headers = { accept: "application/json" };
  if (cookies.size)
    headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  if (csrf) headers["x-csrf-token"] = csrf;
  if (idempotency) headers["idempotency-key"] = idempotency;
  let body;
  if (json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(json);
  }
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers,
    body,
  });
  rememberCookies(response);
  const text = await response.text();
  const payload = text ? JSON.parse(text) : null;
  if (response.status !== expected) {
    throw new Error(
      `${method} ${path} 期望 ${expected}，实际 ${response.status}：${text.slice(0, 200)}`,
    );
  }
  return payload?.data;
}

async function login() {
  const csrf = (await api("/auth/csrf")).token;
  const captchaData = await api("/auth/captcha");
  await api("/auth/login", {
    method: "POST",
    csrf,
    json: {
      username: adminUser,
      password: adminPassword,
      captchaId: captchaData.captchaId,
      captchaCode: captcha,
    },
  });
  return (await api("/auth/csrf")).token;
}

/** 空间 → 助手：每道题只在自己的空间里检索，与真实「助手绑定单空间」一致。 */
async function ensureAssistants(csrf, spaceNames) {
  const existing = await api("/assistants?management=true&limit=200");
  const bySpace = new Map();
  for (const assistant of existing.items ?? []) {
    for (const binding of assistant.bindings ?? []) {
      bySpace.set(binding.spaceName, assistant.assistantId ?? assistant.id);
    }
  }
  const { items: spaces } = await api("/spaces?limit=200");
  const spaceIdByName = new Map(
    (spaces ?? []).map((space) => [space.name, space.spaceId]),
  );
  for (const name of spaceNames) {
    if (bySpace.has(name)) continue;
    const spaceId = spaceIdByName.get(name);
    if (!spaceId) throw new Error(`找不到空间：${name}`);
    const created = await api("/assistants", {
      method: "POST",
      csrf,
      idempotency: randomUUID(),
      expected: 201,
      json: {
        name: `答题评测-${name}-${Date.now()}`,
        bindings: [{ spaceId, role: "RETRIEVAL" }],
      },
    });
    bySpace.set(name, created.assistantId ?? created.id);
  }
  return bySpace;
}

async function askOne(csrf, caseItem, assistantId) {
  const started = Date.now();
  const accepted = await api("/questions", {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    expected: 202,
    json: { assistantId, text: caseItem.question },
  });
  const questionId = accepted.questionId ?? accepted.id;
  const deadline = Date.now() + 180_000;
  let state;
  do {
    state = await api(`/questions/${questionId}`);
    if (["SUCCEEDED", "FAILED", "NO_EVIDENCE"].includes(state.status)) break;
    await sleep(800);
  } while (Date.now() < deadline);
  return {
    caseId: caseItem.id,
    space: caseItem.space,
    questionId,
    status: state?.status ?? "TIMEOUT",
    failureCode: state?.failureCode ?? null,
    paragraphChars: (state?.paragraphs ?? [])
      .map((item) => item.text ?? "")
      .join("").length,
    citations: (state?.paragraphs ?? []).flatMap((item) => item.citations ?? [])
      .length,
    ms: Date.now() - started,
  };
}

async function main() {
  if (!adminPassword) throw new Error("缺少 --password");
  const csrf = await login();
  const payload = JSON.parse(await readFile(casesPath, "utf8"));
  const allCases = payload.cases ?? payload;
  const cases = allCases
    .filter((item) => !onlyScored || (item.requiredEvidence ?? []).length > 0)
    .filter((item) => split === "all" || item.split === split);
  const spaces = [...new Set(cases.map((item) => item.space))];
  console.log(
    `题数 ${cases.length}，空间 ${spaces.length}，并发 ${concurrency}，标签 ${tag}`,
  );

  const assistants = await ensureAssistants(csrf, spaces);
  const results = [];
  let cursor = 0;
  let done = 0;
  const startedAt = Date.now();

  const worker = async () => {
    while (cursor < cases.length) {
      const current = cases[cursor++];
      const assistantId = assistants.get(current.space);
      let item;
      try {
        item = await askOne(csrf, current, assistantId);
      } catch (error) {
        item = {
          caseId: current.id,
          space: current.space,
          status: "ERROR",
          error: error.message,
        };
      }
      results.push(item);
      // 逐题落盘：跑批可能被中断，已完成的题不该重跑。
      await appendFile(outPath, JSON.stringify(item) + "\n", "utf8");
      done++;
      if (done % 10 === 0) {
        const elapsed = (Date.now() - startedAt) / 1000;
        console.log(
          `进度 ${done}/${cases.length}，已用 ${elapsed.toFixed(0)}s`,
        );
      }
    }
  };

  await writeFile(outPath, "", "utf8");
  await Promise.all(Array.from({ length: concurrency }, worker));

  const counts = results.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] ?? 0) + 1;
    return acc;
  }, {});
  console.log(
    `完成，用时 ${((Date.now() - startedAt) / 1000).toFixed(0)}s，状态分布 ${JSON.stringify(counts)}`,
  );
}

main().catch((error) => {
  console.error("失败：", error.message);
  process.exit(1);
});
