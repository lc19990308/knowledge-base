import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { expectProblem, poll } from '../client.mjs'

/**
 * 限制与上下文用例：
 * - 写入限流（每分钟 120 次）命中 429 并带 Retry-After；
 * - 超长问题（>2000 字符）被参数层拒绝，接近上限的长问题能被受理；
 * - 多轮会话可连续追问，但每轮只带「当前问题 + 检索证据」（没有跨轮记忆）；
 * - 宽问题能带出多条引用（长上下文检索）；
 * - 指定非默认模型提问会被受理（模型不可用时按 MODEL_UNAVAILABLE 失败）。
 */

/** 提交问题并轮询到终态。 */
async function ask(
  actor,
  { assistantId, text, conversationId, modelId, retries = 1 },
) {
  const path = conversationId
    ? `/conversations/${conversationId}/questions`
    : '/questions'
  const accepted = await actor.api(path, {
    method: 'POST',
    status: 202,
    data: {
      ...(assistantId ? { assistantId } : {}),
      text,
      ...(modelId ? { modelId } : {}),
    },
  })
  const questionId = accepted.data.questionId
  const settled = await poll(
    async () => (await actor.api(`/questions/${questionId}`)).data,
    (state) => state.status === 'SUCCEEDED' || state.status === 'FAILED',
    { timeout: 180_000, interval: 700, label: `等待回答 ${questionId}` },
  )
  const transient = (settled.paragraphs ?? [])
    .map((part) => part.text ?? '')
    .join('\n')
    .includes('暂时无法确认回答依据')
  if (transient && retries > 0) {
    // 相关性判定偶发不可用：退避后在原会话里重提一次，避免把服务抖动当成产品问题。
    await delay(3000)
    return ask(actor, {
      assistantId,
      text,
      conversationId,
      modelId,
      retries: retries - 1,
    })
  }
  return {
    questionId,
    conversationId:
      accepted.data.conversation?.conversationId ?? conversationId,
    status: settled.status,
    failureCode: settled.failureCode,
    paragraphs: settled.paragraphs,
    text: settled.paragraphs
      .filter((part) => part.status === 'VISIBLE')
      .map((part) => part.text)
      .join('\n'),
  }
}

export async function runLimits(ctx, check) {
  const { actors, spaces, assistants } = ctx
  const readerA = actors.readerA
  const travel = assistants.travel.assistantId

  await check(
    'CTX-01',
    '多轮会话可连续追问，但跨轮记忆不存在（只带当前问题与证据）',
    async () => {
      const created = await readerA.api('/conversations', {
        method: 'POST',
        status: 201,
        data: {
          assistantId: travel,
          title: `多轮上下文 ${ctx.runId ?? ''}`.trim(),
        },
      })
      const conversationId = created.data.conversationId
      const first = await ask(readerA, {
        conversationId,
        text: '北京住宿一晚最多能报多少钱？',
      })
      assert.equal(first.status, 'SUCCEEDED')
      assert.match(
        first.text,
        /680/,
        `第一轮应回答 680：${first.text.slice(0, 200)}`,
      )
      const second = await ask(readerA, {
        conversationId,
        text: '成都住宿一晚最多能报多少钱？',
      })
      assert.equal(second.status, 'SUCCEEDED')
      assert.match(
        second.text,
        /460/,
        `第二轮应按关键词回答 460：${second.text.slice(0, 240)}`,
      )
      // 设计约束：每轮只携带当前问题与检索证据，历史消息不进入模型输入。
      const memoryProbe = await ask(readerA, {
        conversationId,
        text: '我上一个问题问的是什么？',
      })
      assert.equal(memoryProbe.status, 'SUCCEEDED')
      const kinds = memoryProbe.paragraphs.map((part) => part.kind)
      const noMemory =
        kinds.includes('NO_EVIDENCE') ||
        (!memoryProbe.text.includes('成都') &&
          !memoryProbe.text.includes('北京'))
      assert(
        noMemory,
        `不应复述上一轮问题（说明历史被带入模型）：${memoryProbe.text.slice(0, 240)}`,
      )
      const messages = await readerA.api(
        `/conversations/${conversationId}/messages`,
      )
      // 判定抖动时 ask() 会在同一会话里重提，用户消息数可能多于 3；只要都落在同一会话即可。
      assert(
        messages.data.items.filter((item) => item.role === 'USER').length >= 3,
        '三轮提问都应落在同一会话里（重提会多出消息）',
      )
      return {
        conversationId,
        turns: messages.data.items.length,
        memoryKinds: kinds,
      }
    },
  )

  await check(
    'CTX-02',
    '宽问题触发长上下文检索：多文档引用且回答成功',
    async () => {
      const answer = await ask(readerA, {
        assistantId: travel,
        text: '差旅住宿标准和报销期限有什么规定？',
      })
      assert.equal(
        answer.status,
        'SUCCEEDED',
        `宽问题应答成功：${answer.failureCode}`,
      )
      const citations = answer.paragraphs.flatMap(
        (part) => part.citations ?? [],
      )
      assert(
        citations.length >= 2,
        `宽问题应带出多条引用，实际 ${citations.length} 条：${answer.text.slice(0, 200)}`,
      )
      assert(answer.text.length >= 30, '长上下文回答不应为空')
      return { citations: citations.length, chars: answer.text.length }
    },
  )

  await check(
    'GATE-01',
    '措辞不同但指向同一对象时仍能回答（报销上限 ≈ 住宿限额）',
    async () => {
      // 曾稳定复现的坏例：判定模型只看到台账里的宁波/合肥/宜昌，误判「无北京数值」。
      const answer = await ask(readerA, {
        assistantId: travel,
        text: '北京出差住宿每晚的报销上限是多少？',
      })
      assert.equal(
        answer.status,
        'SUCCEEDED',
        `应答成功：${answer.failureCode}`,
      )
      const citations = answer.paragraphs.flatMap(
        (part) => part.citations ?? [],
      )
      assert(citations.length >= 1, '应按引用回答，而不是整段无依据')
      assert.match(
        answer.text,
        /680/,
        `应给出北京 680 元：${answer.text.slice(0, 160)}`,
      )
      return { citations: citations.length, chars: answer.text.length }
    },
  )

  await check(
    'LIMIT-02',
    '超过 2000 字符的问题按参数错误返回 422',
    async () => {
      const tooLong = '差旅报销'.repeat(501)
      assert(tooLong.length > 2000)
      const refused = await readerA.api('/questions', {
        method: 'POST',
        status: 422,
        data: { assistantId: travel, text: tooLong },
      })
      expectProblem(refused, { status: 422, code: 'VALIDATION_FAILED' })
      return { chars: tooLong.length, status: refused.status }
    },
  )

  await check(
    'LIMIT-03',
    '接近上限的长问题（1900 字符）能被受理并走到终态',
    async () => {
      const base = '差旅报销需在返程后提交申请。'
      const long =
        `请阅读以下说明后回答差旅报销时限：${base.repeat(200)}`.slice(0, 1900)
      assert.equal(long.length, 1900)
      const answer = await ask(readerA, { text: long })
      assert(
        ['SUCCEEDED', 'FAILED'].includes(answer.status),
        `长问题应走到终态，实际 ${answer.status}`,
      )
      return {
        chars: long.length,
        status: answer.status,
        failureCode: answer.failureCode,
      }
    },
  )

  await check(
    'MODEL-01',
    '指定非默认模型提问：受理成功，结果要么成功要么 MODEL_UNAVAILABLE',
    async () => {
      const options = await readerA.api('/model-configs/options')
      const items = options.data.items
      assert(items.length >= 2, `需要至少两个可选模型，实际 ${items.length}`)
      const other = items.find((item) => !item.isDefault)
      assert(other, '应存在一个非默认模型可切换')
      const answer = await ask(readerA, {
        text: '差旅报销需要在返程后多少个工作日内提交？',
        modelId: other.id,
      })
      if (answer.status === 'FAILED') {
        assert.equal(
          answer.failureCode,
          'MODEL_UNAVAILABLE',
          `模型不可用时失败码应为 MODEL_UNAVAILABLE，实际 ${answer.failureCode}`,
        )
      } else {
        assert(answer.text.length > 0, '成功时应返回答案正文')
      }
      return {
        model: other.alias,
        status: answer.status,
        failureCode: answer.failureCode,
      }
    },
  )

  // 限流放在最后：命中 429 后，该账号 1 分钟内的写请求都会被拒。
  await check(
    'LIMIT-01',
    '写请求超过每分钟上限时返回 429 与 Retry-After',
    async () => {
      const maint = actors.maint
      let rejected = null
      let attempts = 0
      for (; attempts < 140; attempts += 1) {
        const result = await maint.api(`/spaces/${spaces.normal.id}/reindex`, {
          method: 'POST',
          data: {},
          status: [200, 429],
        })
        if (result.status === 429) {
          rejected = result
          break
        }
      }
      assert(rejected, `连续 ${attempts} 次写请求仍未触发限流`)
      expectProblem(rejected, { status: 429, code: 'RATE_LIMITED' })
      assert(
        rejected.headers['retry-after'],
        '429 应带 Retry-After 头，提示客户端退避',
      )
      // 限流窗口内再写一次仍应 429，验证不是偶发。
      const again = await maint.api(`/spaces/${spaces.normal.id}/reindex`, {
        method: 'POST',
        data: {},
        status: 429,
      })
      expectProblem(again, { status: 429, code: 'RATE_LIMITED' })
      return {
        attempts,
        retryAfter: rejected.headers['retry-after'],
        secondRejected: again.status,
      }
    },
  )
}
