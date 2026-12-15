import assert from 'node:assert/strict'
import { browserRequest } from './support.mjs'

const UI_TIMEOUT = 10_000
const RESPONSES_PROTOCOL = 'openai_responses'
const RESPONSES_LABEL = 'OpenAI Responses 协议（/v1/responses，新版网关）'
const MAGPIE_BASE_URL = 'http://127.0.0.1:3425/v1'

/**
 * 验证模型配置弹窗中的 OpenAI Responses 协议选项，以及选择后表单校验与保存链路。
 * 使用本机 Magpie 地址并保持模型停用，只验证配置接受条件，不请求真实网关。
 */
export async function runModelProtocol({ admin, api, step, runId }) {
  const { page } = admin
  assert.ok(typeof runId === 'string' && runId.trim(), 'runId 缺失')

  await step(
    'AD03-RESPONSES',
    '模型配置包含 OpenAI Responses 协议选项并通过本机 Magpie 地址校验保存',
    page,
    async () => {
      const alias = `E2E ${runId} Responses 协议模型`
      const modelName = 'e2e-responses-placeholder'
      const credentialRef = 'e2e:unconfigured'

      await page.goto('/settings')
      await page
        .getByText('正在加载…', { exact: true })
        .waitFor({ state: 'hidden', timeout: UI_TIMEOUT })
      await page
        .getByRole('button', { name: /新建模型配置$/ })
        .click({ timeout: UI_TIMEOUT })

      const dialog = page.getByRole('dialog', {
        name: '新建模型配置',
        exact: true,
      })
      const trigger = dialog.getByRole('button', { name: /^协议：/ })
      // 弹出菜单会监听滚动，先滚入视口再展开，避免被上移的视口收起。
      await trigger.scrollIntoViewIfNeeded({ timeout: UI_TIMEOUT })
      await trigger.click({ timeout: UI_TIMEOUT })

      const listbox = dialog.getByRole('listbox', {
        name: '协议',
        exact: true,
      })
      const optionLabels = (
        await listbox.getByRole('option').allInnerTexts()
      ).map((text) => text.replace(/^✓\s*/, '').trim())
      assert.ok(
        optionLabels.includes(RESPONSES_LABEL),
        `协议下拉缺少「OpenAI Responses 协议」选项：${JSON.stringify(optionLabels)}`,
      )

      await listbox
        .getByRole('option', { name: RESPONSES_LABEL, exact: true })
        .click({ timeout: UI_TIMEOUT })
      assert.equal(
        await trigger.getAttribute('aria-label'),
        `协议：${RESPONSES_LABEL}`,
      )

      await dialog.getByLabel('模型别名', { exact: true }).fill(alias)
      await dialog.getByLabel('网关地址', { exact: true }).fill(MAGPIE_BASE_URL)
      await dialog.getByLabel('模型 ID', { exact: true }).fill(modelName)
      await dialog.getByLabel('凭据引用', { exact: true }).fill(credentialRef)
      await dialog
        .getByRole('switch', { name: '启用', exact: true })
        .setChecked(false)

      // 提交前先确认原生表单约束全部通过，证明协议选择没有破坏既有校验。
      const formValidity = await dialog.locator('form').evaluate((form) => ({
        valid: form.checkValidity(),
        invalid: Array.from(form.querySelectorAll(':invalid'), (control) =>
          control.id
            ? `${control.id}：${control.validationMessage}`
            : control.validationMessage,
        ),
      }))
      assert.deepEqual(
        formValidity.invalid,
        [],
        `模型配置表单校验失败：${JSON.stringify(formValidity)}`,
      )
      assert.equal(formValidity.valid, true)

      const response = await browserRequest(
        page,
        'POST',
        /\/model-configs$/,
        () =>
          dialog
            .getByRole('button', { name: '保存', exact: true })
            .click({ timeout: UI_TIMEOUT }),
        201,
      )
      const created = response.data
      assert.ok(created.id, '创建响应缺少模型配置 ID')
      assert.deepEqual(
        [
          created.alias,
          created.protocol,
          created.baseUrl,
          created.modelName,
          created.credentialRef,
          created.enabled,
          created.isDefault,
        ],
        [
          alias,
          RESPONSES_PROTOCOL,
          MAGPIE_BASE_URL,
          modelName,
          credentialRef,
          false,
          false,
        ],
      )
      await dialog.waitFor({ state: 'hidden', timeout: UI_TIMEOUT })

      // 从列表接口读回，确认协议值确实持久化而不是只停留在表单里。
      const { data: listed } = await api(admin, '/model-configs?limit=200')
      const persisted = listed.items.find((item) => item.id === created.id)
      assert.ok(persisted, '模型配置列表缺少刚创建的项目')
      assert.deepEqual(
        [
          persisted.alias,
          persisted.protocol,
          persisted.baseUrl,
          persisted.modelName,
          persisted.credentialRef,
          persisted.enabled,
        ],
        [
          alias,
          RESPONSES_PROTOCOL,
          MAGPIE_BASE_URL,
          modelName,
          credentialRef,
          false,
        ],
      )

      // 清理：删除本次创建的停用模型配置，避免测试数据在库里累积。
      // If-Match 取自创建响应的 ETag（带引号强 ETag，原样回传）。
      await api(admin, `/model-configs/${created.id}`, {
        method: 'DELETE',
        status: 204,
        headers: { 'If-Match': response.headers.etag },
      })

      return {
        options: optionLabels,
        protocol: created.protocol,
        alias,
        baseUrl: created.baseUrl,
        requestId: response.requestId,
      }
    },
  )
}
