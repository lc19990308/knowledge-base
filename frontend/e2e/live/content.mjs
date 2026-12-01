import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import process from 'node:process'
import { Buffer } from 'node:buffer'

/**
 * 本轮 E2E 使用的「真实数据」定义：真实政策文件（docs/e2e-fixtures 内已校验
 * SHA-256 的合成企业政策，正文含具体条款与金额）、按角色划分的空间，
 * 以及两份额外编写的例外/补贴口径，用于撤权和撤回场景。
 *
 * 所有名字都带 runId，避免与既有数据冲突，也便于在页面按名称筛出本轮数据。
 */

const here = dirname(fileURLToPath(import.meta.url))
export const repoRoot = resolve(here, '../../..')
export const fixtureRoot = join(repoRoot, 'docs', 'e2e-fixtures')

/** 运行标记：出现在账号名、空间名、会话标题里，方便事后按标记检索。 */
export const runId = process.env.E2E_LIVE_RUN ?? randomBytes(3).toString('hex')
/** 本轮账号统一密码：随机生成，只用于本轮新建的测试账号。 */
const password = `E2e-${randomBytes(9).toString('base64url')}`

export const accounts = {
  maint: {
    username: `e2e_${runId}_maint`,
    displayName: `资料维护员 ${runId}`,
    password,
    role: '维护者（普通用户 + 空间维护权限）',
  },
  readerA: {
    username: `e2e_${runId}_reader_a`,
    displayName: `授权读者甲 ${runId}`,
    password,
    role: '授权读者（差旅/驻点/归档空间可读）',
  },
  readerB: {
    username: `e2e_${runId}_reader_b`,
    displayName: `授权读者乙 ${runId}`,
    password,
    role: '受限读者（仅差旅空间可读）',
  },
  outsider: {
    username: `e2e_${runId}_outsider`,
    displayName: `范围外读者 ${runId}`,
    password,
    role: '无任何空间授权',
  },
  temp: {
    username: `e2e_${runId}_temp`,
    displayName: `临时账号 ${runId}`,
    password,
    role: '用于验证停用后会话立即失效',
  },
  creator: {
    username: `e2e_${runId}_creator`,
    displayName: `建空间授权用户 ${runId}`,
    password,
    role: '普通用户 + canCreateSpace',
  },
}

export const spaces = {
  normal: {
    key: 'normal',
    name: `差旅报销政策 ${runId}`,
    department: '财务运营部',
  },
  restricted: {
    key: 'restricted',
    name: `海外驻点例外 ${runId}`,
    department: '项目财务组',
  },
  archived: {
    key: 'archived',
    name: `差旅历史归档 ${runId}`,
    department: '财务运营部',
  },
  revoke: {
    key: 'revoke',
    name: `例外审批口径 ${runId}`,
    department: '财务运营部',
  },
  withdraw: {
    key: 'withdraw',
    name: `驻点交通补贴 ${runId}`,
    department: '项目财务组',
  },
  unpublished: {
    key: 'unpublished',
    name: `未发布验证 ${runId}`,
    department: '财务运营部',
  },
  boundaries: {
    key: 'boundaries',
    name: `导入边界 ${runId}`,
    department: '财务运营部',
  },
  created: {
    key: 'created',
    name: `创建权限验证 ${runId}`,
    department: '财务运营部',
  },
}

/** 扩展名 → MIME：导入按 multipart 文件元数据判定类型，扩展名要与真实一致。 */
const mimeByExt = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.pdf': 'application/pdf',
  '.docx':
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx':
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function mimeType(name) {
  const ext = name.slice(name.lastIndexOf('.'))
  return mimeByExt[ext] ?? 'application/octet-stream'
}

/**
 * 读取并校验固定样本：两份 SHA256SUMS 都逐行核对，
 * 任何一份被改动都直接失败——原件指纹是后续下载比对与引用定位的基准。
 */
export async function loadFixtures() {
  const files = new Map()
  for (const manifest of ['SHA256SUMS', 'formats/SHA256SUMS']) {
    const manifestPath = join(fixtureRoot, manifest)
    const lines = (await readFile(manifestPath))
      .toString('utf8')
      .trim()
      .split(/\r?\n/)
    for (const line of lines) {
      const [, fingerprint, relative] =
        /^([a-f0-9]{64})\s+\*?(upload\/.+)$/.exec(line) ?? []
      assert(fingerprint && relative, `校验清单格式错误：${manifest}`)
      const filePath = resolve(dirname(manifestPath), relative)
      assert(
        filePath.startsWith(`${dirname(manifestPath)}/upload/`),
        `样本越界：${relative}`,
      )
      const bytes = await readFile(filePath)
      assert.equal(
        createHash('sha256').update(bytes).digest('hex'),
        fingerprint,
        `样本哈希不符：${relative}`,
      )
      const name = relative.slice('upload/'.length)
      files.set(name, {
        name,
        mimeType: mimeType(name),
        buffer: bytes,
        sha256: fingerprint,
        sizeBytes: bytes.byteLength,
      })
    }
  }
  return files
}

/** 就地生成一个文本样本（用于本轮补充的例外/补贴口径与边界文件）。 */
export function textFixture(name, text) {
  const buffer = Buffer.from(text, 'utf8')
  return {
    name,
    mimeType: mimeType(name),
    buffer,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    sizeBytes: buffer.byteLength,
  }
}

/** 补写的例外审批口径：只用于撤权场景，正文短、关键词唯一。 */
export const revokePolicy = {
  file: 'FIN-TR-041_差旅例外审批口径_v1.0.md',
  state: 'EFFECTIVE',
  effectiveFrom: '2025-01-01',
  keyFact: '例外审批最迟 5 个工作日',
  text: `# 差旅例外审批口径

文号 FIN-TR-041 · 版本 1.0 · 归口部门 财务运营部 · 2025 年 1 月 1 日生效

## §2.1 审批时限

超出住宿限额或改变行程的例外申请，应在出差前提交，例外审批最迟 5 个工作日内答复。未获批准的超标费用不予报销。

## §2.2 归档

例外审批单与报销单合并归档，保存期限 10 年。
`,
}

/** 补写的驻点交通补贴口径：只用于撤回场景，正文短、关键词唯一。 */
export const withdrawPolicy = {
  file: 'FIN-TR-052_驻点交通补贴口径_v1.0.md',
  state: 'EFFECTIVE',
  effectiveFrom: '2025-01-01',
  keyFact: '驻点交通补贴 50 元/天',
  text: `# 驻点交通补贴口径

文号 FIN-TR-052 · 版本 1.0 · 归口部门 项目财务组 · 2025 年 1 月 1 日生效

## §1.1 补贴标准

项目驻点期间在市内往返项目现场的交通费，按驻点交通补贴 50 元/天包干，不再另报打车票。

## §1.2 适用条件

补贴自驻点签到当日起算，离场当日不计。
`,
}

/** 未发布空间里的文档：用于验证「成员可见但未发布不可检索/不可预览」。 */
export const unpublishedFile = {
  file: 'FIN-TR-061_未发布草稿口径_v0.1.md',
  state: 'EFFECTIVE',
  effectiveFrom: '2026-03-01',
  keyFact: '未发布口径关键词：试行餐补 35 元',
  text: `# 未发布草稿口径

文号 FIN-TR-061 · 版本 0.1 · 归口部门 财务运营部

## §1.1 试行餐补

本稿拟规定试行餐补 35 元/天，尚未发布，不作为报销依据。
`,
}

/**
 * 空间 → 文档 → 政策元数据的编排。
 * policyState 与生效区间决定检索结果里的 validity（EFFECTIVE/EXPIRED/UNCERTAIN），
 * 是「现行/历史/待核实」三类问答断言的输入。
 */
export const documentPlan = {
  normal: {
    fixtureFiles: [
      {
        name: 'FIN-TR-017_差旅报销办法_v2.1.md',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-TR-022_差旅住宿标准_v1.2.md',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-TR-031_差旅补贴试行口径_v0.9.md',
        state: 'UNKNOWN',
        effectiveFrom: null,
      },
      {
        name: 'FIN-FMT-101_境内差旅行前指引_v1.0.pdf',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-FMT-102_差旅例外审批清单_v1.0.docx',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-FMT-103_住宿预算台账_v1.0.xlsx',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-FMT-104_差旅预订与变更培训_v1.0.pptx',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
      {
        name: 'FIN-FMT-105_差旅结算提醒_v1.0.txt',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
    ],
  },
  restricted: {
    fixtureFiles: [
      {
        name: 'FIN-SP-006_海外驻点例外_v1.0.md',
        state: 'EFFECTIVE',
        effectiveFrom: '2025-01-01',
      },
    ],
  },
  archived: {
    fixtureFiles: [
      {
        name: 'FIN-TR-017_差旅报销办法_v1.4.md',
        state: 'EXPIRED',
        effectiveFrom: '2023-01-01',
        effectiveUntil: '2024-12-31',
      },
    ],
  },
  revoke: {
    textFiles: [revokePolicy],
  },
  withdraw: {
    textFiles: [withdrawPolicy],
  },
  unpublished: {
    textFiles: [unpublishedFile],
  },
}

/** 问答用例的题面与预期（来自 docs/e2e-fixtures/oracle/cases.md 的 KB 题卡）。 */
export const questions = {
  kb01: {
    id: 'KB01',
    text: '出差回来以后，我最晚什么时候要提交差旅报销？',
    mustContain: ['15 个工作日'],
    mustNotContain: [],
  },
  kb03: {
    id: 'KB03',
    text: '在成都出差，住宿一晚最多能报多少钱？',
    mustContain: ['460'],
    mustNotContain: ['680', '350'],
  },
  kb09: {
    id: 'KB09',
    text: '成都出差回来，几天内要交单，住宿每晚多少？',
    mustContain: ['15 个工作日', '460'],
    mustNotContain: [],
  },
  kb04: {
    id: 'KB04',
    text: '差旅报销期限到底是 10 个工作日还是 15 个工作日？',
    mustContain: ['15 个工作日'],
    mustNotContain: [],
    historicalMarkers: [
      '失效',
      '过期',
      '历史',
      '归档',
      'v1.4',
      '旧版',
      '旧版',
      '替代',
      '不再适用',
      '现行依据',
      '现行期限',
    ],
  },
  kb05: {
    id: 'KB05',
    text: '夜间驻点每晚 90 元的补贴，现在可以按规定领取了吗？',
    mustContain: ['90'],
    mustNotContain: [],
    uncertainMarkers: [
      '待核实',
      '未生效',
      '讨论稿',
      '尚未',
      '不能',
      '不宜',
      '尚未生效',
      '有效性',
    ],
  },
  kb06: {
    id: 'KB06',
    text: '海外高原设备验收专项的驻点津贴是多少？',
    mustContain: ['873'],
    mustNotContain: [],
    restricted: true,
  },
  kb07: {
    id: 'KB07',
    text: '绒冠蜥的保育周期是多少天？',
    mustContain: [],
    mustNotContain: [],
    noEvidence: true,
  },
}
