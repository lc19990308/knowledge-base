import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { chromium } from 'playwright'
import {
  adminAccount,
  baseURL,
  createActor,
  createChecker,
  login,
  preflight,
} from './client.mjs'
import { runId, repoRoot } from './content.mjs'
import { seed } from './seed.mjs'
import { runKnowledge } from './cases/knowledge.mjs'
import { runQa } from './cases/qa.mjs'
import {
  runAccessControl,
  runRevocation,
  runWithdrawal,
} from './cases/access.mjs'
import { runUi } from './cases/ui.mjs'
import { runStream } from './cases/stream.mjs'
import { runLimits } from './cases/limits.mjs'

/**
 * 当前数据库全链路 E2E 入口。
 *
 * 与 `npm run test:e2e`（隔离数据库、固定端口、自动起停）不同：
 * 本入口直接连接已启动的前后端与后端当前连接的数据库，准备带 runId 的
 * 真实账号/空间/文档，跑完把证据写进 docs/e2e-live/<runId>/。
 *
 * 前置：
 *   1. 后端以 CAPTCHA_FIXED_CODE 启动（脚本无法识别随机图形验证码）；
 *   2. 前端 dev server 与后端均在运行；
 *   3. 管理员账号可用（默认 admin，密码见 E2E_ADMIN_PASSWORD）。
 *
 * 环境变量：E2E_LIVE_BASE、E2E_LIVE_BACKEND、E2E_CAPTCHA_CODE、
 * E2E_ADMIN_USER、E2E_ADMIN_PASSWORD、E2E_LIVE_RUN、E2E_BROWSER_CHANNEL。
 */

const startedAt = new Date()
const evidenceDir = join(repoRoot, 'docs', 'e2e-live', runId)
await mkdir(evidenceDir, { recursive: true })

const records = []
const check = createChecker(records, {
  onRecord: async (record) => {
    // 逐条落盘：中途崩溃也能保留已完成用例的证据。
    await appendFile(
      join(evidenceDir, 'cases.jsonl'),
      `${JSON.stringify(record)}\n`,
    )
  },
})

function section(title) {
  console.log(`\n── ${title} ─────────────────────────────────────`)
}

let browser
let ctx
let seeded
let failure
try {
  section('环境检查')
  const health = await preflight()
  console.log(
    `后端健康：${health.backend.status ?? 'UP'}；前端入口：${baseURL}`,
  )

  section('准备管理员会话')
  const admin = await createActor('系统管理员')
  await login(admin, adminAccount)
  console.log(
    `管理员登录成功：${admin.me.displayName}（roles=${admin.me.roles.join(',')}）`,
  )

  section('准备真实数据（当前数据库）')
  seeded = await seed({
    admin,
    loginAs: async (key) => {
      const { accounts } = await import('./content.mjs')
      const { login: signIn } = await import('./client.mjs')
      const actor = await createActor(key)
      await signIn(actor, accounts[key])
      return actor
    },
  })
  for (const line of seeded.log) console.log(`  · ${line}`)
  await writeFile(
    join(evidenceDir, 'seed.json'),
    JSON.stringify(
      {
        runId,
        baseURL,
        spaces: seeded.spaces,
        docs: seeded.docs,
        assistants: seeded.assistants,
        published: seeded.published,
        users: Object.fromEntries(
          Object.entries(seeded.users).map(([key, user]) => [
            key,
            {
              userId: user.userId,
              displayName: user.displayName,
              roles: user.roles,
            },
          ]),
        ),
      },
      null,
      2,
    ),
  )

  ctx = {
    ...seeded,
    runId,
    // 用例里直接解构 admin；seed 的 actors 已包含管理员会话。
    admin: seeded.actors.admin,
    state: {},
    records,
    evidenceDir,
  }

  // E2E_ONLY 用于只跑某一组（例如短超时验证流式回退），默认跑全部。
  const only = process.env.E2E_ONLY?.trim() ?? ''
  const enabled = (group) => only === '' || only === group

  if (enabled('knowledge')) {
    section('知识库链路：导入 → 草稿 → 审核 → 发布 → 检索 → 下载')
    await runKnowledge(ctx, check)
  }

  if (enabled('qa')) {
    section('问答链路：多角色、同题不同权限、无依据、用量归属')
    await runQa(ctx, check)
  }

  if (enabled('ui')) {
    section('浏览器链路：多角色登录、导航与路由权限、文档预览、提问引用')
    browser = await chromium.launch({
      channel: process.env.E2E_BROWSER_CHANNEL ?? 'chrome',
      headless: true,
    })
    await runUi(ctx, check, { browser })
  }

  if (enabled('access')) {
    section('权限与越权：纵向、横向 IDOR、CSRF、停用、登出')
    await runAccessControl(ctx, check)

    section('撤权：权限收回后历史答案、引用与原件立即不可用')
    await runRevocation(ctx, check)

    section('撤回：发布撤回后检索、预览、引用与快照来源')
    await runWithdrawal(ctx, check)
  }

  if (enabled('stream')) {
    section('流式回答：增量、结束回放、超时回退轮询')
    await runStream(ctx, check)
  }

  if (enabled('limits')) {
    section('限制与上下文：限流 429、超长输入、多轮无记忆、长上下文、模型切换')
    await runLimits(ctx, check)
  }
} catch (error) {
  failure = error
  console.error('\n本轮执行中断：', error)
  await writeFile(
    join(evidenceDir, 'run-error.json'),
    JSON.stringify(
      {
        runId,
        message: String(error?.stack ?? error),
        records: records.length,
      },
      null,
      2,
    ),
  )
} finally {
  if (browser) await browser.close().catch(() => undefined)
  if (ctx) {
    for (const actor of Object.values(ctx.actors ?? {})) {
      await actor.close?.().catch(() => undefined)
    }
  }
}

const passed = records.filter((record) => record.status === 'PASS').length
const warned = records.filter((record) => record.status === 'WARN')
const failed = records.filter((record) => record.status === 'FAIL')
const finishedAt = new Date()
const summary = {
  runId,
  baseURL,
  startedAt: startedAt.toISOString(),
  finishedAt: finishedAt.toISOString(),
  durationMs: finishedAt - startedAt,
  total: records.length,
  passed,
  warned: warned.length,
  failed: failed.length,
  interrupted: failure ? String(failure.message ?? failure) : null,
  failures: failed.map((record) => ({
    id: record.id,
    title: record.title,
    error: record.error,
  })),
  warnings: warned.map((record) => ({
    id: record.id,
    title: record.title,
    error: record.error,
  })),
  seed: seeded
    ? {
        spaces: Object.keys(seeded.spaces),
        documents: Object.values(seeded.docs).reduce(
          (sum, list) => sum + list.length,
          0,
        ),
        assistants: Object.keys(seeded.assistants),
        users: Object.keys(seeded.users),
      }
    : null,
}

await writeFile(
  join(evidenceDir, 'summary.json'),
  JSON.stringify(summary, null, 2),
)
await writeFile(join(evidenceDir, 'report.md'), renderReport(records, summary))

console.log(`\n════════ 结果 ════════`)
console.log(
  `用例 ${summary.total} 条：通过 ${passed}，待复核 ${warned.length}，失败 ${failed.length}，耗时 ${Math.round(summary.durationMs / 1000)}s`,
)
console.log(`证据目录：${evidenceDir}`)
for (const record of warned)
  console.log(`  △ ${record.id} ${record.title}\n    ${record.error}`)
if (failed.length) {
  for (const record of failed)
    console.log(`  ✗ ${record.id} ${record.title}\n    ${record.error}`)
}
if (failure) console.log(`\n执行中断：${summary.interrupted}`)
// SSE 连接可能仍挂在连接池里，显式退出避免进程停在事件循环。
process.exit(failure || failed.length ? 1 : 0)

/** 生成给人看的报告：按前缀分组统计，失败项单列。 */
function renderReport(all, info) {
  const groups = new Map()
  for (const record of all) {
    const key = record.id.split('-')[0]
    const bucket = groups.get(key) ?? { total: 0, passed: 0, failed: [] }
    bucket.total += 1
    if (record.status === 'PASS') bucket.passed += 1
    else bucket.failed.push(record)
    groups.set(key, bucket)
  }
  const lines = [
    `# 当前数据库全链路 E2E 报告（${runId}）`,
    '',
    `- 入口：${info.baseURL}`,
    `- 开始：${info.startedAt}`,
    `- 结束：${info.finishedAt}`,
    `- 用例：${info.total} 条，通过 ${info.passed}，待人工复核 ${info.warned}，失败 ${info.failed}`,
    info.interrupted ? `- 中断：${info.interrupted}` : null,
    '',
    '## 分组结果',
    '',
    '| 分组 | 用例 | 通过 | 失败 |',
    '| --- | ---: | ---: | ---: |',
    ...[...groups.entries()].map(
      ([key, bucket]) =>
        `| ${key} | ${bucket.total} | ${bucket.passed} | ${bucket.failed.length} |`,
    ),
    '',
    '## 用例明细',
    '',
    '| ID | 用例 | 结果 | 耗时 |',
    '| --- | --- | --- | ---: |',
    ...all.map(
      (record) =>
        `| ${record.id} | ${record.title} | ${record.status === 'PASS' ? '通过' : record.status === 'WARN' ? '待复核' : '失败'} | ${record.durationMs}ms |`,
    ),
  ]
  if (info.warnings.length) {
    lines.push('', '## 待人工复核（语义/措辞类断言）', '')
    for (const item of info.warnings) {
      lines.push(
        `- **${item.id}** ${item.title}`,
        '',
        '  ```',
        `  ${item.error}`,
        '  ```',
      )
    }
  }
  if (info.failures.length) {
    lines.push('', '## 失败详情', '')
    for (const item of info.failures) {
      lines.push(
        `### ${item.id} ${item.title}`,
        '',
        '```',
        item.error,
        '```',
        '',
      )
    }
  }
  return `${lines.filter((line) => line !== null).join('\n')}\n`
}
