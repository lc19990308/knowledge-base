import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { request } from 'playwright'

// Node 18+ 的这组全局不在 ESLint 的默认环境里，显式取一次，避免为测试放宽全局配置。
const { fetch, FormData, Blob } = globalThis

/**
 * 现有实例（当前数据库）E2E 的通用客户端。
 *
 * 与 `frontend/e2e/run.mjs` 的隔离栈不同：这里不创建数据库、不起后端，
 * 直接驱动本机已运行的前端（默认 5173）与它代理的后端（8080），
 * 数据写入后端当前连接的数据库（本机为 ai_qa_dev）。所有账号、空间、
 * 文档都带本轮 runId 前缀，便于在页面与库里识别。
 */

/** 浏览器与 API 共用的入口地址：走前端代理，与真实用户路径一致。 */
export const baseURL = process.env.E2E_LIVE_BASE ?? 'http://localhost:5173'
/** 后端直连地址，仅用于健康检查与能力探测。 */
export const backendURL =
  process.env.E2E_LIVE_BACKEND ?? 'http://127.0.0.1:8080'
/** 登录验证码：脚本无法识别随机图形，实例需以 CAPTCHA_FIXED_CODE 启动。 */
export const captchaCode = process.env.E2E_CAPTCHA_CODE ?? 'E2E7'
/** 系统管理员账号：默认沿用仓库内置的开发引导账号。 */
export const adminAccount = {
  username: process.env.E2E_ADMIN_USER ?? 'admin',
  password: process.env.E2E_ADMIN_PASSWORD ?? 'admin123',
}
export const prefix = '/api/v1'

/** 数据库与服务端口不可用时，preflight 用 3 行说清问题，不进入半个套件。 */
export async function preflight() {
  const health = await fetch(`${backendURL}/actuator/health`).catch(
    (error) => ({ ok: false, error }),
  )
  if (!health.ok) {
    throw new Error(
      `后端不可达（${backendURL}/actuator/health）：${health.error?.message ?? '无响应'}。请先启动后端。`,
    )
  }
  const captcha = await fetch(`${baseURL}${prefix}/auth/captcha`)
  if (captcha.status !== 200) {
    throw new Error(
      `前端代理不可用（${baseURL}${prefix}/auth/captcha → ${captcha.status}）`,
    )
  }
  return { backend: await health.json(), frontend: baseURL }
}

/** 把 Node 原生 fetch 的响应适配成 parseResponse 需要的读写形状。 */
function adaptFetchResponse(response) {
  return {
    status: () => response.status,
    headers: () => Object.fromEntries(response.headers),
    text: () => response.text(),
    url: () => response.url,
  }
}

/**
 * 多文件上传走 Node 原生 fetch + FormData：
 * Playwright 的 multipart 序列化在同时传多个文件时会尝试把 Blob 当 Node 流处理而报错，
 * 原生 fetch 对 FormData/Blob 支持完整；Cookie 从当前会话上下文取，鉴权边界不变。
 */
async function filesFetch(context, path, form, headers) {
  // APIRequestContext 没有 cookies()，会话 Cookie 从 storageState 里取。
  const { cookies } = await context.storageState()
  const cookieHeader = cookies
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join('; ')
  const response = await fetch(`${baseURL}${prefix}${path}`, {
    method: 'POST',
    body: form,
    headers: { ...headers, ...(cookieHeader ? { cookie: cookieHeader } : {}) },
    redirect: 'manual',
  })
  return response
}

/** 读取响应体：204 无正文，其余按 JSON 解析，解析失败保留前 200 字便于定位。 */
async function readBody(response) {
  if (response.status() === 204 || response.status() === 205) return null
  const text = await response.text()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(
      `响应不是 JSON（HTTP ${response.status()}）：${text.slice(0, 200)}`,
    )
  }
}

/**
 * 校验契约形状：成功响应必须是 {code:'OK',data,requestId}；
 * 失败响应必须是 problem+json（status/code/requestId），且与 X-Request-Id 一致。
 * 这套断言本身就在验证「统一响应包装」有没有被越权路径破坏。
 */
export async function parseResponse(response, expected, label = '') {
  const status = response.status()
  const headers = response.headers()
  const body = await readBody(response)
  const requestId = headers['x-request-id'] ?? body?.requestId
  const diagnostic = `${label || new URL(response.url()).pathname} HTTP ${status} code=${body?.code ?? '无'} requestId=${requestId ?? '无'}`
  if (Array.isArray(expected)) assert(expected.includes(status), diagnostic)
  else assert.equal(status, expected, diagnostic)
  if (status >= 400) {
    assert(
      headers['content-type']?.startsWith('application/problem+json'),
      `错误响应必须是 problem+json：${diagnostic}`,
    )
    assert.equal(body?.status, status, diagnostic)
    assert.equal(typeof body?.code, 'string', diagnostic)
    assert.equal(typeof body?.requestId, 'string', diagnostic)
    if (headers['x-request-id']) {
      assert.equal(body.requestId, headers['x-request-id'], diagnostic)
    }
  } else if (body) {
    assert.equal(body.code, 'OK', diagnostic)
    assert(Object.hasOwn(body, 'data'), diagnostic)
    assert.equal(typeof body.requestId, 'string', diagnostic)
  }
  return {
    status,
    headers,
    body,
    data: status >= 400 ? body : body?.data,
    requestId,
  }
}

/**
 * 创建一个角色会话。`raw()` 只发请求不校验，供验证码、登录这类
 * 需要读取中间结果的场景使用；`api()` 是带 CSRF 与幂等键的业务入口。
 */
export async function createActor(name, { api: apiContext } = {}) {
  const context =
    apiContext ??
    (await request.newContext({
      baseURL,
      timeout: 30_000,
      extraHTTPHeaders: { accept: 'application/json' },
    }))
  const actor = {
    name,
    context,
    me: null,
    /** 低层请求：不预设状态码，返回原始 Response 与解析后的 JSON。 */
    async raw(path, options = {}) {
      const response = await context.fetch(`${prefix}${path}`, {
        method: options.method ?? 'GET',
        data: options.data,
        headers: options.headers,
        multipart: options.multipart,
        timeout: options.timeout ?? 30_000,
        maxRedirects: 0,
      })
      const body = await readBody(response)
      return {
        response,
        status: response.status(),
        body,
        headers: response.headers(),
      }
    },
    /** 业务请求：非 GET 自动补 CSRF 与幂等键，并按契约校验响应。 */
    async api(path, options = {}) {
      const method = options.method ?? 'GET'
      const headers = { ...(options.headers ?? {}) }
      if (method !== 'GET' && !options.skipCsrf) {
        const csrf = await actor.api('/auth/csrf')
        headers['X-CSRF-TOKEN'] = csrf.data.token
        headers['Idempotency-Key'] ??= options.idempotencyKey ?? randomUUID()
      }
      const body =
        options.multipart || options.files || options.data === undefined
          ? undefined
          : JSON.stringify(options.data)
      if (body) headers['content-type'] = 'application/json'
      if (options.files) {
        // 多文件上传：同名字段数组只能自己拼 FormData，Playwright 的 multipart 不支持数组。
        const form = new FormData()
        for (const file of options.files) {
          form.append(
            'files',
            new Blob([file.buffer], { type: file.mimeType }),
            file.name,
          )
        }
        const raw = await filesFetch(context, path, form, headers)
        return parseResponse(
          adaptFetchResponse(raw),
          options.status ?? 200,
          `${actor.name} ${method} ${path}`,
        )
      }
      const response = await context.fetch(`${prefix}${path}`, {
        method,
        data: body,
        multipart: options.multipart,
        headers,
        timeout: options.timeout ?? 30_000,
        maxRedirects: 0,
      })
      return parseResponse(
        response,
        options.status ?? 200,
        `${actor.name} ${method} ${path}`,
      )
    },
    /** 下载原件：只接受 200+octet-stream，返回 Buffer 供哈希比对。 */
    async blob(path, expected = 200) {
      const response = await context.fetch(`${prefix}${path}`, {
        timeout: 30_000,
        maxRedirects: 0,
      })
      if (expected !== 200)
        return parseResponse(response, expected, `${actor.name} GET ${path}`)
      assert.equal(response.status(), 200, `${actor.name} GET ${path}`)
      assert(
        response
          .headers()
          ['content-type']?.startsWith('application/octet-stream'),
        `${actor.name} GET ${path} 应返回 octet-stream`,
      )
      return response.body()
    },
    async close() {
      await context.dispose()
    },
  }
  return actor
}

/**
 * 账号密码 + 图形验证码登录。验证码是登录必填项，脚本用实例的固定码；
 * 登录失败时把响应码带出来，便于区分「验证码被拒」与「密码错误」。
 */
export async function login(actor, { username, password, code = captchaCode }) {
  const csrf = await actor.api('/auth/csrf')
  const captcha = await actor.api('/auth/captcha')
  const response = await actor.context.fetch(`${prefix}/auth/login`, {
    method: 'POST',
    data: JSON.stringify({
      username,
      password,
      captchaId: captcha.data.captchaId,
      captchaCode: code,
    }),
    headers: {
      'content-type': 'application/json',
      'X-CSRF-TOKEN': csrf.data.token,
    },
  })
  const parsed = await parseResponse(
    response,
    200,
    `${actor.name} POST /auth/login`,
  )
  const me = await actor.api('/auth/me')
  actor.me = me.data
  return { login: parsed.data, me: me.data, loginRequestId: parsed.requestId }
}

/** 轮询直到条件成立；默认 90 秒，问答链路按真实模型耗时留余量。 */
export async function poll(
  read,
  done,
  { timeout = 90_000, interval = 500, label = '轮询' } = {},
) {
  const deadline = Date.now() + timeout
  let last
  do {
    last = await read()
    if (done(last)) return last
    await delay(interval)
  } while (Date.now() < deadline)
  throw new Error(
    `${label}超时，最后状态：${JSON.stringify(last)?.slice(0, 800)}`,
  )
}

/** 用例执行器：单条失败只记录不中断，保证一轮覆盖尽量多的检查点。 */
export function createChecker(records, { onRecord } = {}) {
  let counter = 0
  return async function check(id, title, fn, options = {}) {
    counter += 1
    const started = Date.now()
    const record = {
      seq: counter,
      id,
      title,
      actor: options.actor?.name ?? null,
      status: 'PASS',
      durationMs: 0,
    }
    try {
      const evidence = await fn()
      if (evidence !== undefined) record.evidence = evidence
    } catch (error) {
      // soft 用例记录为 WARN：语义类断言受模型措辞影响，失败要人工复核而不是直接判产品错。
      record.status = options.soft ? 'WARN' : 'FAIL'
      record.error = (
        error instanceof Error ? error.message : String(error)
      ).slice(0, 2000)
    }
    record.durationMs = Date.now() - started
    records.push(record)
    const mark = record.status === 'PASS' ? '通过' : '失败'
    const suffix = record.status === 'PASS' ? '' : `\n    ↳ ${record.error}`
    console.log(
      `${String(record.seq).padStart(3, '0')}. ${id} ${title} · ${mark} (${record.durationMs}ms)${suffix}`,
    )
    onRecord?.(record)
    return record
  }
}

/** 只读的 UUID 形状判断：非法路径参数应得 400，而不是落到 500。 */
export const uuidPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** 把接口错误变成可读断言：既核对状态码，也核对稳定错误码。 */
export function expectProblem(result, { status, code }) {
  const expectedStatus = Array.isArray(status) ? status : [status]
  assert(
    expectedStatus.includes(result.status),
    `期望 HTTP ${expectedStatus.join('/')}，实际 ${result.status}：${JSON.stringify(result.data).slice(0, 400)}`,
  )
  if (code) {
    assert.equal(
      result.data.code,
      code,
      `期望错误码 ${code}，实际 ${result.data.code}`,
    )
  }
  return result.data
}
