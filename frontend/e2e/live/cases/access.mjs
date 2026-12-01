import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import process from 'node:process'
import { accounts, textFixture } from '../content.mjs'
import { expectProblem, uuidPattern } from '../client.mjs'

/**
 * 权限与越权用例集。
 *
 * 三条主线：
 * 1) 纵向越权：普通用户/维护者调用管理员接口，必须稳定返回 403 FORBIDDEN；
 * 2) 横向越权（IDOR）：用别的空间/别人的会话、引用、文档 ID 访问，统一 404 RESOURCE_NOT_FOUND，
 *    且响应体不得泄露受限关键词——404 而不是 403，是为了不暴露资源是否存在；
 * 3) 会话与账号状态：匿名、CSRF、登出、停用账号立即失效。
 *
 * 所有断言都同时核对状态码、稳定错误码与响应包装，避免「恰好返回 200」被当成通过。
 */

const beijingDay = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date())

/** 断言拒绝响应不夹带受限内容：越权检查既要状态码对，也不能有信息泄露。 */
function assertNoLeak(result, secrets, label) {
  // 只扫业务文案：requestId 是随机 UUID，可能偶然包含 873 这类短数字，不能算泄露。
  const rest = { ...(result.data ?? {}) }
  delete rest.requestId
  const body = JSON.stringify(rest)
  for (const secret of secrets) {
    assert(
      !body.includes(secret),
      `${label} 的拒绝响应泄露了受限内容「${secret}」`,
    )
  }
}

export async function runAccessControl(ctx, check) {
  const { admin, actors, users, spaces, docs, published } = ctx
  const { maint, readerA, readerB, outsider, creator } = actors
  const normal = spaces.normal
  const restricted = spaces.restricted
  const restrictedDoc = docs.restricted[0]
  const normalDoc = docs.normal.find((doc) => doc.name.includes('v2.1'))
  const restrictedRequest = published.restricted.requestId
  const secrets = ['873', '高原设备验收', '海外驻点例外']

  // ── 纵向越权：管理员接口对普通用户与维护者一律 403 ───────────────
  const adminEndpoints = [
    ['AUTHZ-V01', '读取用户列表', 'GET', '/users', undefined],
    [
      'AUTHZ-V02',
      '创建本地账号',
      'POST',
      '/users',
      {
        username: `x_${randomUUID().slice(0, 8)}`,
        displayName: '越权创建',
        password: 'ValidPass123',
        roles: ['SYSTEM_ADMIN'],
      },
    ],
    [
      'AUTHZ-V03',
      '修改他人启用状态与角色',
      'PUT',
      `/users/${users.readerB.userId}/access`,
      { enabled: false, roles: ['USER'], canCreateSpace: false },
    ],
    [
      'AUTHZ-V04',
      '重置他人密码',
      'POST',
      `/users/${users.readerB.userId}/credential`,
      { password: 'HmewfKtws835' },
    ],
    ['AUTHZ-V05', '读取全局设置', 'GET', '/settings/global', undefined],
    [
      'AUTHZ-V06',
      '写入全局设置',
      'PUT',
      '/settings/global',
      {
        defaultModelId: null,
        templateId: null,
        contextLimit: 10,
        usageReportEnabled: true,
      },
    ],
    [
      'AUTHZ-V07',
      '读取空间成员',
      'GET',
      `/spaces/${normal.id}/members`,
      undefined,
    ],
    [
      'AUTHZ-V08',
      '修改空间成员权限',
      'PUT',
      `/spaces/${normal.id}/members/${users.readerB.userId}`,
      { canRead: false, canMaintain: true },
    ],
    [
      'AUTHZ-V09',
      '读取他人空间授权',
      'GET',
      `/users/${users.readerB.userId}/space-memberships`,
      undefined,
    ],
    [
      'AUTHZ-V10',
      '覆盖他人空间授权',
      'PUT',
      `/users/${users.readerB.userId}/space-memberships`,
      {
        memberships: [
          { spaceId: restricted.id, canRead: true, canMaintain: true },
        ],
      },
    ],
    [
      'AUTHZ-V11',
      '审核发布申请',
      'POST',
      `/publish-requests/${normal.publication.requestId}/decision`,
      { decision: 'APPROVE' },
    ],
    [
      'AUTHZ-V12',
      '撤回当前发布',
      'POST',
      `/spaces/${normal.id}/withdrawals`,
      {
        expectedPublicationId: normal.publication.publicationId,
        reason: '越权撤回',
      },
    ],
    ['AUTHZ-V13', '创建助手', 'POST', '/assistants', { name: '越权助手' }],
    [
      'AUTHZ-V14',
      '以管理模式读取助手',
      'GET',
      '/assistants?management=true',
      undefined,
    ],
    [
      'AUTHZ-V15',
      '读取全员用量排行',
      'GET',
      `/usage/ranking?period=DAY&date=${beijingDay}`,
      undefined,
    ],
    [
      'AUTHZ-V16',
      '读取全员空间用量',
      'GET',
      `/usage/spaces?period=DAY&date=${beijingDay}`,
      undefined,
    ],
    [
      'AUTHZ-V17',
      '读取全员用量汇总',
      'GET',
      `/usage?period=DAY&date=${beijingDay}&allUsers=true`,
      undefined,
    ],
    [
      'AUTHZ-V18',
      '新增模型配置',
      'POST',
      '/model-configs',
      {
        alias: `越权模型 ${randomUUID().slice(0, 6)}`,
        credentialRef: 'vault:magpie',
        baseUrl: 'http://127.0.0.1:3425/v1',
        modelName: 'auto/deepseek-v4.1-flash',
      },
    ],
  ]
  const verticalActors = [
    ['读者甲', readerA, 'AUTHZ-VA'],
    ['维护者', maint, 'AUTHZ-VM'],
  ]
  for (const [label, actor, idPrefix] of verticalActors) {
    for (const [id, title, method, path, body] of adminEndpoints) {
      await check(
        `${idPrefix}${id.slice(-2)}`,
        `${label}调用管理员接口被拒：${title}`,
        async () => {
          const denied = await actor.api(path, {
            method,
            data: body,
            status: 403,
          })
          expectProblem(denied, { status: 403, code: 'FORBIDDEN' })
          return { path, status: denied.status, code: denied.data.code }
        },
      )
    }
  }

  // ── 维护者能做什么、不能做什么 ───────────────────────────────
  const maintainLevel = [
    [
      'AUTHZ-M01',
      '读者甲上传文档',
      readerA,
      'post',
      `/spaces/${normal.id}/imports`,
    ],
    [
      'AUTHZ-M02',
      '读者甲读取草稿',
      readerA,
      'get',
      `/spaces/${normal.id}/draft`,
    ],
    [
      'AUTHZ-M03',
      '读者甲替换草稿',
      readerA,
      'put',
      `/spaces/${normal.id}/draft`,
    ],
    [
      'AUTHZ-M04',
      '读者甲提交发布申请',
      readerA,
      'post',
      `/spaces/${normal.id}/publish-requests`,
    ],
    [
      'AUTHZ-M05',
      '读者甲触发重建索引',
      readerA,
      'post',
      `/spaces/${normal.id}/reindex`,
    ],
  ]
  for (const [id, title, actor, method, path] of maintainLevel) {
    await check(id, title, async () => {
      const base = { method }
      if (path.endsWith('/imports')) {
        // 带上真实文件：没有 multipart 会被参数层当成 500，测不到鉴权分支。
        base.files = [
          textFixture(
            `forbidden-${randomUUID().slice(0, 6)}.txt`,
            '越权上传样本',
          ),
        ]
      }
      if (path.endsWith('/draft') && method === 'put')
        base.data = { entries: [] }
      if (path.endsWith('/publish-requests')) base.data = {}
      // 权限先于 If-Match：无权的人应拿到 403，而不是 428 的版本提示。
      const denied = await actor.api(path, { ...base, status: 403 })
      expectProblem(denied, { status: 403, code: 'FORBIDDEN' })
      return { path, status: denied.status, code: denied.data.code }
    })
  }

  await check(
    'AUTHZ-M07',
    '缺少 multipart 文件的导入请求按参数错误返回 400',
    async () => {
      const result = await readerA.api(`/spaces/${normal.id}/imports`, {
        method: 'POST',
        status: 400,
      })
      expectProblem(result, { status: 400, code: 'INVALID_REQUEST' })
      return { status: result.status }
    },
  )

  await check(
    'AUTHZ-M06',
    '维护者审核自己空间的申请也会被拒（不能既提交又审核）',
    async () => {
      const denied = await maint.api(
        `/publish-requests/${normal.publication.requestId}/decision`,
        {
          method: 'POST',
          data: { decision: 'APPROVE' },
          status: 403,
        },
      )
      expectProblem(denied, { status: 403, code: 'FORBIDDEN' })
      return { requestId: normal.publication.requestId }
    },
  )

  // ── 建空间：没有 canCreateSpace 的用户一律 403，被显式授权的用户可建 ──
  await check(
    'AUTHZ-V19',
    '读者甲无 canCreateSpace，创建空间被拒',
    async () => {
      const denied = await readerA.api('/spaces', {
        method: 'POST',
        data: {
          name: `越权空间 ${randomUUID().slice(0, 6)}`,
          department: null,
        },
        status: 403,
      })
      expectProblem(denied, { status: 403, code: 'FORBIDDEN' })
      return { code: denied.data.code }
    },
  )

  await check(
    'AUTHZ-V20',
    '维护者同样没有 canCreateSpace，创建空间被拒',
    async () => {
      const denied = await maint.api('/spaces', {
        method: 'POST',
        data: {
          name: `越权空间 ${randomUUID().slice(0, 6)}`,
          department: null,
        },
        status: 403,
      })
      expectProblem(denied, { status: 403, code: 'FORBIDDEN' })
      return { code: denied.data.code }
    },
  )

  await check(
    'AUTHZ-V21',
    '被授予 canCreateSpace 的用户可以创建空间，并成为所有者',
    async () => {
      const created = await creator.api('/spaces', {
        method: 'POST',
        status: 201,
        data: {
          name: `创建权限验证 ${randomUUID().slice(0, 6)}`,
          department: '财务运营部',
        },
      })
      const spaceId = created.data.spaceId ?? created.data.id
      assert(spaceId, '创建空间应返回空间标识')
      assert.equal(created.data.canMaintain, true, '创建者应有维护权限')
      assert.equal(created.data.canRead, true, '创建者应有读取权限')
      // 回填给后续用例：删除/清理不在本轮范围，保留可追溯证据。
      ctx.spaces.created = {
        ...created.data,
        id: spaceId,
        name: created.data.name,
      }
      const listed = await creator.api(
        '/spaces?q=' + encodeURIComponent(created.data.name),
      )
      assert(
        listed.data.items.some((item) => item.spaceId === spaceId),
        '应能在自己的空间列表里看到',
      )
      return { spaceId, name: created.data.name }
    },
  )

  await check(
    'AUTHZ-V22',
    '管理员读取管理侧全量数据：用户、设置、助手、排行、成员',
    async () => {
      // 用户列表最多 50 条；本轮账号可能排在后面，用用户名精确检索再核对。
      const usersPage = await admin.api(
        `/users?q=${encodeURIComponent(accounts.readerA.displayName)}`,
      )
      assert(
        usersPage.data.total >= 1,
        `按用户名检索应能查到本轮账号，实际 total=${usersPage.data.total}`,
      )
      assert(
        usersPage.data.items.some(
          (item) => item.userId === users.readerA.userId,
        ),
        '用户列表应包含本轮读者账号',
      )
      const settings = await admin.api('/settings/global')
      assert.equal(typeof settings.data.revision, 'number')
      const assistants = await admin.api('/assistants?management=true')
      assert(
        assistants.data.items.some(
          (item) => item.assistantId === ctx.assistants.travel.assistantId,
        ),
        '管理模式应能看到本轮助手',
      )
      const ranking = await admin.api(
        `/usage/ranking?period=DAY&date=${beijingDay}`,
      )
      assert(Array.isArray(ranking.data.items))
      const members = await admin.api(`/spaces/${normal.id}/members`)
      assert(
        members.data.items.some((item) => item.userId === users.maint.userId),
        '成员列表应包含维护者',
      )
      return { users: usersPage.data.total, members: members.data.total }
    },
  )

  await check(
    'AUTHZ-V23',
    '发布申请列表的数据范围：维护者只看到自己提交的申请',
    async () => {
      const own = await maint.api('/publish-requests?limit=50')
      assert(own.data.total >= 1, '维护者应至少看到自己提交的一条申请')
      for (const item of own.data.items) {
        assert.equal(
          item.submittedBy,
          maint.me.userId,
          '维护者不应看到他人提交的申请',
        )
        assert.notEqual(
          item.requestId,
          restrictedRequest,
          '维护者不应看到受限空间的申请',
        )
      }
      const all = await admin.api('/publish-requests?limit=50')
      assert(
        all.data.items.some((item) => item.requestId === restrictedRequest),
        '管理员应看到全部申请',
      )
      return { ownTotal: own.data.total, adminTotal: all.data.total }
    },
  )

  // ── 横向越权（IDOR）：拿别人的 ID 访问，一律 404 且不泄露内容 ─────────
  const idorCases = [
    [
      'AUTHZ-H01',
      '读者乙读取未授权空间详情',
      readerB,
      `/spaces/${restricted.id}`,
    ],
    [
      'AUTHZ-H02',
      '读者乙检索未授权空间',
      readerB,
      `/spaces/${restricted.id}/search?q=873`,
    ],
    [
      'AUTHZ-H03',
      '读者乙读取未授权空间草稿',
      readerB,
      `/spaces/${restricted.id}/draft`,
    ],
    [
      'AUTHZ-H04',
      '读者乙读取未授权文档预览',
      readerB,
      `/spaces/${restricted.id}/documents/${restrictedDoc.documentVersionId}`,
    ],
    [
      'AUTHZ-H05',
      '读者乙读取未授权发布申请',
      readerB,
      `/publish-requests/${restrictedRequest}`,
    ],
    [
      'AUTHZ-H06',
      '读者乙读取未授权申请的冻结文档',
      readerB,
      `/publish-requests/${restrictedRequest}/documents/${restrictedDoc.documentVersionId}`,
    ],
    [
      'AUTHZ-H07',
      '读者乙用差旅空间路径套取受限文档（空间与文档不匹配）',
      readerB,
      `/spaces/${normal.id}/documents/${restrictedDoc.documentVersionId}`,
    ],
    [
      'AUTHZ-H08',
      '维护者读取未授权空间详情',
      maint,
      `/spaces/${restricted.id}`,
    ],
    [
      'AUTHZ-H09',
      '维护者读取未授权空间草稿',
      maint,
      `/spaces/${restricted.id}/draft`,
    ],
    [
      'AUTHZ-H10',
      '维护者读取未授权空间发布申请列表',
      maint,
      `/spaces/${restricted.id}/publish-requests`,
    ],
    ['AUTHZ-H11', '范围外读者读取差旅空间', outsider, `/spaces/${normal.id}`],
    [
      'AUTHZ-H12',
      '范围外读者预览差旅文档',
      outsider,
      `/spaces/${normal.id}/documents/${normalDoc.documentVersionId}`,
    ],
  ]
  for (const [id, title, actor, path] of idorCases) {
    await check(id, title, async () => {
      // 非成员（非管理员）一律 404，不暴露空间存在性；成员无权限才走 403。
      const denied = await actor.api(path, { status: 404 })
      expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      assertNoLeak(denied, secrets, title)
      return { path, status: denied.status, code: denied.data.code }
    })
  }

  await check(
    'AUTHZ-H13',
    '读者乙下载未授权空间的原件被拒且不泄露字节',
    async () => {
      const denied = await readerB.blob(
        `/spaces/${restricted.id}/documents/${restrictedDoc.documentVersionId}/content`,
        404,
      )
      expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { status: denied.status }
    },
  )

  await check('AUTHZ-H14', '范围外读者下载差旅原件被拒', async () => {
    const denied = await outsider.blob(
      `/spaces/${normal.id}/documents/${normalDoc.documentVersionId}/content`,
      404,
    )
    expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    return { status: denied.status }
  })

  await check(
    'AUTHZ-H15',
    '非法与不存在的空间 ID：400 与 404 分得清，且不落 500',
    async () => {
      const malformed = await readerA.api('/spaces/not-a-uuid', { status: 400 })
      expectProblem(malformed, { status: 400, code: 'INVALID_REQUEST' })
      const missing = await readerA.api(`/spaces/${randomUUID()}`, {
        status: 404,
      })
      expectProblem(missing, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { malformed: malformed.status, missing: missing.status }
    },
  )

  await check(
    'AUTHZ-H16',
    '读者尝试读取他人会话与问题（会话按本人隔离，管理员也不例外）',
    async () => {
      const conversationId = ctx.state.kb01.conversationId
      const questionId = ctx.state.kb01.questionId
      for (const actor of [readerB, admin]) {
        for (const path of [
          `/conversations/${conversationId}`,
          `/conversations/${conversationId}/messages`,
          `/questions/${questionId}`,
        ]) {
          const denied = await actor.api(path, { status: 404 })
          expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
        }
      }
      return { conversationId, questionId }
    },
  )

  await check(
    'AUTHZ-H17',
    '读者读取他人答案里的引用被拒（引用 ID 不是访问凭证）',
    async () => {
      const citationId = ctx.state.kb01.citations[0]?.citationId
      assert(citationId, '前置问答应产生至少一条引用')
      for (const path of [
        `/citations/${citationId}`,
        `/citations/${citationId}/content`,
      ]) {
        const denied = await readerB.api(path, { status: 404 })
        expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      }
      const blob = await readerB.blob(`/citations/${citationId}/content`, 404)
      expectProblem(blob, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { citationId }
    },
  )

  await check(
    'AUTHZ-H18',
    '助手绑定不授予权限：读者看到的绑定只保留自己有权限的空间',
    async () => {
      const visible = await readerB.api('/assistants?limit=50')
      const station = visible.data.items.find(
        (item) => item.assistantId === ctx.assistants.station.assistantId,
      )
      assert(station, '助手同时绑定了差旅空间，读者乙应能在列表里看到它')
      const visibleBindings = station.bindings ?? []
      assert(
        !visibleBindings.some((binding) => binding.spaceId === restricted.id),
        '读者乙不应看到受限空间的绑定（空间名也不能泄露）',
      )
      const management = await admin.api(
        `/assistants?management=true&limit=50&q=${encodeURIComponent(ctx.assistants.station.name)}`,
      )
      const managed = (management.data.items ?? []).find(
        (item) => item.assistantId === ctx.assistants.station.assistantId,
      )
      assert(managed, '管理侧应能看到新助手（检查列表分页或会话是否失效）')
      assert(
        (managed.bindings ?? []).some(
          (binding) => binding.spaceId === restricted.id,
        ),
        '管理侧应保留完整绑定，证明只是按权限过滤而非丢失配置',
      )
      return {
        readerBindings: visibleBindings.map((binding) => binding.spaceName),
        adminBindings: (managed.bindings ?? []).map(
          (binding) => binding.spaceName,
        ),
      }
    },
  )

  await check(
    'AUTHZ-H19',
    '显式指定越权检索范围在受理阶段即被拒绝',
    async () => {
      const denied = await readerB.api('/questions', {
        method: 'POST',
        status: 404,
        data: {
          assistantId: ctx.assistants.station.assistantId,
          text: '海外高原设备验收专项的驻点津贴是多少？',
          requestedSpaceIds: [restricted.id],
        },
      })
      expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { status: denied.status }
    },
  )

  await check(
    'AUTHZ-H20',
    '普通用户不能使用 draft/latest 内容来源（published 允许）',
    async () => {
      for (const source of ['draft', 'latest']) {
        const denied = await readerA.api(
          `/spaces/${normal.id}/search?q=%E8%B4%B9%E7%94%A8%E5%88%86%E6%91%8A&source=${source}`,
          { status: 422 },
        )
        expectProblem(denied, { status: 422, code: 'VALIDATION_FAILED' })
      }
      const published = await readerA.api(
        `/spaces/${normal.id}/search?q=%E8%B4%B9%E7%94%A8%E5%88%86%E6%91%8A&source=published`,
      )
      assert.equal(published.data.contentSource, 'PUBLISHED')
      const adminDraft = await admin.api(
        `/spaces/${normal.id}/search?q=%E8%B4%B9%E7%94%A8%E5%88%86%E6%91%8A&source=draft`,
      )
      assert.equal(adminDraft.data.contentSource, 'DRAFT')
      return {
        readerStatus: 422,
        readerSource: published.data.contentSource,
        adminSource: adminDraft.data.contentSource,
      }
    },
  )

  // ── 会话与账号状态 ────────────────────────────────────────
  await check(
    'AUTHZ-S01',
    '匿名访问业务接口统一 401，并返回 problem+json',
    async () => {
      const { createActor } = await import('../client.mjs')
      const anonymous = await createActor('匿名')
      try {
        for (const path of [
          '/spaces',
          '/assistants',
          '/conversations',
          `/questions/${randomUUID()}`,
        ]) {
          const denied = await anonymous.api(path, { status: 401 })
          expectProblem(denied, { status: 401, code: 'UNAUTHENTICATED' })
        }
        return { checked: 4 }
      } finally {
        await anonymous.close()
      }
    },
  )

  await check(
    'AUTHZ-S02',
    '匿名写请求先过 CSRF：无令牌 403，带令牌仍 401',
    async () => {
      const { createActor } = await import('../client.mjs')
      const anonymous = await createActor('匿名写')
      try {
        const noToken = await anonymous.api('/questions', {
          method: 'POST',
          skipCsrf: true,
          data: { text: '匿名提问' },
          status: 403,
        })
        expectProblem(noToken, { status: 403, code: 'CSRF_INVALID' })
        const withToken = await anonymous.api('/questions', {
          method: 'POST',
          data: { text: '匿名提问' },
          status: 401,
        })
        expectProblem(withToken, { status: 401, code: 'UNAUTHENTICATED' })
        return { noToken: noToken.status, withToken: withToken.status }
      } finally {
        await anonymous.close()
      }
    },
  )

  await check(
    'AUTHZ-S03',
    '已登录用户缺少或伪造 CSRF 令牌的写请求被拒',
    async () => {
      const noToken = await readerA.api('/conversations', {
        method: 'POST',
        skipCsrf: true,
        data: { title: '缺令牌' },
        status: 403,
      })
      expectProblem(noToken, { status: 403, code: 'CSRF_INVALID' })
      const forged = await readerA.api('/conversations', {
        method: 'POST',
        skipCsrf: true,
        headers: { 'X-CSRF-TOKEN': randomUUID() },
        data: { title: '伪造令牌' },
        status: 403,
      })
      expectProblem(forged, { status: 403, code: 'CSRF_INVALID' })
      return { noToken: noToken.status, forged: forged.status }
    },
  )

  await check(
    'AUTHZ-S04',
    '停用账号后既有会话立即失去访问权限，重新登录同样被拒',
    async () => {
      const disabled = await admin.api(`/users/${users.temp.userId}/access`, {
        method: 'PUT',
        data: { enabled: false, roles: ['USER'], canCreateSpace: false },
      })
      assert.equal(disabled.data.enabled, false)
      const denied = await actors.temp.api('/spaces', { status: 403 })
      expectProblem(denied, { status: 403, code: 'ACCOUNT_DISABLED' })
      const me = await actors.temp.api('/auth/me', { status: 403 })
      assert.equal(me.data.code, 'ACCOUNT_DISABLED')
      const { accounts } = await import('../content.mjs')
      const blocked = await (async () => {
        const csrf = await actors.temp.api('/auth/csrf')
        const captcha = await actors.temp.api('/auth/captcha')
        return actors.temp.raw('/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-CSRF-TOKEN': csrf.data.token,
          },
          data: JSON.stringify({
            username: accounts.temp.username,
            password: accounts.temp.password,
            captchaId: captcha.data.captchaId,
            captchaCode: process.env.E2E_CAPTCHA_CODE ?? 'E2E7',
          }),
        })
      })()
      assert.equal(blocked.status, 403, '停用账号即使密码正确也不能登录')
      assert.equal(blocked.body.code, 'ACCOUNT_DISABLED')
      // 恢复启用，避免给当前库留下一个永久停用账号。
      const restored = await admin.api(`/users/${users.temp.userId}/access`, {
        method: 'PUT',
        data: { enabled: true, roles: ['USER'], canCreateSpace: false },
      })
      assert.equal(restored.data.enabled, true)
      assert.equal(
        (await actors.temp.api('/auth/me')).data.userId,
        users.temp.userId,
      )
      return { userId: users.temp.userId, blocked: blocked.status }
    },
  )

  await check(
    'AUTHZ-S05',
    '登出后会话立即失效，受保护接口回到 401',
    async () => {
      const fresh = await (async () => {
        const { createActor, login } = await import('../client.mjs')
        const { accounts } = await import('../content.mjs')
        const actor = await createActor('登出验证')
        await login(actor, accounts.outsider)
        return actor
      })()
      try {
        assert.equal(
          (await fresh.api('/auth/me')).data.userId,
          users.outsider.userId,
        )
        const logout = await fresh.context.fetch('/api/v1/auth/logout', {
          method: 'POST',
          headers: {
            'X-CSRF-TOKEN': (await fresh.api('/auth/csrf')).data.token,
          },
        })
        assert.equal(logout.status(), 204)
        const denied = await fresh.api('/auth/me', { status: 401 })
        expectProblem(denied, { status: 401, code: 'UNAUTHENTICATED' })
        return { logout: 204 }
      } finally {
        await fresh.close()
      }
    },
  )

  await check(
    'AUTHZ-S06',
    '登录失败与验证码错误返回稳定错误码，且不区分账号是否存在',
    async () => {
      const { createActor } = await import('../client.mjs')
      const { accounts } = await import('../content.mjs')
      const probe = await createActor('登录失败验证')
      try {
        const captcha = await probe.api('/auth/captcha')
        const csrf = await probe.api('/auth/csrf')
        const wrongCaptcha = await probe.raw('/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-CSRF-TOKEN': csrf.data.token,
          },
          data: JSON.stringify({
            username: accounts.outsider.username,
            password: accounts.outsider.password,
            captchaId: captcha.data.captchaId,
            captchaCode: 'ZZZZ',
          }),
        })
        assert.equal(wrongCaptcha.status, 400)
        assert.equal(wrongCaptcha.body.code, 'INVALID_CAPTCHA')
        // 同一题面不能复用：即使这次填对也应作废。
        const reused = await probe.raw('/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-CSRF-TOKEN': csrf.data.token,
          },
          data: JSON.stringify({
            username: accounts.outsider.username,
            password: accounts.outsider.password,
            captchaId: captcha.data.captchaId,
            captchaCode: process.env.E2E_CAPTCHA_CODE ?? 'E2E7',
          }),
        })
        assert.equal(reused.status, 400)
        assert.equal(reused.body.code, 'INVALID_CAPTCHA')
        // 正确验证码 + 错密码：401 INVALID_CREDENTIALS，与「账号不存在」同一出口。
        const validCaptcha = await probe.api('/auth/captcha')
        const badPassword = await probe.raw('/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-CSRF-TOKEN': csrf.data.token,
          },
          data: JSON.stringify({
            username: accounts.outsider.username,
            password: 'Wrong-Password-123',
            captchaId: validCaptcha.data.captchaId,
            captchaCode: process.env.E2E_CAPTCHA_CODE ?? 'E2E7',
          }),
        })
        assert.equal(badPassword.status, 401)
        assert.equal(badPassword.body.code, 'INVALID_CREDENTIALS')
        const unknown = await probe.api('/auth/captcha')
        const noSuchUser = await probe.raw('/auth/login', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-CSRF-TOKEN': csrf.data.token,
          },
          data: JSON.stringify({
            username: `nobody_${randomUUID().slice(0, 8)}`,
            password: 'Wrong-Password-123',
            captchaId: unknown.data.captchaId,
            captchaCode: process.env.E2E_CAPTCHA_CODE ?? 'E2E7',
          }),
        })
        assert.equal(noSuchUser.status, 401)
        assert.equal(noSuchUser.body.code, 'INVALID_CREDENTIALS')
        return {
          wrongCaptcha: 400,
          reused: 400,
          badPassword: 401,
          unknownUser: 401,
        }
      } finally {
        await probe.close()
      }
    },
  )

  await check(
    'AUTHZ-S07',
    '非法路径与非法 UUID 参数被参数层拦下（400），不落到 500',
    async () => {
      const cases = [
        `/spaces/${randomUUID()}/documents/not-a-uuid`,
        `/publish-requests/not-a-uuid`,
        `/conversations/${randomUUID()}/messages/extra`,
      ]
      const results = []
      for (const path of cases) {
        const result = await readerA.api(path, { status: [400, 404] })
        assert([400, 404].includes(result.status))
        assert.equal(typeof result.data.code, 'string')
        results.push({ path, status: result.status })
      }
      assert(results.every((item) => item.status !== 500))
      return results
    },
  )

  await check(
    'AUTHZ-S08',
    'UUID 形状校验：合法 UUID 才会进入业务查询',
    async () => {
      assert(uuidPattern.test(randomUUID()))
      const result = await readerA.api(`/conversations/${randomUUID()}`, {
        status: 404,
      })
      expectProblem(result, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { status: result.status }
    },
  )
}

/**
 * 撤权（KB08 前半）：读者甲先拿到例外口径的答案与引用，
 * 管理员撤销其空间读取权限后，历史答案段落被屏蔽、旧引用与原件全部 404。
 */
export async function runRevocation(ctx, check) {
  const { admin, actors, users, spaces } = ctx
  const revokeSpace = spaces.revoke
  const answered = ctx.state.revokeAnswer
  assert(answered, '撤权用例依赖先行完成一次例外口径问答')

  await check(
    'AUTHZ-R01',
    '撤权前：读者甲可以直接读取该空间并检索到正文',
    async () => {
      const space = await actors.readerA.api(`/spaces/${revokeSpace.id}`)
      assert.equal(space.data.canRead, true)
      const search = await actors.readerA.api(
        `/spaces/${revokeSpace.id}/search?q=${encodeURIComponent('例外审批')}`,
      )
      assert.equal(search.data.status, 'READY')
      return { status: search.data.status, items: search.data.items.length }
    },
  )

  await check(
    'AUTHZ-R02',
    '管理员撤销空间读取权限（canRead/canMaintain 全 false）',
    async () => {
      const updated = await admin.api(
        `/spaces/${revokeSpace.id}/members/${users.readerA.userId}`,
        {
          method: 'PUT',
          data: { canRead: false, canMaintain: false },
        },
      )
      assert.equal(updated.data.canRead, false)
      assert.equal(updated.data.canMaintain, false)
      return { canRead: updated.data.canRead }
    },
  )

  await check(
    'AUTHZ-R03',
    '撤权后空间与检索立即不可见（404，不泄露存在性）',
    async () => {
      const space = await actors.readerA.api(`/spaces/${revokeSpace.id}`, {
        status: 404,
      })
      expectProblem(space, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      const search = await actors.readerA.api(
        `/spaces/${revokeSpace.id}/search?q=${encodeURIComponent('例外审批')}`,
        { status: 404 },
      )
      expectProblem(search, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { status: 404 }
    },
  )

  await check(
    'AUTHZ-R04',
    '撤权后历史答案不返回受限原文，依赖段被屏蔽',
    async () => {
      const question = await actors.readerA.api(
        `/questions/${answered.questionId}`,
      )
      assert.equal(question.data.status, 'SUCCEEDED')
      const visible = question.data.paragraphs.filter(
        (part) => part.status === 'VISIBLE',
      )
      const masked = question.data.paragraphs.filter(
        (part) => part.status === 'MASKED',
      )
      assert(
        masked.length > 0,
        `应至少有一段被屏蔽，实际 ${JSON.stringify(question.data.paragraphs)}`,
      )
      assert.equal(masked[0].code, 'SOURCE_UNAVAILABLE')
      for (const part of visible) {
        assert(
          !part.text.includes(answered.keyFact),
          '被屏蔽段落的原文不得出现在可见段落里',
        )
      }
      const messages = await actors.readerA.api(
        `/conversations/${answered.conversationId}/messages`,
      )
      assert(
        messages.data.items.some((item) =>
          item.paragraphs?.some((part) => part.status === 'MASKED'),
        ),
      )
      return { masked: masked.length, visible: visible.length }
    },
  )

  await check('AUTHZ-R05', '撤权后旧引用与原件访问被拒', async () => {
    const citation = answered.citations[0]
    assert(citation, '撤权前应已产生引用')
    const denied = await actors.readerA.api(
      `/citations/${citation.citationId}`,
      { status: 404 },
    )
    expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    const blob = await actors.readerA.blob(
      `/citations/${citation.citationId}/content`,
      404,
    )
    expectProblem(blob, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    const doc = await actors.readerA.api(
      `/spaces/${revokeSpace.id}/documents/${citation.documentVersionId}`,
      { status: 404 },
    )
    expectProblem(doc, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    return { citationId: citation.citationId }
  })

  await check(
    'AUTHZ-R06',
    '管理员不受撤权影响，仍可检索到该空间内容',
    async () => {
      const search = await admin.api(
        `/spaces/${revokeSpace.id}/search?q=${encodeURIComponent('例外审批')}`,
      )
      assert.equal(search.data.status, 'READY')
      return { items: search.data.items.length }
    },
  )
}

/**
 * 撤回（KB08 后半）：撤回当前发布后，普通读者失去检索与预览，
 * 历史回答的依赖段被屏蔽，旧引用与原件 404；管理员仍可用 latest 读最近一次快照。
 */
export async function runWithdrawal(ctx, check) {
  const { admin, actors, spaces, published } = ctx
  const withdrawSpace = spaces.withdraw
  const answered = ctx.state.withdrawAnswer
  assert(answered, '撤回用例依赖先行完成一次驻点补贴问答')

  await check('AUTHZ-W01', '撤回前：读者甲的检索与预览都可读', async () => {
    const search = await actors.readerA.api(
      `/spaces/${withdrawSpace.id}/search?q=${encodeURIComponent('驻点交通')}`,
    )
    assert.equal(search.data.contentSource, 'PUBLISHED')
    const doc = await actors.readerA.api(
      `/spaces/${withdrawSpace.id}/documents/${answered.citations[0].documentVersionId}`,
    )
    assert.equal(doc.data.status, 'READY')
    return { contentSource: search.data.contentSource }
  })

  await check(
    'AUTHZ-W02',
    '管理员撤回发布：返回新代次，当前发布指针清空',
    async () => {
      const publicationId = published.withdraw.publicationId
      const withdrawn = await admin.api(
        `/spaces/${withdrawSpace.id}/withdrawals`,
        {
          method: 'POST',
          data: {
            expectedPublicationId: publicationId,
            reason: '补贴口径暂停执行，撤回核对',
          },
        },
      )
      assert.equal(withdrawn.data.spaceId, withdrawSpace.id)
      assert(withdrawn.data.epoch >= 1)
      const space = await admin.api(`/spaces/${withdrawSpace.id}`)
      assert.equal(
        space.data.currentPublicationId,
        null,
        '撤回后当前发布指针应为空',
      )
      return { epoch: withdrawn.data.epoch, publicationId }
    },
  )

  await check(
    'AUTHZ-W03',
    '用旧发布 ID 再次撤回返回 409（乐观并发保护）',
    async () => {
      const conflict = await admin.api(
        `/spaces/${withdrawSpace.id}/withdrawals`,
        {
          method: 'POST',
          status: 409,
          data: {
            expectedPublicationId: published.withdraw.publicationId,
            reason: '重复撤回',
          },
        },
      )
      expectProblem(conflict, { status: 409, code: 'STATE_CONFLICT' })
      return { status: conflict.status }
    },
  )

  await check('AUTHZ-W04', '撤回后普通读者检索与预览均为 404', async () => {
    const search = await actors.readerA.api(
      `/spaces/${withdrawSpace.id}/search?q=${encodeURIComponent('驻点交通')}`,
      { status: 404 },
    )
    expectProblem(search, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    const doc = await actors.readerA.api(
      `/spaces/${withdrawSpace.id}/documents/${answered.citations[0].documentVersionId}`,
      { status: 404 },
    )
    expectProblem(doc, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    return { status: 404 }
  })

  await check('AUTHZ-W05', '撤回后旧引用与原文下载被拒', async () => {
    const citation = answered.citations[0]
    const denied = await actors.readerA.api(
      `/citations/${citation.citationId}`,
      { status: 404 },
    )
    expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    const blob = await actors.readerA.blob(
      `/citations/${citation.citationId}/content`,
      404,
    )
    expectProblem(blob, { status: 404, code: 'RESOURCE_NOT_FOUND' })
    return { citationId: citation.citationId }
  })

  await check(
    'AUTHZ-W06',
    '撤回后历史答案的依赖段被屏蔽，不再显示原文',
    async () => {
      const question = await actors.readerA.api(
        `/questions/${answered.questionId}`,
      )
      const masked = question.data.paragraphs.filter(
        (part) => part.status === 'MASKED',
      )
      assert(
        masked.length > 0,
        `应至少有一段被屏蔽：${JSON.stringify(question.data.paragraphs)}`,
      )
      const visibleText = question.data.paragraphs
        .filter((part) => part.status === 'VISIBLE')
        .map((part) => part.text)
        .join('\n')
      assert(!visibleText.includes('50 元/天'), '撤回后不得再显示原文金额')
      return { masked: masked.length }
    },
  )

  await check(
    'AUTHZ-W07',
    '管理员可用 source=latest 读取已撤回快照，内容来源标记为 WITHDRAWN',
    async () => {
      const search = await admin.api(
        `/spaces/${withdrawSpace.id}/search?q=${encodeURIComponent('驻点交通')}&source=latest`,
      )
      assert.equal(search.data.status, 'READY')
      assert.equal(search.data.contentSource, 'WITHDRAWN')
      return {
        contentSource: search.data.contentSource,
        items: search.data.items.length,
      }
    },
  )

  await check(
    'AUTHZ-W08',
    '撤回后只读文档清单：读者 404，管理员得到空清单',
    async () => {
      const refused = await actors.readerA.api(
        `/spaces/${withdrawSpace.id}/documents`,
        { status: 404 },
      )
      expectProblem(refused, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      const adminList = await admin.api(`/spaces/${withdrawSpace.id}/documents`)
      assert.equal(adminList.data.total, 0, '撤回后当前发布为空，清单应为空')
      assert.deepEqual(adminList.data.items, [])
      return { reader: refused.status, adminTotal: adminList.data.total }
    },
  )
}
