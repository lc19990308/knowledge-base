import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { baseURL, prefix, poll } from '../client.mjs'

// Node 18+ 的全局在 ESLint 默认环境里不存在，显式取用，避免放宽全局配置。
const { fetch, AbortController, setTimeout, clearTimeout } = globalThis

/**
 * 流式回答（SSE）用例。
 *
 * 断言三件事：
 * 1. 生成期间能收到增量（delta），且 done 在增量之后，最终落库内容与增量同源；
 * 2. 已结束的问题重连流，服务端直接回 done 并回放缓冲（通道过期后的降级）；
 * 3. 短超时配置下收到 timeout 事件后，轮询接口仍返回完整答案（客户端回退路径）。
 *
 * 直接读原生 SSE 帧：Playwright 的 APIRequestContext 会把响应整体读完，
 * 看不到「增量先于结束」的时序。
 */

/** 用会话 Cookie 打开一条 SSE 连接，逐帧解析到 done/timeout/error 或 EOF。 */
export async function openQuestionStream(
  actor,
  questionId,
  { timeoutMs = 150_000 } = {},
) {
  const { cookies } = await actor.context.storageState()
  const cookieHeader = cookies
    .map((item) => `${item.name}=${item.value}`)
    .join('; ')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const startedAt = Date.now()
  const frames = []
  try {
    const response = await fetch(
      `${baseURL}${prefix}/questions/${questionId}/stream`,
      {
        headers: { cookie: cookieHeader, accept: 'text/event-stream' },
        signal: controller.signal,
      },
    )
    assert.equal(
      response.status,
      200,
      `SSE 应返回 200，实际 ${response.status}`,
    )
    assert(
      response.headers.get('content-type')?.startsWith('text/event-stream'),
      'SSE 响应必须是 text/event-stream',
    )
    let buffer = ''
    for await (const chunk of response.body) {
      buffer += Buffer.from(chunk).toString('utf8')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const raw = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const frame = parseFrame(raw, startedAt)
        if (frame) {
          frames.push(frame)
          if (['done', 'timeout', 'error'].includes(frame.event)) {
            // 主动结束读取并释放连接，否则 undici 会保留长连接到进程退出。
            await response.body?.cancel?.().catch(() => undefined)
            return { frames, closedBy: frame.event }
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
    return { frames, closedBy: 'eof' }
  } finally {
    clearTimeout(timer)
  }
}

/** 解析一帧 SSE：注释行是心跳，数据行按 JSON 解析。 */
function parseFrame(raw, startedAt) {
  let event = 'message'
  let data = ''
  for (const line of raw.split('\n')) {
    if (line.startsWith(':'))
      return { event: 'comment', at: Date.now() - startedAt }
    if (line.startsWith('event:')) event = line.slice('event:'.length).trim()
    else if (line.startsWith('data:')) data += line.slice('data:'.length).trim()
  }
  if (!data) return null
  let payload
  try {
    payload = JSON.parse(data)
  } catch {
    payload = data
  }
  return { event, payload, at: Date.now() - startedAt }
}

/** 轮询到终态并返回问题详情。 */
async function waitFinal(actor, questionId) {
  return poll(
    async () => (await actor.api(`/questions/${questionId}`)).data,
    (state) => state.status === 'SUCCEEDED' || state.status === 'FAILED',
    { timeout: 180_000, interval: 600, label: `等待回答终态 ${questionId}` },
  )
}

function visibleText(answer) {
  return answer.paragraphs
    .filter((part) => part.status === 'VISIBLE')
    .map((part) => part.text)
    .join('\n')
}

export async function runStream(ctx, check) {
  const { actors, assistants } = ctx
  const readerA = actors.readerA
  const travel = assistants.travel.assistantId
  // 短超时回归（后端 ANSWER_STREAM_TIMEOUT_SECONDS=3）时，期望先收到 timeout 再轮询。
  const shortTimeout = process.env.E2E_STREAM_TIMEOUT === '1'

  await check(
    'STREAM-01',
    '生成期间收到增量，done 收尾后轮询结果与增量同源',
    async () => {
      // 判定偶发把有效问题判成无依据时不会产生增量，这不是流式缺陷；重提后再断言。
      let questionId = ''
      let stream = null
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const submitted = await readerA.api('/questions', {
          method: 'POST',
          status: 202,
          data: {
            assistantId: travel,
            text: '差旅报销应在返程后多少个工作日内提交？',
          },
        })
        questionId = submitted.data.questionId
        stream = await openQuestionStream(readerA, questionId)
        if (stream.frames.some((frame) => frame.event === 'delta')) {
          break
        }
        const state = await waitFinal(readerA, questionId)
        const noEvidence = (state.paragraphs ?? []).some(
          (part) => part.kind === 'NO_EVIDENCE',
        )
        if (!noEvidence) {
          break
        }
      }
      assert(stream, '未能建立 SSE 连接')
      const deltas = stream.frames.filter((frame) => frame.event === 'delta')
      const finish = stream.frames.at(-1)
      assert(
        finish && ['done', 'timeout', 'error'].includes(finish.event),
        `流应以 done/timeout/error 结束，实际：${JSON.stringify(stream.frames.map((frame) => frame.event))}`,
      )
      // 默认超时下必须看到增量；短超时回归里可能先收到 timeout，增量不强制。
      if (!shortTimeout) {
        assert(
          deltas.length >= 1,
          `应收到至少一条增量，实际 ${deltas.length} 条`,
        )
      }
      const joined = deltas.map((frame) => frame.payload?.text ?? '').join('')
      if (!shortTimeout) {
        assert(joined.length > 10, `增量拼接内容过短：${joined}`)
      }
      if (!shortTimeout) {
        assert.equal(
          finish.event,
          'done',
          `默认超时下应以 done 结束，实际 ${finish.event}`,
        )
        assert.equal(finish.payload?.status, 'SUCCEEDED')
        assert(
          deltas.at(-1).at <= finish.at,
          '增量必须在 done 之前到达（先增量后结束）',
        )
      }
      const final = await waitFinal(readerA, questionId)
      assert.equal(
        final.status,
        'SUCCEEDED',
        `轮询终态应为 SUCCEEDED：${final.failureCode}`,
      )
      const text = visibleText(final)
      assert(text.length > 0, '最终答案不应为空')
      // 增量与最终落库同源：去掉空白后，最终正文应包含增量开头的一段。
      const compact = (value) => value.replace(/\s+/g, '')
      assert(
        compact(text).includes(compact(joined).slice(0, 20)),
        `最终正文应包含增量内容：${compact(text).slice(0, 80)} vs ${compact(joined).slice(0, 80)}`,
      )
      ctx.state.streamQuestionId = questionId
      ctx.state.streamJoined = joined
      return {
        event: finish.event,
        deltas: deltas.length,
        firstDeltaMs: deltas[0]?.at ?? null,
        frames: stream.frames.map((frame) => frame.event).slice(0, 8),
        chars: text.length,
      }
    },
  )

  await check(
    'STREAM-02',
    '已结束的问题重连流：回放缓冲后以 done 收尾（无缓冲则直接 done）',
    async () => {
      const questionId = ctx.state.streamQuestionId
      assert(questionId, '依赖 STREAM-01 的问题')
      const stream = await openQuestionStream(readerA, questionId, {
        timeoutMs: 20_000,
      })
      const deltas = stream.frames.filter((frame) => frame.event === 'delta')
      const done = stream.frames.at(-1)
      assert(
        done?.event === 'done',
        `流必须以 done 收尾，实际：${JSON.stringify(stream.frames.map((frame) => frame.event))}`,
      )
      assert.equal(done.payload?.status, 'SUCCEEDED')
      // 缓冲仍在时服务端会先补发增量再结束；补发内容必须与首次订阅逐字一致。
      if (deltas.length > 0 && (ctx.state.streamJoined ?? '') !== '') {
        const replayed = deltas
          .map((frame) => frame.payload?.text ?? '')
          .join('')
        assert.equal(
          replayed,
          ctx.state.streamJoined,
          '重连回放的增量应与首次订阅逐字一致',
        )
      }
      return {
        events: stream.frames.map((frame) => frame.event),
        replayed: deltas.length,
        elapsedMs: done.at,
      }
    },
  )

  if (shortTimeout) {
    await check(
      'STREAM-03',
      '超过服务端流超时后收到 timeout，轮询仍返回完整答案',
      async () => {
        const submitted = await readerA.api('/questions', {
          method: 'POST',
          status: 202,
          data: {
            assistantId: travel,
            text: '成都出差住宿每晚的报销上限是多少？',
          },
        })
        const questionId = submitted.data.questionId
        const stream = await openQuestionStream(readerA, questionId, {
          timeoutMs: 30_000,
        })
        const timeout = stream.frames.find((frame) => frame.event === 'timeout')
        assert(
          timeout,
          `短超时配置下应收到 timeout 事件，实际：${JSON.stringify(stream.frames.map((frame) => frame.event))}`,
        )
        assert.equal(timeout.payload?.timeout, true)
        // 客户端回退轮询：问题仍在后台生成，轮询必须能拿到最终答案。
        const final = await waitFinal(readerA, questionId)
        assert.equal(final.status, 'SUCCEEDED')
        assert(visibleText(final).length > 0, '回退轮询后答案不应为空')
        return {
          events: stream.frames.map((frame) => frame.event),
          status: final.status,
        }
      },
    )
  }
}
