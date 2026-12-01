import assert from 'node:assert/strict'
import { poll } from './client.mjs'
import {
  accounts,
  documentPlan,
  loadFixtures,
  runId,
  spaces,
  textFixture,
} from './content.mjs'

/**
 * 数据准备层：全部通过真实接口写入当前数据库，不直接改表。
 * 这样既验证了管理侧接口，也让页面、API 与服务端读回三处看到同一份数据。
 */

/** 创建本地账号；角色默认为普通用户，权限提升走单独接口。 */
export async function createUser(admin, spec, roles = ['USER']) {
  const created = await admin.api('/users', {
    method: 'POST',
    status: 201,
    data: {
      username: spec.username,
      displayName: spec.displayName,
      password: spec.password,
      roles,
    },
  })
  return created.data
}

/** 设置账号启用状态与系统角色（含 canCreateSpace）。 */
export async function setUserAccess(
  admin,
  userId,
  { enabled, roles, canCreateSpace },
) {
  const updated = await admin.api(`/users/${userId}/access`, {
    method: 'PUT',
    data: { enabled, roles, canCreateSpace },
  })
  return updated.data
}

/** 创建知识空间；返回空间详情（含 id 与发布状态）。 */
export async function createSpace(admin, spec) {
  const created = await admin.api('/spaces', {
    method: 'POST',
    status: 201,
    data: { name: spec.name, department: spec.department ?? null },
  })
  // 空间详情的外键字段叫 spaceId；统一补一个 id 别名，避免各处记两套字段名。
  return { ...created.data, id: created.data.spaceId }
}

/** 授予/撤销某个成员的空间权限：两个 false 等于撤销授权。 */
export async function grantSpace(admin, spaceId, userId, canRead, canMaintain) {
  const updated = await admin.api(`/spaces/${spaceId}/members/${userId}`, {
    method: 'PUT',
    data: { canRead, canMaintain },
  })
  return updated.data
}

/** 批次导入：等待后台完成再返回逐文件结果（QUEUED/PROCESSING → READY/NO_TEXT…）。 */
export async function importFiles(
  actor,
  spaceId,
  files,
  { idempotencyKey, expectedStatus = 202 } = {},
) {
  const started = await actor.api(`/spaces/${spaceId}/imports`, {
    method: 'POST',
    status: expectedStatus,
    idempotencyKey,
    files,
  })
  const batch = await poll(
    async () => (await actor.api(`/imports/${started.data.batchId}`)).data,
    (state) => state.status === 'COMPLETED',
    { timeout: 90_000, label: `等待导入批次完成（${files.length} 个文件）` },
  )
  return { batch, requestId: started.requestId }
}

/** 整份草稿替换：If-Match 必填，缺省即 428。 */
export async function replaceDraft(actor, spaceId, entries) {
  const current = await actor.api(`/spaces/${spaceId}/draft`)
  const written = await actor.api(`/spaces/${spaceId}/draft`, {
    method: 'PUT',
    headers: { 'If-Match': current.headers.etag },
    data: { entries },
  })
  return written
}

/** 提交发布申请（维护者或管理员），返回申请 ID。 */
export async function submitPublish(actor, spaceId, reason) {
  // 提审要求 If-Match 对齐当前草稿版本，避免拿旧清单去审。
  const draft = await actor.api(`/spaces/${spaceId}/draft`)
  const submitted = await actor.api(`/spaces/${spaceId}/publish-requests`, {
    method: 'POST',
    status: 201,
    headers: { 'If-Match': draft.headers.etag },
    data: reason ? { reason } : {},
  })
  return submitted.data
}

/** 读取申请详情（含冻结快照与 ETag），审核时 If-Match 取自这里。 */
export async function readRequest(actor, requestId) {
  return actor.api(`/publish-requests/${requestId}`)
}

/**
 * 审核通过并等待发布生效：索引未就绪时先进入 APPROVED_WAITING_INDEX，
 * 这里轮询到 PUBLISHED 再返回，后续检索才有确定前提。
 */
export async function approveAndWait(admin, requestId, timeout = 120_000) {
  const detail = await readRequest(admin, requestId)
  const decided = await admin.api(`/publish-requests/${requestId}/decision`, {
    method: 'POST',
    headers: { 'If-Match': detail.headers.etag },
    data: { decision: 'APPROVE' },
  })
  const settled = await poll(
    async () => (await readRequest(admin, requestId)).data,
    (state) => state.status === 'PUBLISHED',
    { timeout, label: `等待发布生效 ${requestId}` },
  )
  assert(settled.publicationId, '发布生效后必须有 publicationId')
  return { decided: decided.data, published: settled }
}

/** 创建助手；bindings 只声明检索来源，不扩大任何用户的读取权限。 */
export async function createAssistant(admin, name, spaceIds) {
  const created = await admin.api('/assistants', {
    method: 'POST',
    status: 201,
    data: {
      name,
      bindings: spaceIds.map((spaceId) => ({ spaceId, role: 'RETRIEVAL' })),
    },
  })
  return created.data
}

/** 搜索前置条件：等到指定关键词能搜出 READY，说明索引已可查。 */
export async function waitSearchReady(
  actor,
  spaceId,
  keyword,
  timeout = 60_000,
) {
  return poll(
    async () =>
      (
        await actor.api(
          `/spaces/${spaceId}/search?q=${encodeURIComponent(keyword)}`,
        )
      ).data,
    (state) => state?.status === 'READY',
    { timeout, interval: 800, label: `等待检索就绪：${keyword}` },
  )
}

/**
 * 准备本轮全部数据：账号、空间、成员授权、文档、政策状态、发布、助手。
 * 任何一步失败都直接抛出——后续用例没有可信前提，不应继续。
 */
export async function seed({ admin, loginAs }) {
  const fixtures = await loadFixtures()
  const log = []

  // 1) 账号：六个身份覆盖管理员之外的常见角色与越权边界。
  const users = { admin: admin.me }
  for (const [key, spec] of Object.entries(accounts)) {
    users[key] = await createUser(admin, spec)
    log.push(`创建账号 ${spec.username}（${spec.role}）`)
  }
  // 建空间授权是独立开关，单独用接口提升，避免「创建账号即能建空间」。
  users.creator = await setUserAccess(admin, users.creator.userId, {
    enabled: true,
    roles: ['USER'],
    canCreateSpace: true,
  })
  log.push(`赋予 ${accounts.creator.username} canCreateSpace`)

  // 2) 登录各角色：后续导入、提交、提问都要用真实身份完成。
  const actors = { admin }
  for (const key of [
    'maint',
    'readerA',
    'readerB',
    'outsider',
    'temp',
    'creator',
  ]) {
    actors[key] = await loginAs(key)
    assert.equal(
      actors[key].me.userId,
      users[key].userId,
      `${key} 登录用户与创建用户不一致`,
    )
  }
  log.push('六个角色均已用账号密码登录成功')

  // 3) 空间：八个空间各有明确用途，名字带 runId 便于页面筛选。
  const spaceViews = {}
  for (const [key, spec] of Object.entries(spaces)) {
    if (key === 'created') continue
    spaceViews[key] = await createSpace(admin, spec)
    log.push(`创建空间 ${spec.name}`)
  }

  // 4) 成员授权：维护者只在差旅空间维护；读者甲范围更宽；读者乙只看差旅。
  await grantSpace(admin, spaceViews.normal.id, users.maint.userId, true, true)
  await grantSpace(
    admin,
    spaceViews.normal.id,
    users.readerA.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.normal.id,
    users.readerB.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.restricted.id,
    users.readerA.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.archived.id,
    users.readerA.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.revoke.id,
    users.readerA.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.withdraw.id,
    users.readerA.userId,
    true,
    false,
  )
  await grantSpace(
    admin,
    spaceViews.unpublished.id,
    users.readerA.userId,
    true,
    false,
  )
  log.push('完成空间成员授权（维护者 / 读者甲 / 读者乙）')

  // 5) 导入文档：差旅空间一次导入 8 份（5 种格式），其余空间各一份。
  const spaceDocs = {}
  const importInto = async (key, files, actor) => {
    const { batch } = await importFiles(actor, spaceViews[key].id, files)
    const failed = batch.files.filter((file) => file.status !== 'READY')
    assert.equal(
      failed.length,
      0,
      `空间 ${key} 导入未全部 READY：${JSON.stringify(failed)}`,
    )
    spaceDocs[key] = batch.files.map((file) => {
      const source = files.find((candidate) => candidate.name === file.name)
      return {
        ...file,
        sha256: source?.sha256,
        sizeBytes: source?.sizeBytes,
        policyState: source?.state,
        effectiveFrom: source?.effectiveFrom ?? null,
        effectiveUntil: source?.effectiveUntil ?? null,
      }
    })
    log.push(`空间 ${key} 导入 ${batch.files.length} 份文档，均 READY`)
    return batch
  }

  // 差旅空间用维护者身份导入与写草稿，走完整的维护者路径。
  const maint = actors.maint
  const normalFiles = documentPlan.normal.fixtureFiles.map((plan) => {
    const fixture = fixtures.get(plan.name)
    assert(fixture, `缺少固定样本 ${plan.name}`)
    return { ...fixture, ...plan }
  })
  await importInto('normal', normalFiles, maint)
  await importInto(
    'restricted',
    documentPlan.restricted.fixtureFiles.map((plan) => ({
      ...fixtures.get(plan.name),
      ...plan,
    })),
    admin,
  )
  await importInto(
    'archived',
    documentPlan.archived.fixtureFiles.map((plan) => ({
      ...fixtures.get(plan.name),
      ...plan,
    })),
    admin,
  )
  // 文本口径的文件对象要连同政策元数据一起带过去，草稿写入依赖 policyState。
  const withPolicy = (plan) => ({
    ...textFixture(plan.file, plan.text),
    state: plan.state,
    effectiveFrom: plan.effectiveFrom,
    effectiveUntil: plan.effectiveUntil ?? null,
  })
  await importInto(
    'revoke',
    [withPolicy(documentPlan.revoke.textFiles[0])],
    admin,
  )
  await importInto(
    'withdraw',
    [withPolicy(documentPlan.withdraw.textFiles[0])],
    admin,
  )
  await importInto(
    'unpublished',
    [withPolicy(documentPlan.unpublished.textFiles[0])],
    admin,
  )

  // 6) 草稿与发布：政策状态/有效期决定检索有效性；未发布空间刻意不发布。
  const published = {}
  const publishSpace = async (key, submitter, reason) => {
    const entries = spaceDocs[key].map((doc) => ({
      documentVersionId: doc.documentVersionId,
      policyState: doc.policyState,
      effectiveFrom: doc.effectiveFrom,
      effectiveUntil: doc.effectiveUntil,
    }))
    await replaceDraft(submitter, spaceViews[key].id, entries)
    const request = await submitPublish(submitter, spaceViews[key].id, reason)
    const settlement = await approveAndWait(admin, request.requestId)
    published[key] = {
      requestId: request.requestId,
      publicationId: settlement.published.publicationId,
      submittedBy: submitter.me.userId,
    }
    log.push(`空间 ${key} 发布生效（申请 ${request.requestId}）`)
    return settlement.published
  }
  // 差旅空间走「维护者提交 → 管理员审批」，其余由管理员直接提交，覆盖两种入口。
  await publishSpace('normal', maint, '首批差旅政策上线，请审核条款与金额')
  await publishSpace('restricted', admin, '海外驻点例外上线')
  await publishSpace('archived', admin, '历史归档上线，仅作对照')
  await publishSpace('revoke', admin, '例外审批口径上线')
  await publishSpace('withdraw', admin, '驻点交通补贴上线')

  // 7) 助手：检索来源按空间绑定；绑定不等于授权，权限仍由成员关系决定。
  const assistants = {
    travel: await createAssistant(admin, `差旅政策助手 ${runId}`, [
      spaceViews.normal.id,
      spaceViews.archived.id,
    ]),
    // 驻点助手同时绑定差旅与受限空间：这样「有权限/无权限」两类读者都能看到它，
    // 检索结果再按各自的读取权限过滤——正是 KB06 要验证的语义。
    station: await createAssistant(admin, `驻点例外助手 ${runId}`, [
      spaceViews.restricted.id,
      spaceViews.normal.id,
    ]),
    revoke: await createAssistant(admin, `例外审批助手 ${runId}`, [
      spaceViews.revoke.id,
    ]),
    withdraw: await createAssistant(admin, `驻点补贴助手 ${runId}`, [
      spaceViews.withdraw.id,
    ]),
  }
  log.push('创建四个助手（差旅 / 驻点 / 例外审批 / 驻点补贴）')

  // 8) 检索就绪：发布流程本身已等待索引，这里再用真实搜索确认一次。
  await waitSearchReady(admin, spaceViews.normal.id, '费用分摊')
  await waitSearchReady(admin, spaceViews.restricted.id, '873')
  await waitSearchReady(admin, spaceViews.archived.id, '10 个工作日')

  return {
    fixtures,
    users,
    actors,
    spaces: Object.fromEntries(
      Object.entries(spaceViews).map(([key, view]) => [
        key,
        { ...view, publication: published[key] },
      ]),
    ),
    docs: spaceDocs,
    assistants,
    published,
    log,
  }
}
