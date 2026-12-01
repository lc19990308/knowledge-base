import assert from 'node:assert/strict'
import { URL } from 'node:url'
import { adminAccount, baseURL, captchaCode } from '../client.mjs'
import { accounts } from '../content.mjs'

/**
 * 浏览器用例：用真实页面验证「权限差异在界面上同样成立」。
 *
 * 这里不做逐像素比对，只断言用户能看到/不能看到什么、页面把请求发到哪，
 * 以及答案、引用、预览这些由后端决定的内容是否如实渲染。
 */

const VIEWPORT = { width: 1440, height: 1000 }

/** 页面级登录：账号密码 + 图形验证码，登录后回到目标路由。 */
async function uiLogin(browser, key, target = '/') {
  const account = key === 'admin' ? adminAccount : accounts[key]
  const context = await browser.newContext({
    baseURL,
    timezoneId: 'Asia/Shanghai',
    viewport: VIEWPORT,
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  await page.goto(target)
  await page.waitForURL((url) => url.pathname === '/login')
  await page.getByLabel('用户名', { exact: true }).fill(account.username)
  await page.getByLabel('验证码', { exact: true }).fill(captchaCode)
  await page.getByLabel('密码', { exact: true }).fill(account.password)
  await Promise.all([
    page.waitForURL((url) => url.pathname === (target === '/' ? '/' : target)),
    page.getByLabel('密码', { exact: true }).press('Enter'),
  ])
  return { context, page }
}

/** 打开下拉菜单并选中一项；与既有 e2e 的 choose 语义一致。 */
async function choose(scope, label, option) {
  const trigger = scope.getByRole('button', { name: new RegExp(`^${label}：`) })
  await trigger.scrollIntoViewIfNeeded()
  await trigger.click()
  await scope
    .getByRole('listbox', { name: label, exact: true })
    .getByRole('option', { name: new RegExp(option) })
    .click()
  return trigger
}

export async function runUi(ctx, check, { browser }) {
  const { spaces, docs, assistants } = ctx
  const normal = spaces.normal
  const restricted = spaces.restricted
  const opened = []
  const pages = {}

  try {
    // ── 多角色登录与导航可见性 ────────────────────────────────
    for (const [key, label] of [
      ['admin', '系统管理员'],
      ['maint', '资料维护员'],
      ['readerA', '授权读者'],
      ['readerB', '受限读者'],
    ]) {
      await check(
        `UI-01-${key}`,
        `${label}在浏览器完成账号密码 + 验证码登录`,
        async () => {
          const session = await uiLogin(browser, key)
          opened.push(session)
          pages[key] = session.page
          await session.page.getByRole('navigation').waitFor()
          const me = await session.page.request.get('/api/v1/auth/me')
          const body = await me.json()
          assert.equal(body.data.userId, ctx.users[key].userId)
          return {
            path: new URL(session.page.url()).pathname,
            userId: body.data.userId,
          }
        },
      )
    }

    await check('UI-02', '读者侧栏没有管理入口，管理员侧栏完整', async () => {
      await pages.readerA.goto('/knowledge')
      const readerNav = pages.readerA.locator('.sidebar')
      // 路由切换后侧栏是异步渲染的，先等它出现再数入口。
      await readerNav.waitFor({ state: 'visible' })
      for (const entry of [
        '发布管理',
        '问答统计',
        '系统设置',
        '助手配置',
        '回答模板',
      ]) {
        assert.equal(
          await readerNav
            .getByRole('link', { name: entry, exact: true })
            .count(),
          0,
          `读者侧栏不应出现「${entry}」`,
        )
      }
      assert.equal(
        await readerNav
          .getByRole('link', { name: '知识库', exact: true })
          .count(),
        1,
      )
      await pages.admin.goto('/knowledge')
      const adminNav = pages.admin.locator('.sidebar')
      await adminNav
        .getByRole('link', { name: '知识库', exact: true })
        .waitFor()
      for (const entry of ['发布管理', '问答统计', '系统设置', '助手配置']) {
        assert.equal(
          await adminNav
            .getByRole('link', { name: entry, exact: true })
            .count(),
          1,
          `管理员侧栏应出现「${entry}」`,
        )
      }
      return { readerHides: 5, adminShows: 4 }
    })

    await check(
      'UI-03',
      '普通用户直接访问管理员路由进入 403 页，不渲染管理内容',
      async () => {
        const routes = [
          '/settings',
          '/assistant-config',
          '/answer-templates',
          '/cleaning',
        ]
        for (const route of routes) {
          await pages.readerA.goto(route)
          await pages.readerA.waitForURL('**/403')
          await pages.readerA
            .getByRole('heading', { name: '无权访问该页面' })
            .waitFor()
        }
        return { routes: routes.length }
      },
    )

    // ── 知识库列表与文档预览按权限过滤 ─────────────────────────
    await check(
      'UI-04',
      '读者在知识库只看到有权限的空间，管理员能看到受限空间',
      async () => {
        await pages.readerB.goto('/knowledge')
        const filter = pages.readerB.getByRole('searchbox', {
          name: '筛选空间名称',
        })
        await filter.fill(normal.name)
        await pages.readerB
          .getByRole('row')
          .filter({ hasText: normal.name })
          .first()
          .waitFor()
        await filter.fill(restricted.name)
        await pages.readerB.getByText('没有符合筛选条件的空间。').waitFor()
        await pages.admin.goto('/knowledge')
        const adminFilter = pages.admin.getByRole('searchbox', {
          name: '筛选空间名称',
        })
        await adminFilter.fill(restricted.name)
        await pages.admin
          .getByRole('row')
          .filter({ hasText: restricted.name })
          .first()
          .waitFor()
        return {
          readerSeesNormal: true,
          readerSeesRestricted: false,
          adminSeesRestricted: true,
        }
      },
    )

    await check(
      'UI-05',
      '读者打开文档详情能看到正文条款（预览来自服务端提取）',
      async () => {
        const doc = docs.normal.find((item) => item.name.includes('v2.1'))
        await pages.readerA.goto(
          `/documents/${doc.documentVersionId}?space=${normal.id}`,
        )
        await pages.readerA
          .getByText(/15 个工作日内/)
          .first()
          .waitFor()
        const text = await pages.readerA
          .locator('.content-text')
          .first()
          .innerText()
        assert.match(text, /费用分摊/)
        return {
          path: new URL(pages.readerA.url()).pathname,
          chars: text.length,
        }
      },
    )

    await check(
      'UI-06',
      '受限读者直接打开受限文档地址不会得到正文',
      async () => {
        const doc = docs.restricted[0]
        await pages.readerB.goto(
          `/documents/${doc.documentVersionId}?space=${restricted.id}`,
        )
        await pages.readerB
          .getByText(/该文档不存在、来源已撤回，或你没有访问权限。/)
          .waitFor()
        assert.equal(
          await pages.readerB.locator('.content-text').count(),
          0,
          '未授权时不应渲染正文',
        )
        return { shownError: true, contentNodes: 0 }
      },
    )

    // ── 问答与引用渲染 ───────────────────────────────────────
    await check(
      'UI-07',
      '读者在页面上提问并看到答案与可点开的引用',
      async () => {
        const page = pages.readerA
        await page.goto('/assistant')
        await page.getByRole('textbox', { name: '提问内容' }).waitFor()
        await choose(page, '切换助手', assistants.travel.name)
        // 页面载入的是既有会话时，切换助手会先弹确认框；确认后才开始新会话。
        const switchDialog = page.getByRole('dialog', {
          name: '切换助手',
          exact: true,
        })
        if (await switchDialog.count()) {
          await switchDialog
            .getByRole('button', { name: '开始新会话', exact: true })
            .click()
          await switchDialog.waitFor({ state: 'detached' })
        }
        const chat = page.locator('[aria-label="聊天记录"]')
        await page
          .getByRole('textbox', { name: '提问内容' })
          .fill('出差回来以后，我最晚什么时候要提交差旅报销？')
        const [accepted] = await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith('/questions') &&
              response.request().method() === 'POST',
          ),
          page.getByRole('button', { name: '发送', exact: true }).click(),
        ])
        assert.equal(accepted.status(), 202, '提问应被受理')
        await chat
          .getByText(/15\s*个工作日/)
          .first()
          .waitFor({ timeout: 120_000 })
        const citeItem = chat.locator('.cite-item').first()
        await citeItem.waitFor()
        const label = (await citeItem.innerText()).split('\n')[0].trim()
        await citeItem.click()
        const dialog = page.getByRole('dialog', {
          name: '引用预览',
          exact: true,
        })
        await dialog.waitFor({ state: 'visible' })
        // 弹窗先占位再异步拉取详情：等「证据原文」出现，再核对来源文档与片段。
        await dialog
          .getByText('证据原文', { exact: true })
          .waitFor({ timeout: 20_000 })
        const detail = await dialog.innerText()
        assert(
          detail.includes('证据原文'),
          `引用弹窗缺少证据原文：${detail.slice(0, 300)}`,
        )
        assert(
          label && detail.includes(label.replace(/^\d+\s*/, '')),
          `引用弹窗应显示被点击的文档「${label}」，实际：${detail.slice(0, 300)}`,
        )
        assert(
          /现行有效|待核实|已失效|历史/.test(detail),
          `引用弹窗应显示政策有效性：${detail.slice(0, 300)}`,
        )
        await page.keyboard.press('Escape')
        return { accepted: accepted.status(), citationRendered: true }
      },
    )

    // ── 发布管理：维护者能看自己的申请，但没有审核按钮 ─────────
    await check(
      'UI-08',
      '维护者在发布管理看到自己提交的申请，但没有「通过并发布」入口',
      async () => {
        const page = pages.maint
        await page.goto('/publishing')
        await page.getByRole('tab', { name: '已发布', exact: true }).click()
        const row = page.getByRole('row').filter({ hasText: normal.name })
        await row.getByRole('button', { name: '查看', exact: true }).click()
        const dialog = page.getByRole('dialog', {
          name: normal.name,
          exact: true,
        })
        await dialog.waitFor()
        assert.match(await dialog.innerText(), /提交|发布/)
        assert.equal(
          await dialog
            .getByRole('button', { name: '通过并发布', exact: true })
            .count(),
          0,
          '维护者不应看到审核按钮',
        )
        await page.keyboard.press('Escape')
        return { requestVisible: true, reviewButton: 0 }
      },
    )

    await check('UI-09', '管理员在问答统计页看到本周期用量数据', async () => {
      const page = pages.admin
      await page.goto('/statistics')
      await page.getByRole('heading', { name: '问答统计', level: 1 }).waitFor()
      await page.waitForTimeout(1200)
      const main = await page.getByRole('main').innerText()
      assert(!main.includes('无权访问'), '管理员不应看到 403 提示')
      assert(
        /提问|问题|用量|会话/.test(main),
        `统计页应出现用量相关文案：${main.slice(0, 200)}`,
      )
      return { chars: main.length }
    })

    // ── 退出登录 ─────────────────────────────────────────────
    await check(
      'UI-10',
      '只读成员在知识库看到发布快照文档清单并可直接预览',
      async () => {
        const page = pages.readerB
        await page.goto('/knowledge')
        const filter = page.getByRole('searchbox', { name: '筛选空间名称' })
        await filter.fill(normal.name)
        const target = page
          .getByRole('row')
          .filter({ hasText: normal.name })
          .first()
        await target.getByRole('button', { name: '查看', exact: true }).click()
        const drawer = page.getByRole('dialog', {
          name: `「${normal.name}」· 文档列表`,
          exact: true,
        })
        await drawer.waitFor()
        await drawer
          .getByText('FIN-TR-017_差旅报销办法_v2.1.md')
          .first()
          .waitFor()
        assert.equal(
          await drawer.getByText('你没有该空间的维护权限。').count(),
          0,
          '只读成员不应再看到维护权限提示',
        )
        // 维护动作（导入新文档 / 提交变更审核 / 草稿版本）不应出现在只读视图里。
        assert.equal(
          await drawer.getByRole('button', { name: '提交变更审核' }).count(),
          0,
          '只读成员不应看到提审按钮',
        )
        assert.equal(
          await drawer.getByRole('button', { name: '导入新文档' }).count(),
          0,
          '只读成员不应看到导入按钮',
        )
        assert.equal(
          await drawer.getByText(/^草稿版本/).count(),
          0,
          '只读成员不应看到草稿版本',
        )
        const pager = drawer.getByRole('navigation', {
          name: '已发布文档分页',
        })
        await pager.waitFor()
        assert.match(
          await pager.innerText(),
          /共 8 份文档/,
          '分页条应显示快照文档总数',
        )
        const rows = await drawer.getByRole('row').count()
        assert(rows >= 9, `抽屉应列出 8 份文档（含表头），实际 ${rows} 行`)
        await drawer
          .getByRole('row')
          .filter({ hasText: 'FIN-TR-017_差旅报销办法_v2.1.md' })
          .getByRole('button', { name: '预览', exact: true })
          .click()
        await page.waitForURL((url) => url.pathname.startsWith('/documents/'))
        await page
          .getByText(/15 个工作日内/)
          .first()
          .waitFor()
        return { rows, path: new URL(page.url()).pathname }
      },
    )

    await check(
      'UI-12',
      '抽屉表格多页分页：翻页与切换每页条数都按切片渲染',
      async () => {
        const page = pages.readerA
        // 真实空间的文档数只有 8 份，这里把清单响替换成 25 条，专门验证前端切片分页。
        const detail = /\/api\/v1\/spaces\/[0-9a-f-]+\/documents$/
        await page.route(detail, async (route) => {
          const response = await route.fetch()
          const payload = await response.json()
          const template = payload.data.items[0]
          const items = Array.from({ length: 25 }, (_, index) => ({
            ...template,
            documentVersionId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
            name: `FIN-MOCK-${String(index + 1).padStart(2, '0')}.md`,
            versionNumber: 1,
          }))
          await route.fulfill({
            response,
            json: { ...payload, data: { items, total: 25 } },
          })
        })
        try {
          await page.goto('/knowledge')
          await page
            .getByRole('searchbox', { name: '筛选空间名称' })
            .fill(normal.name)
          const target = page
            .getByRole('row')
            .filter({ hasText: normal.name })
            .first()
          await target.waitFor()
          await target
            .getByRole('button', { name: '查看', exact: true })
            .click()
          const drawer = page.getByRole('dialog', {
            name: `「${normal.name}」· 文档列表`,
            exact: true,
          })
          await drawer.getByText('FIN-MOCK-01.md').first().waitFor()
          const pager = drawer.getByRole('navigation', {
            name: '已发布文档分页',
          })
          await pager.getByText(/共 25 份文档/).waitFor()
          const firstPage = await drawer.getByRole('row').count()
          assert.equal(
            firstPage - 1,
            10,
            `每页 10 条时应有 10 行，实际 ${firstPage - 1}`,
          )
          assert.equal(await drawer.getByText('FIN-MOCK-11.md').count(), 0)
          await pager.getByRole('button', { name: '第 2 页' }).click()
          await drawer.getByText('FIN-MOCK-11.md').first().waitFor()
          assert.equal(
            await drawer.getByText('FIN-MOCK-01.md').count(),
            0,
            '翻页后不应残留第一页数据',
          )
          await pager.getByRole('button', { name: '下一页' }).click()
          await drawer.getByText('FIN-MOCK-21.md').first().waitFor()
          // 切到 20 条/页：回到第 1 页，两页装下 25 条。
          const sizeTrigger = drawer.getByRole('button', {
            name: /^每页条数：/,
          })
          await sizeTrigger.click()
          await drawer
            .getByRole('listbox', { name: '每页条数', exact: true })
            .getByRole('option', { name: /20 条\/页/ })
            .click()
          await drawer.getByText('FIN-MOCK-01.md').first().waitFor()
          assert.equal((await drawer.getByRole('row').count()) - 1, 20)
          return { pages: 3, pageSize: 20 }
        } finally {
          await page.unroute(detail)
        }
      },
    )

    await check('UI-13', '维护者草稿抽屉也有分页条，维护动作仍在', async () => {
      const page = pages.admin
      await page.goto('/knowledge')
      await page
        .getByRole('searchbox', { name: '筛选空间名称' })
        .fill(normal.name)
      const target = page
        .getByRole('row')
        .filter({ hasText: normal.name })
        .first()
      await target.waitFor()
      await target.getByRole('button', { name: '查看', exact: true }).click()
      const drawer = page.getByRole('dialog', {
        name: `「${normal.name}」· 文档列表`,
        exact: true,
      })
      await drawer
        .getByText('FIN-TR-017_差旅报销办法_v2.1.md')
        .first()
        .waitFor()
      const pager = drawer.getByRole('navigation', { name: '草稿文档分页' })
      await pager.getByText(/共 8 份文档/).waitFor()
      assert.equal(
        await drawer.getByRole('button', { name: '提交变更审核' }).count(),
        1,
        '维护者仍应看到提审入口',
      )
      return { draftRows: (await drawer.getByRole('row').count()) - 1 }
    })

    await check(
      'UI-14',
      '有消息时切换助手需确认，确认后新会话归属新助手',
      async () => {
        const page = pages.readerA
        await page.goto(`/assistant?assistant=${assistants.travel.assistantId}`)
        await page.getByRole('textbox', { name: '提问内容' }).waitFor()
        // 等历史消息加载出来，「有消息时切换」的确认分支才会出现。
        await page
          .locator('[aria-label="聊天记录"]')
          .locator('.cite-item')
          .first()
          .waitFor({ timeout: 20_000 })
        await choose(page, '切换助手', assistants.station.name)
        const confirm = page.getByRole('dialog', {
          name: '切换助手',
          exact: true,
        })
        await confirm.waitFor()
        await confirm.getByRole('button', { name: '开始新会话' }).click()
        await confirm.waitFor({ state: 'detached' })
        const input = page.getByRole('textbox', { name: '提问内容' })
        await input.fill('海外高原设备验收专项的驻点津贴是多少？')
        const [accepted] = await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith('/questions') &&
              response.request().method() === 'POST',
          ),
          page.getByRole('button', { name: '发送', exact: true }).click(),
        ])
        assert.equal(accepted.status(), 202)
        const payload = await accepted.json()
        const conversationId = payload.data.conversation.conversationId
        const detail = await page.request.get(
          `/api/v1/conversations/${conversationId}`,
        )
        assert.equal(
          (await detail.json()).data.assistantId,
          assistants.station.assistantId,
        )
        await page
          .locator('[aria-label="聊天记录"]')
          .getByText(/873/)
          .first()
          .waitFor({ timeout: 120_000 })
        return { conversationId, assistant: assistants.station.name }
      },
    )

    await check(
      'UI-15',
      '切换回答模型后提问：请求携带所选 modelId',
      async () => {
        const page = pages.readerA
        const options = await page.request.get('/api/v1/model-configs/options')
        const items = (await options.json()).data.items
        const other = items.find((item) => !item.isDefault)
        assert(other, '需要非默认模型才能验证切换')
        await page.getByRole('textbox', { name: '提问内容' }).waitFor()
        const trigger = page.getByRole('button', { name: /^回答模型：/ })
        await trigger.scrollIntoViewIfNeeded()
        await trigger.click()
        await page
          .getByRole('listbox', { name: '回答模型', exact: true })
          .getByRole('option', { name: other.alias, exact: true })
          .click()
        const input = page.getByRole('textbox', { name: '提问内容' })
        await input.fill('差旅报销要在返程后几个工作日内提交？')
        const [accepted] = await Promise.all([
          page.waitForResponse(
            (response) =>
              new URL(response.url()).pathname.endsWith('/questions') &&
              response.request().method() === 'POST',
          ),
          page.getByRole('button', { name: '发送', exact: true }).click(),
        ])
        assert.equal(accepted.status(), 202)
        const body = accepted.request().postDataJSON()
        assert.equal(body.modelId, other.id, '提问请求应携带切换后的模型')
        // 模型可能不可用：等到「回答 / 失败提示」任一出现即可，关键是请求已按所选模型发出。
        await Promise.race([
          page
            .locator('[aria-label="聊天记录"]')
            .getByText(/工作日|无法|失败|不可用/)
            .first()
            .waitFor({ timeout: 150_000 }),
          page.getByRole('alert').first().waitFor({ timeout: 150_000 }),
        ])
        return { model: other.alias, modelId: other.id }
      },
    )

    await check(
      'UI-11',
      '页面退出登录后回到登录页，受保护路由再次跳转登录',
      async () => {
        const page = pages.readerB
        await page.goto('/knowledge')
        await page
          .getByRole('button', { name: /^退出登录（当前/ })
          .filter({ visible: true })
          .click()
        const dialog = page.getByRole('dialog', {
          name: '退出登录',
          exact: true,
        })
        await dialog.waitFor()
        const [logout] = await Promise.all([
          page.waitForResponse((response) =>
            new URL(response.url()).pathname.endsWith('/auth/logout'),
          ),
          dialog.getByRole('button', { name: '退出登录', exact: true }).click(),
        ])
        assert.equal(logout.status(), 204)
        await page.waitForURL('**/login')
        await page.goto('/knowledge')
        await page.waitForURL((url) => url.pathname === '/login')
        return { logout: 204, redirected: true }
      },
    )
  } finally {
    const uiFailed = (ctx.records ?? []).some(
      (record) => record.status === 'FAIL' && record.id.startsWith('UI-'),
    )
    if (uiFailed && ctx.evidenceDir) {
      // 失败时留一张现场截图，便于人工复核是页面问题还是断言问题。
      await Promise.all(
        Object.entries(pages).map(([key, page]) =>
          page
            .screenshot({ path: `${ctx.evidenceDir}/ui-fail-${key}.png` })
            .catch(() => undefined),
        ),
      )
    }
    await Promise.all(
      opened.map(({ context }) => context.close().catch(() => undefined)),
    )
  }
}
