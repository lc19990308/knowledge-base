import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import {
  approveAndWait,
  createSpace,
  grantSpace,
  importFiles,
  readRequest,
  replaceDraft,
  submitPublish,
} from '../seed.mjs'
import { expectProblem, poll } from '../client.mjs'
import { mimeType, runId, textFixture } from '../content.mjs'

/**
 * 知识库链路用例：导入 → 草稿（版本/政策状态）→ 审核 → 发布 → 检索 → 预览/下载，
 * 以及导入边界（大小、数量、重名、扫描件、可疑文件）和幂等/并发冲突。
 *
 * 断言口径：状态码 + 稳定错误码 + 服务端读回（重新查询一次，不信任写入响应）。
 */

/** 等新版本解析完成：草稿预览接口的 parseState 是维护者可见的真实状态。 */
async function waitDraftReady(actor, spaceId, documentVersionId) {
  return poll(
    async () =>
      (
        await actor.api(
          `/spaces/${spaceId}/draft/documents/${documentVersionId}`,
        )
      ).data,
    (document) => document.parseState === 'READY',
    { timeout: 60_000, label: '等待新版本解析完成' },
  )
}

export async function runKnowledge(ctx, check) {
  const { admin, actors, users, spaces, docs, fixtures } = ctx
  const { maint, readerA, readerB } = actors
  const normal = spaces.normal
  const normalDocs = docs.normal
  const tr017 = normalDocs.find((doc) => doc.name.includes('v2.1'))
  const tr022 = normalDocs.find((doc) => doc.name.includes('TR-022'))

  // ── 导入结果与元数据 ──────────────────────────────────────
  await check(
    'KB-01',
    '一次导入 8 份 5 种格式的文档，逐文件 READY 且版本号为 1',
    async () => {
      assert.equal(normalDocs.length, 8, '差旅空间应有 8 份文档')
      for (const doc of normalDocs) {
        assert.equal(doc.status, 'READY', `${doc.name} 状态应为 READY`)
        assert.equal(doc.versionNumber, 1, `${doc.name} 首次导入版本号应为 1`)
        const source = fixtures.get(doc.name)
        assert(source, `缺少原始样本 ${doc.name}`)
        assert.equal(
          doc.sizeBytes,
          source.sizeBytes,
          `${doc.name} 记录的大小应与原件一致`,
        )
        assert(doc.documentVersionId, `${doc.name} 应有 documentVersionId`)
      }
      const byExt = new Set(
        normalDocs.map((doc) => doc.name.slice(doc.name.lastIndexOf('.'))),
      )
      assert.deepEqual(
        [...byExt].sort(),
        ['.docx', '.md', '.pdf', '.pptx', '.txt', '.xlsx'],
        '应覆盖 md/pdf/docx/xlsx/pptx/txt 六种扩展名',
      )
      return { files: normalDocs.length, extensions: [...byExt].sort() }
    },
  )

  await check('KB-02', '同名文件重复导入被跳过，不覆盖既有版本', async () => {
    const duplicate = fixtures.get('FIN-TR-022_差旅住宿标准_v1.2.md')
    // 同一次运行里先导入一次，再导入同名文件，验证「跳过而不覆盖」。
    const first = await importFiles(admin, spaces.boundaries.id, [duplicate])
    assert.equal(first.batch.files[0].status, 'READY')
    const { batch } = await importFiles(admin, spaces.boundaries.id, [
      duplicate,
    ])
    assert.equal(batch.files[0].status, 'SKIPPED_DUPLICATE')
    assert.equal(batch.files[0].code, 'DUPLICATE_NAME')
    assert.equal(
      batch.files[0].documentVersionId,
      undefined,
      '跳过项不应返回版本 ID',
    )
    return { status: batch.files[0].status, code: batch.files[0].code }
  })

  await check(
    'KB-03',
    '扫描件（无文字层）标记 NO_TEXT，不进入可检索正文',
    async () => {
      const scanned = fixtures.get('FIN-FMT-106_差旅凭证交接单扫描_v1.0.pdf')
      const { batch } = await importFiles(admin, spaces.boundaries.id, [
        scanned,
      ])
      assert.equal(batch.files[0].status, 'NO_TEXT')
      assert.equal(batch.files[0].code, 'NO_EXTRACTABLE_TEXT')
      return { status: batch.files[0].status, code: batch.files[0].code }
    },
  )

  await check(
    'KB-04',
    '扩展名与内容不符的文件被拒绝（SUSPICIOUS_FILE）',
    async () => {
      const suspicious = fixtures.get('FIN-FMT-107_差旅附件格式错误_v1.0.pdf')
      const { batch } = await importFiles(admin, spaces.boundaries.id, [
        suspicious,
      ])
      assert.equal(batch.files[0].status, 'REJECTED')
      assert.equal(batch.files[0].code, 'SUSPICIOUS_FILE')
      assert.equal(
        batch.files[0].documentVersionId,
        undefined,
        '被拒绝的文件不应入库',
      )
      return { status: batch.files[0].status, code: batch.files[0].code }
    },
  )

  await check(
    'KB-05',
    '单文件超过 10 MiB 返回 413 PAYLOAD_TOO_LARGE，且整批不落库',
    async () => {
      const oversized = {
        name: 'oversize-boundary.txt',
        mimeType: 'text/plain',
        buffer: Buffer.alloc(10 * 1024 * 1024 + 1, 0x20),
      }
      const refused = await admin.api(
        `/spaces/${spaces.boundaries.id}/imports`,
        {
          method: 'POST',
          status: 413,
          files: [oversized],
        },
      )
      expectProblem(refused, { status: 413, code: 'PAYLOAD_TOO_LARGE' })
      return { bytes: oversized.buffer.byteLength, status: refused.status }
    },
  )

  await check('KB-06', '一次提交 11 个文件被拒（上限 10）', async () => {
    const files = Array.from({ length: 11 }, (_, index) =>
      textFixture(`bulk-${index}.txt`, `批量边界文件 ${index}`),
    )
    const refused = await admin.api(`/spaces/${spaces.boundaries.id}/imports`, {
      method: 'POST',
      status: 413,
      files,
    })
    expectProblem(refused, { status: 413, code: 'PAYLOAD_TOO_LARGE' })
    return { files: files.length, status: refused.status }
  })

  await check(
    'KB-07',
    '导入幂等：同键同内容复用同一批次，同键不同内容 409',
    async () => {
      const key = `idem-${randomUUID()}`
      const file = textFixture(`idem-${runId}.txt`, `幂等样本 ${runId}`)
      const first = await admin.api(`/spaces/${spaces.boundaries.id}/imports`, {
        method: 'POST',
        status: 202,
        idempotencyKey: key,
        files: [file],
      })
      const replay = await admin.api(
        `/spaces/${spaces.boundaries.id}/imports`,
        {
          method: 'POST',
          status: 202,
          idempotencyKey: key,
          files: [file],
        },
      )
      assert.equal(
        replay.data.batchId,
        first.data.batchId,
        '同键同内容应回放同一批次',
      )
      const altered = textFixture(
        `idem-${runId}.txt`,
        `幂等样本已改动 ${runId}`,
      )
      const conflict = await admin.api(
        `/spaces/${spaces.boundaries.id}/imports`,
        {
          method: 'POST',
          status: 409,
          idempotencyKey: key,
          files: [altered],
        },
      )
      assert(
        ['IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_KEY_IN_PROGRESS'].includes(
          conflict.data.code,
        ),
      )
      return { batchId: first.data.batchId, conflict: conflict.data.code }
    },
  )

  // ── 草稿并发与校验 ────────────────────────────────────────
  await check(
    'KB-08',
    '缺少 If-Match 的草稿替换返回 428，并提示需要前置条件',
    async () => {
      const missing = await maint.api(`/spaces/${normal.id}/draft`, {
        method: 'PUT',
        status: 428,
        data: { entries: [] },
      })
      expectProblem(missing, { status: 428, code: 'IF_MATCH_REQUIRED' })
      return { status: missing.status }
    },
  )

  await check(
    'KB-09',
    '旧 ETag 写入被拒（412/409 ETAG_MISMATCH），草稿内容不被覆盖',
    async () => {
      const before = await maint.api(`/spaces/${normal.id}/draft`)
      // 先用当前版本写一次，制造 revision 前进；旧 ETag 随即过期。
      await maint.api(`/spaces/${normal.id}/draft`, {
        method: 'PUT',
        headers: { 'If-Match': before.headers.etag },
        data: { entries: before.data.entries },
      })
      const stale = await maint.api(`/spaces/${normal.id}/draft`, {
        method: 'PUT',
        status: [409, 412],
        headers: { 'If-Match': before.headers.etag },
        data: { entries: [] },
      })
      assert.equal(stale.data.code, 'ETAG_MISMATCH')
      const after = await maint.api(`/spaces/${normal.id}/draft`)
      assert.equal(
        after.data.entries.length,
        before.data.entries.length,
        '冲突写入不得清空草稿',
      )
      return { status: stale.status, entries: after.data.entries.length }
    },
  )

  await check('KB-10', '草稿条目重复或有效期倒挂返回 422', async () => {
    const current = await maint.api(`/spaces/${normal.id}/draft`)
    const entry = current.data.entries.find(
      (item) => item.documentVersionId === tr017.documentVersionId,
    )
    assert(entry, '草稿应包含差旅办法 v2.1')
    const duplicated = await maint.api(`/spaces/${normal.id}/draft`, {
      method: 'PUT',
      status: 422,
      headers: { 'If-Match': current.headers.etag },
      data: { entries: [entry, entry] },
    })
    expectProblem(duplicated, { status: 422, code: 'VALIDATION_FAILED' })
    const inverted = await maint.api(`/spaces/${normal.id}/draft`, {
      method: 'PUT',
      status: 422,
      headers: { 'If-Match': current.headers.etag },
      data: {
        entries: [
          {
            documentVersionId: entry.documentVersionId,
            policyState: 'EFFECTIVE',
            effectiveFrom: '2026-05-01',
            effectiveUntil: '2026-01-01',
          },
        ],
      },
    })
    expectProblem(inverted, { status: 422, code: 'VALIDATION_FAILED' })
    return { duplicated: duplicated.status, inverted: inverted.status }
  })

  // ── 检索、预览、下载 ─────────────────────────────────────
  await check(
    'KB-11',
    '已发布空间：名称与正文检索命中同一 documentVersionId',
    async () => {
      const byName = await readerA.api(
        `/spaces/${normal.id}/search?q=FIN-TR-017&field=NAME`,
      )
      assert.equal(byName.data.status, 'READY')
      assert.equal(byName.data.contentSource, 'PUBLISHED')
      const nameHit = byName.data.items[0]
      const byText = await readerA.api(
        `/spaces/${normal.id}/search?q=${encodeURIComponent('费用分摊')}&field=TEXT`,
      )
      assert.equal(byText.data.status, 'READY')
      const textHit = byText.data.items[0]
      assert.equal(nameHit.documentVersionId, tr017.documentVersionId)
      assert.equal(textHit.documentVersionId, tr017.documentVersionId)
      assert.match(
        textHit.snippet ?? '',
        /费用分摊/,
        '正文命中应返回带关键词的片段',
      )
      assert.equal(textHit.validity, 'EFFECTIVE')
      return { nameHit: nameHit.name, validity: textHit.validity }
    },
  )

  await check(
    'KB-12',
    '空白关键词与无关词都返回 NO_MATCH，不出现空指针或 500',
    async () => {
      const blank = await readerA.api(`/spaces/${normal.id}/search?q=%20%20`)
      assert.equal(blank.data.status, 'NO_MATCH')
      assert.deepEqual(blank.data.items, [])
      const missing = await readerA.api(
        `/spaces/${normal.id}/search?q=${encodeURIComponent('绒冠蜥保育周期')}`,
      )
      assert.equal(missing.data.status, 'NO_MATCH')
      return { blank: blank.data.status, missing: missing.data.status }
    },
  )

  await check(
    'KB-13',
    '读者预览正文含条款锚点，原件下载 SHA-256 与上传一致',
    async () => {
      const preview = await readerA.api(
        `/spaces/${normal.id}/documents/${tr017.documentVersionId}`,
      )
      assert.match(preview.data.previewText ?? '', /15 个工作日内/)
      assert.equal(preview.data.versionNumber, 1)
      const bytes = await readerA.blob(
        `/spaces/${normal.id}/documents/${tr017.documentVersionId}/content`,
      )
      const digest = createHash('sha256').update(bytes).digest('hex')
      assert.equal(digest, tr017.sha256, '下载原件的哈希必须与上传原件一致')
      assert.equal(bytes.byteLength, tr017.sizeBytes)
      return { sha256: digest, bytes: bytes.byteLength }
    },
  )

  await check(
    'KB-14',
    '未发布空间：成员能看到空间，但检索与文档预览 404',
    async () => {
      const space = await readerA.api(`/spaces/${spaces.unpublished.id}`)
      assert.equal(space.data.canRead, true)
      assert.equal(space.data.currentPublicationId, null)
      const search = await readerA.api(
        `/spaces/${spaces.unpublished.id}/search?q=${encodeURIComponent('试行餐补')}`,
        { status: 404 },
      )
      expectProblem(search, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      const doc = docs.unpublished[0]
      const preview = await readerA.api(
        `/spaces/${spaces.unpublished.id}/documents/${doc.documentVersionId}`,
        { status: 404 },
      )
      expectProblem(preview, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { spaceVisible: true, search: 404 }
    },
  )

  // ── 完整发布生命周期：驳回、重提、版本更新 ─────────────────
  await check(
    'KB-15',
    '维护者新建空间 → 导入 → 提审 → 管理员带理由驳回',
    async () => {
      const created = await createSpace(admin, {
        name: `版本更新验证 ${runId}`,
        department: '财务运营部',
      })
      ctx.spaces.versioned = created
      await grantSpace(admin, created.id, users.maint.userId, true, true)
      await grantSpace(admin, created.id, users.readerA.userId, true, false)

      const v1 = textFixture(
        `versioned-${runId}.txt`,
        '差旅补贴标准：每天一百元，自 2025 年起执行。',
      )
      const { batch } = await importFiles(maint, created.id, [v1])
      assert.equal(batch.files[0].status, 'READY')
      const first = batch.files[0]
      ctx.state.versioned = { spaceId: created.id, v1: first, file: v1 }

      await replaceDraft(maint, created.id, [
        {
          documentVersionId: first.documentVersionId,
          policyState: 'EFFECTIVE',
          effectiveFrom: '2025-01-01',
          effectiveUntil: null,
        },
      ])
      const submitted = await submitPublish(
        maint,
        created.id,
        '版本更新验证首次提审',
      )
      ctx.state.versioned.requestId = submitted.requestId

      const detail = await readRequest(admin, submitted.requestId)
      assert.equal(detail.data.status, 'PENDING_REVIEW')
      assert.equal(detail.data.snapshot.length, 1)
      assert.equal(
        detail.data.snapshot[0].documentVersionId,
        first.documentVersionId,
      )

      // 重复提交：同一空间已有待审申请，应返回 409 PUBLISH_REQUEST_OPEN。
      const again = await maint.api(`/spaces/${created.id}/publish-requests`, {
        method: 'POST',
        status: 409,
        headers: { 'If-Match': detail.headers.etag },
        data: { reason: '重复提审' },
      })
      expectProblem(again, { status: 409, code: 'PUBLISH_REQUEST_OPEN' })

      // 驳回必须给理由，缺理由 422。
      const noReason = await admin.api(
        `/publish-requests/${submitted.requestId}/decision`,
        {
          method: 'POST',
          status: 422,
          headers: { 'If-Match': detail.headers.etag },
          data: { decision: 'REJECT' },
        },
      )
      expectProblem(noReason, { status: 422, code: 'VALIDATION_FAILED' })

      const rejected = await admin.api(
        `/publish-requests/${submitted.requestId}/decision`,
        {
          method: 'POST',
          headers: { 'If-Match': detail.headers.etag },
          data: {
            decision: 'REJECT',
            reason: '条款缺少生效日期说明，请补充后重提',
          },
        },
      )
      assert.equal(rejected.data.status, 'REJECTED')
      assert.match(rejected.data.decisionReason ?? '', /生效日期/)

      // 驳回不等于发布：读者依旧搜不到。
      const search = await readerA.api(
        `/spaces/${created.id}/search?q=${encodeURIComponent('一百元')}`,
        { status: 404 },
      )
      expectProblem(search, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return {
        spaceId: created.id,
        requestId: submitted.requestId,
        rejected: rejected.data.status,
      }
    },
  )

  await check(
    'KB-16',
    '驳回后重提并通过，读者检索命中 new 版本内容',
    async () => {
      const versioned = ctx.state.versioned
      const resubmitted = await submitPublish(
        maint,
        versioned.spaceId,
        '已补充生效日期说明，重新提审',
      )
      const settlement = await approveAndWait(admin, resubmitted.requestId)
      assert(settlement.published.publicationId)
      ctx.published.versioned = {
        requestId: resubmitted.requestId,
        publicationId: settlement.published.publicationId,
      }
      await grantSpace(
        admin,
        versioned.spaceId,
        users.readerA.userId,
        true,
        false,
      )
      const search = await readerA.api(
        `/spaces/${versioned.spaceId}/search?q=${encodeURIComponent('一百元')}`,
      )
      assert.equal(search.data.status, 'READY')
      assert.equal(
        search.data.items[0].documentVersionId,
        versioned.v1.documentVersionId,
      )
      return {
        publicationId: settlement.published.publicationId,
        items: search.data.items.length,
      }
    },
  )

  await check(
    'KB-17',
    '同文件名上传新版本：版本号 +1，草稿替换后重新发布，旧内容不再命中',
    async () => {
      const versioned = ctx.state.versioned
      const v2 = textFixture(
        versioned.file.name,
        '差旅补贴标准：每天二百元，自 2026 年 1 月 1 日起执行。',
      )
      const uploaded = await maint.api(
        `/spaces/${versioned.spaceId}/documents/${versioned.v1.documentVersionId}/versions`,
        { method: 'POST', status: 202, multipart: { file: v2 } },
      )
      assert.equal(uploaded.data.versionNumber, 2, '同文件名应生成第 2 版')
      assert.notEqual(
        uploaded.data.documentVersionId,
        versioned.v1.documentVersionId,
      )
      const v2Id = uploaded.data.documentVersionId
      ctx.state.versioned.v2 = { ...uploaded.data, sha256: v2.sha256 }

      // 改名上传不属于同一文档，应被拒绝。
      const renamed = textFixture(
        `renamed-${runId}.txt`,
        '改名后的内容不应接续版本。',
      )
      const refused = await maint.api(
        `/spaces/${versioned.spaceId}/documents/${versioned.v1.documentVersionId}/versions`,
        { method: 'POST', status: 422, multipart: { file: renamed } },
      )
      expectProblem(refused, { status: 422, code: 'VALIDATION_FAILED' })

      const current = await maint.api(`/spaces/${versioned.spaceId}/draft`)
      await maint.api(`/spaces/${versioned.spaceId}/draft`, {
        method: 'PUT',
        headers: { 'If-Match': current.headers.etag },
        data: {
          entries: [
            {
              documentVersionId: v2Id,
              replacesDocumentVersionId: versioned.v1.documentVersionId,
              policyState: 'EFFECTIVE',
              effectiveFrom: '2026-01-01',
              effectiveUntil: null,
            },
          ],
        },
      })
      const parsed = await waitDraftReady(maint, versioned.spaceId, v2Id)
      assert.match(parsed.previewText ?? '', /二百元/)

      const submitted = await submitPublish(
        maint,
        versioned.spaceId,
        '补贴标准调整为 200 元，提审',
      )
      await approveAndWait(admin, submitted.requestId)

      const hitNew = await readerA.api(
        `/spaces/${versioned.spaceId}/search?q=${encodeURIComponent('二百元')}`,
      )
      assert.equal(hitNew.data.status, 'READY')
      assert.equal(hitNew.data.items[0].documentVersionId, v2Id)
      assert.equal(hitNew.data.items[0].versionNumber, 2)
      // 检索是分词匹配，「一百元」可能命中相邻词；关键是旧版本不能再被检索到、也不能预览。
      const hitOld = await readerA.api(
        `/spaces/${versioned.spaceId}/search?q=${encodeURIComponent('一百元')}`,
      )
      assert(
        hitOld.data.items.every(
          (item) => item.documentVersionId !== versioned.v1.documentVersionId,
        ),
        `旧版本 ${versioned.v1.documentVersionId} 仍出现在当前发布检索结果里`,
      )
      assert(
        hitOld.data.items.every(
          (item) => !(item.snippet ?? '').includes('一百元'),
        ),
        '旧版本正文不应再出现在检索片段里',
      )
      const oldPreview = await readerA.api(
        `/spaces/${versioned.spaceId}/documents/${versioned.v1.documentVersionId}`,
        { status: 404 },
      )
      expectProblem(oldPreview, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return {
        versionNumber: 2,
        oldStatus: hitOld.data.status,
        oldPreview: oldPreview.status,
      }
    },
  )

  await check(
    'KB-18',
    '发布申请幂等：同键同内容回放同一申请，同键不同内容 409',
    async () => {
      const key = `publish-${randomUUID()}`
      const draftable = textFixture(
        `draftable-${runId}.txt`,
        '用于发布申请幂等验证的条款。',
      )
      const { batch } = await importFiles(admin, spaces.boundaries.id, [
        draftable,
      ])
      assert.equal(batch.files[0].status, 'READY')
      await replaceDraft(admin, spaces.boundaries.id, [
        {
          documentVersionId: batch.files[0].documentVersionId,
          policyState: 'EFFECTIVE',
          effectiveFrom: '2025-01-01',
          effectiveUntil: null,
        },
      ])
      const boundaryDraft = await admin.api(
        `/spaces/${spaces.boundaries.id}/draft`,
      )
      const first = await admin.api(
        `/spaces/${spaces.boundaries.id}/publish-requests`,
        {
          method: 'POST',
          status: 201,
          idempotencyKey: key,
          headers: { 'If-Match': boundaryDraft.headers.etag },
          data: { reason: '幂等验证申请' },
        },
      )
      const replay = await admin.api(
        `/spaces/${spaces.boundaries.id}/publish-requests`,
        {
          method: 'POST',
          status: 201,
          idempotencyKey: key,
          headers: { 'If-Match': boundaryDraft.headers.etag },
          data: { reason: '幂等验证申请' },
        },
      )
      assert.equal(
        replay.data.requestId,
        first.data.requestId,
        '同键同内容应回放同一申请',
      )
      const conflict = await admin.api(
        `/spaces/${spaces.boundaries.id}/publish-requests`,
        {
          method: 'POST',
          status: 409,
          idempotencyKey: key,
          headers: { 'If-Match': boundaryDraft.headers.etag },
          data: { reason: '内容已变化的申请' },
        },
      )
      assert(
        ['IDEMPOTENCY_KEY_REUSED', 'IDEMPOTENCY_KEY_IN_PROGRESS'].includes(
          conflict.data.code,
        ),
      )
      return { requestId: first.data.requestId, conflict: conflict.data.code }
    },
  )

  await check(
    'KB-19',
    '跨空间引用文档：草稿写入按“空间内不存在”返回 404',
    async () => {
      const foreign = docs.restricted[0]
      const denied = await maint.api(`/spaces/${normal.id}/draft`, {
        method: 'PUT',
        status: 404,
        headers: {
          'If-Match': (await maint.api(`/spaces/${normal.id}/draft`)).headers
            .etag,
        },
        data: {
          entries: [
            {
              documentVersionId: foreign.documentVersionId,
              policyState: 'EFFECTIVE',
              effectiveFrom: '2025-01-01',
              effectiveUntil: null,
            },
          ],
        },
      })
      expectProblem(denied, { status: 404, code: 'RESOURCE_NOT_FOUND' })
      return { status: denied.status }
    },
  )

  await check(
    'KB-21',
    '草稿条目缺少 policyState 时返回 422 VALIDATION_FAILED',
    async () => {
      const current = await maint.api(`/spaces/${normal.id}/draft`)
      const result = await maint.api(`/spaces/${normal.id}/draft`, {
        method: 'PUT',
        status: 422,
        headers: { 'If-Match': current.headers.etag },
        data: { entries: [{ documentVersionId: tr017.documentVersionId }] },
      })
      expectProblem(result, { status: 422, code: 'VALIDATION_FAILED' })
      return { status: result.status }
    },
  )

  await check(
    'KB-22',
    '只读成员读取当前发布快照清单；未发布/无权限统一 404，管理员空清单',
    async () => {
      const expectedIds = docs.normal.map((doc) => doc.documentVersionId).sort()
      const readerList = await readerA.api(`/spaces/${normal.id}/documents`)
      assert.equal(
        readerList.data.total,
        8,
        `只读清单应包含 8 份文档，实际 ${readerList.data.total}`,
      )
      assert.deepEqual(
        readerList.data.items.map((item) => item.documentVersionId).sort(),
        expectedIds,
        '清单必须与当前发布快照的文档版本一致',
      )
      const names = readerList.data.items.map((item) => item.name)
      assert.deepEqual([...names].sort(), names, '清单按文档名称排序')
      const current = readerList.data.items.find((item) =>
        item.name.includes('v2.1'),
      )
      assert(current, '清单应包含差旅办法 v2.1')
      assert.equal(current.policyState, 'EFFECTIVE')
      assert.equal(current.effectiveFrom, '2025-01-01')
      assert(current.sizeBytes > 0 && current.mediaType, '清单应带格式与大小')

      const denied = [
        ['读者乙读受限空间', readerB, spaces.restricted.id],
        ['范围外读者读差旅空间', actors.outsider, normal.id],
        ['读者甲读未发布空间', readerA, spaces.unpublished.id],
      ]
      for (const [label, actor, spaceId] of denied) {
        const refused = await actor.api(`/spaces/${spaceId}/documents`, {
          status: 404,
        })
        expectProblem(refused, { status: 404, code: 'RESOURCE_NOT_FOUND' })
        assert(
          !JSON.stringify(refused.data).includes('873'),
          `${label} 的拒绝响应不得泄露受限内容`,
        )
      }
      const adminUnpublished = await admin.api(
        `/spaces/${spaces.unpublished.id}/documents`,
      )
      assert.equal(
        adminUnpublished.data.total,
        0,
        '管理员读未发布空间应得到空清单',
      )
      const adminPublished = await admin.api(`/spaces/${normal.id}/documents`)
      assert.equal(
        adminPublished.data.total,
        8,
        '管理员读已发布空间应与读者同源',
      )
      return { reader: readerList.data.total, admin: adminPublished.data.total }
    },
  )

  await check(
    'KB-20',
    '发布后原件类型与大小可读回，ext 与上传一致',
    async () => {
      const meta = await readerA.api(
        `/spaces/${normal.id}/documents/${tr022.documentVersionId}`,
      )
      assert.equal(meta.data.mediaType, mimeType(tr022.name))
      assert.equal(meta.data.sizeBytes, tr022.sizeBytes)
      assert.equal(meta.data.status, 'READY')
      return { mediaType: meta.data.mediaType, sizeBytes: meta.data.sizeBytes }
    },
  )
}
