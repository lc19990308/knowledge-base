#!/usr/bin/env node
/**
 * 把 gen-corpus.py 生成的合成语料灌进一个**隔离后端**，建成可检索的发布快照。
 *
 * 为什么单独一个脚本：评测库必须与开发库分离（方案 P3），而现有 E2E 种子脚本绑定的是
 * 前端代理 + 本机 8080/5173 那套环境。这里直连一个独立端口（默认 8081）与独立 schema，
 * 只依赖 Node 原生 fetch，不拉 Playwright，也不碰开发库。
 *
 * 流程：登录 → 每个主题建一个空间 → 一批导入 6 份文档 → 提审 → 审核 → 等发布生效。
 * 所有写请求带 CSRF 与幂等键；If-Match 取自 draft / publish-request 的 ETag。
 *
 * 用法：
 *   node scripts/retrieval-eval/seed-eval-corpus.mjs \
 *     --corpus /tmp/corpus --base http://127.0.0.1:8081 --captcha EVAL7
 *
 * 前置：后端以 `CAPTCHA_FIXED_CODE=EVAL7` 启动，且已 bootstrap 管理员账号。
 */

import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import process from "node:process";

const { fetch, FormData, Blob } = globalThis;

const args = process.argv.slice(2);
const arg = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const corpus = arg("corpus", "/tmp/corpus");
const base = arg("base", "http://127.0.0.1:8081");
const captcha = arg("captcha", "EVAL7");
const adminUser = arg("admin", "admin");
// 凭据不写进仓库：必须通过 --password 显式传入（本地引导账号密码）。
const adminPassword = arg("password", "");
const spacesFile = arg("spaces-out", "/tmp/eval-spaces.json");

/** 极简 cookie 罐：后端用会话 Cookie + XSRF-TOKEN，原生 fetch 不会自动保存。 */
const cookies = new Map();

function rememberCookies(response) {
  const raw = response.headers.getSetCookie?.() ?? [];
  for (const line of raw) {
    const [pair] = line.split(";");
    const index = pair.indexOf("=");
    if (index > 0) {
      cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
    }
  }
}

function cookieHeader() {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

/** 统一请求：自动带 Cookie，校验响应是 {code:'OK',data}，返回 data 与 ETag。 */
async function api(
  path,
  {
    method = "GET",
    json,
    form,
    csrf,
    idempotency,
    ifMatch,
    expected = 200,
  } = {},
) {
  const headers = { accept: "application/json" };
  if (cookies.size) headers.cookie = cookieHeader();
  if (csrf) headers["x-csrf-token"] = csrf;
  if (idempotency) headers["idempotency-key"] = idempotency;
  if (ifMatch) headers["if-match"] = ifMatch;
  let body;
  if (form) {
    body = form;
  } else if (json !== undefined) {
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
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(
        `${method} ${path} 返回非 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`,
      );
    }
  }
  if (response.status !== expected) {
    throw new Error(
      `${method} ${path} 期望 ${expected}，实际 ${response.status} code=${payload?.code ?? "无"}：${text.slice(0, 300)}`,
    );
  }
  return { data: payload?.data, etag: response.headers.get("etag") };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询直到条件满足；导入与发布都是后台任务，不能只看第一次响应。 */
async function poll(read, done, { timeout = 120_000, label = "轮询" } = {}) {
  const until = Date.now() + timeout;
  let last;
  do {
    last = await read();
    if (done(last)) return last;
    await sleep(400);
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
  // 登录后会话换了，CSRF token 需要重新取一次。
  const { data: refreshed } = await api("/auth/csrf");
  const { data: me } = await api("/auth/me");
  console.log(`已登录 ${me.displayName}（${me.userId}）`);
  return refreshed.token;
}

async function createSpace(csrf, name) {
  const { data } = await api("/spaces", {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    expected: 201,
    json: { name },
  });
  // Space 视图主键字段是 spaceId（PublicationState 的一部分），不是泛化的 id。
  return data.spaceId;
}

/** 一批最多 10 个文件；这里每个空间 6 份，一次传完。 */
async function importDocs(csrf, spaceId, files) {
  const form = new FormData();
  for (const file of files) {
    const bytes = await readFile(
      join(corpus, "docs", file.space, file.filename),
    );
    form.append(
      "files",
      new Blob([bytes], { type: "text/markdown" }),
      file.filename,
    );
  }
  const { data } = await api(`/spaces/${spaceId}/imports`, {
    method: "POST",
    csrf,
    form,
    idempotency: randomUUID(),
    expected: 202,
  });
  const batchId = data.batchId;
  const settled = await poll(
    async () => (await api(`/imports/${batchId}`)).data,
    (state) => state.status === "COMPLETED",
    { label: `导入批次 ${batchId}`, timeout: 180_000 },
  );
  const failed = (settled.files ?? []).filter(
    (item) => item.status !== "READY",
  );
  if (failed.length) {
    throw new Error(
      `有 ${failed.length} 份导入未就绪：${JSON.stringify(failed.slice(0, 2))}`,
    );
  }
  return settled;
}

/** 导入只把文件入库；草稿清单决定哪些文档进入发布范围，空清单提审会 422。 */
async function setDraft(csrf, spaceId, docs, settled) {
  const byName = new Map(
    (settled.files ?? []).map((file) => [file.name, file.documentVersionId]),
  );
  const entries = docs.map((doc) => {
    const documentVersionId = byName.get(doc.filename);
    if (!documentVersionId) {
      throw new Error(
        `导入批次里找不到 ${doc.filename}，实际返回：${[...byName.keys()].slice(0, 3).join("、")}`,
      );
    }
    return {
      documentVersionId,
      policyState: doc.policyState,
      effectiveFrom: doc.effectiveFrom,
      effectiveUntil: doc.kind === "旧版" ? "2024-12-31" : null,
      replacesDocumentVersionId: null,
    };
  });
  const draft = await api(`/spaces/${spaceId}/draft`);
  await api(`/spaces/${spaceId}/draft`, {
    method: "PUT",
    csrf,
    ifMatch: draft.etag,
    idempotency: randomUUID(),
    json: { entries },
  });
}

async function publishSpace(csrf, spaceId, reason) {
  const draft = await api(`/spaces/${spaceId}/draft`);
  const submitted = await api(`/spaces/${spaceId}/publish-requests`, {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    ifMatch: draft.etag,
    expected: 201,
    json: { reason },
  });
  // 发布申请的主键是 requestId（PublishRequest schema），不是泛化的 id。
  const requestId = submitted.data.requestId;
  const detail = await api(`/publish-requests/${requestId}`);
  await api(`/publish-requests/${requestId}/decision`, {
    method: "POST",
    csrf,
    idempotency: randomUUID(),
    ifMatch: detail.etag,
    json: { decision: "APPROVE" },
  });
  const settled = await poll(
    async () => (await api(`/publish-requests/${requestId}`)).data,
    (state) => state.status === "PUBLISHED",
    { label: `发布 ${requestId}`, timeout: 300_000 },
  );
  return settled.publicationId;
}

async function main() {
  if (!adminPassword) throw new Error("缺少 --password");
  const manifest = JSON.parse(
    await readFile(join(corpus, "manifest.json"), "utf8"),
  );
  const bySpace = new Map();
  for (const doc of manifest.documents) {
    if (!bySpace.has(doc.space)) bySpace.set(doc.space, []);
    bySpace.get(doc.space).push(doc);
  }
  const csrf = await login();
  const spaces = {};
  for (const [spaceName, files] of bySpace) {
    const spaceId = await createSpace(csrf, spaceName);
    const settled = await importDocs(csrf, spaceId, files);
    await setDraft(csrf, spaceId, files, settled);
    const publicationId = await publishSpace(
      csrf,
      spaceId,
      `${spaceName} 评测语料上线`,
    );
    spaces[spaceName] = { spaceId, publicationId, documents: files.length };
    console.log(`✓ ${spaceName}：${files.length} 份文档已发布（${spaceId}）`);
  }
  const { writeFile } = await import("node:fs/promises");
  await writeFile(spacesFile, JSON.stringify(spaces, null, 2), "utf8");
  console.log(`已写入 ${spacesFile}，共 ${Object.keys(spaces).length} 个空间`);
}

main().catch((error) => {
  console.error("失败：", error.message);
  process.exit(1);
});
