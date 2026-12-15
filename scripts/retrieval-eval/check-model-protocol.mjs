#!/usr/bin/env node
/**
 * 端到端验证一条模型协议：建配置 → 设默认 → 建助手 → 提问 → 读回答。
 *
 * 用途：`openai_responses` 协议只靠单测无法证明「网关能通、能出文本、能判依据」，
 * 需要一个真实后端 + 真实网关跑一轮。脚本只做一次提问，回答里的正文与引用可直接判断
 * 适配器是否把推理过程和回答混在一起。
 *
 * 用法：
 *   node scripts/retrieval-eval/check-model-protocol.mjs \
 *     --base http://127.0.0.1:8081 --captcha EVAL7 \
 *     --protocol openai_responses --model auto/deepseek-v4.1-flash \
 *     --space "评测语料·差旅报销办法" --question "员工出差返程后最晚多久内提交报销？"
 *
 * 前置：后端已启动（固定验证码）、目标空间已发布、环境变量里有该模型的凭据。
 */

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
const protocol = arg("protocol", "openai_responses");
const modelName = arg("model", "auto/deepseek-v4.1-flash");
const baseUrl = arg("base-url", "http://127.0.0.1:3425/v1");
const credentialRef = arg("credential", "vault:magpie");
const spaceName = arg("space", "评测语料·差旅报销办法");
const question = arg("question", "员工出差返程后最晚多久内提交报销？");
const adminUser = arg("admin", "admin");
// 凭据不写进仓库：必须通过 --password 显式传入（本地引导账号密码）。
const adminPassword = arg("password", "");

const cookies = new Map();

function rememberCookies(response) {
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    if (index > 0) {
      cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }
}

async function api(
  path,
  { method = "GET", json, csrf, idempotency, ifMatch, expected = 200 } = {},
) {
  const headers = { accept: "application/json" };
  if (cookies.size) {
    headers.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
  }
  if (csrf) headers["x-csrf-token"] = csrf;
  if (idempotency) headers["idempotency-key"] = idempotency;
  if (ifMatch) headers["if-match"] = ifMatch;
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
      `${method} ${path} 期望 ${expected}，实际 ${response.status}：${text.slice(0, 300)}`,
    );
  }
  return { data: payload?.data, etag: response.headers.get("etag") };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function poll(read, done, { timeout = 180_000, label = "轮询" } = {}) {
  const until = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (done(last)) return last;
    await sleep(500);
  } while (Date.now() < until);
  throw new Error(
    `${label}超时，最后状态 ${JSON.stringify(last)?.slice(0, 300)}`,
  );
}

async function login() {
  const { data: csrfData } = await api("/auth/csrf");
  const csrf = csrfData.token;
  const { data: captchaData } = await api("/auth/captcha");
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
  return (await api("/auth/csrf")).data.token;
}

async function ensureModelConfig(csrf) {
  const { data: list } = await api("/model-configs");
  const existing = (list.items ?? []).find(
    (item) => item.protocol === protocol && item.modelName === modelName,
  );
  if (existing) {
    console.log(`复用已有模型配置：${existing.alias}`);
    return existing.id;
  }
  const { data } = await api("/model-configs", {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    expected: 201,
    json: {
      alias: `响应协议验证-${Date.now()}`,
      credentialRef,
      protocol,
      baseUrl,
      modelName,
      enabled: true,
    },
  });
  console.log(`已创建模型配置：${data.alias}（${data.id}）`);
  return data.id;
}

async function setDefaultModel(csrf, modelId) {
  const { data: settings, etag } = await api("/settings/global");
  await api("/settings/global", {
    method: "PUT",
    csrf,
    ifMatch: etag,
    idempotency: randomUUID(),
    json: {
      defaultModelId: modelId,
      templateId: settings.templateId ?? null,
      contextLimit: settings.contextLimit ?? 20,
      usageReportEnabled: settings.usageReportEnabled ?? false,
    },
  });
  console.log("已设为默认模型");
}

async function findSpaceId(name) {
  const { data } = await api(`/spaces?q=${encodeURIComponent(name)}&limit=200`);
  const space = (data.items ?? []).find((item) => item.name === name);
  if (!space) {
    throw new Error(`找不到空间：${name}`);
  }
  return space.spaceId;
}

async function createAssistant(csrf, spaceId) {
  const { data } = await api("/assistants", {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    expected: 201,
    json: {
      name: `协议验证助手-${Date.now()}`,
      bindings: [{ spaceId, role: "RETRIEVAL" }],
    },
  });
  return data.assistantId ?? data.id;
}

async function main() {
  if (!adminPassword) throw new Error("缺少 --password");
  const csrf = await login();
  console.log("已登录");
  const modelId = await ensureModelConfig(csrf);
  await setDefaultModel(csrf, modelId);
  const spaceId = await findSpaceId(spaceName);
  console.log(`空间 ${spaceName} = ${spaceId}`);
  const assistantId = await createAssistant(csrf, spaceId);
  console.log(`助手 = ${assistantId}`);

  const started = await api("/questions", {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    expected: 202,
    json: { assistantId, text: question },
  });
  const questionId = started.data.questionId ?? started.data.id;
  console.log(`提问已受理：${questionId}`);

  const settled = await poll(
    async () => (await api(`/questions/${questionId}`)).data,
    (state) => ["SUCCEEDED", "FAILED", "NO_EVIDENCE"].includes(state.status),
    { label: "等待回答" },
  );

  console.log(`\n状态：${settled.status}`);
  const paragraphs = settled.paragraphs ?? [];
  const text = paragraphs.map((item) => item.text ?? "").join("\n");
  console.log(`段落数：${paragraphs.length}，正文长度：${text.length}`);
  console.log(`正文：${text.slice(0, 300)}`);
  const citations = paragraphs.flatMap((item) => item.citations ?? []);
  console.log(`引用数：${citations.length}`);
  for (const citation of citations.slice(0, 3)) {
    console.log(
      `  - ${citation.documentName ?? citation.name ?? "?"}：${(citation.previewText ?? "").slice(0, 60)}`,
    );
  }
  // 推理文本污染检查：responses 协议的 reasoning 项不能出现在回答里。
  const reasoningLeak = /(?:用户问的是|先想一下|我们需要回答)/.test(text);
  console.log(`\n推理文本泄漏：${reasoningLeak ? "是（异常）" : "否"}`);
  if (settled.status === "FAILED") {
    console.log(
      `失败原因：${settled.failureCode ?? settled.failureMessage ?? "未知"}`,
    );
  }
}

main().catch((error) => {
  console.error("失败：", error.message);
  process.exit(1);
});
