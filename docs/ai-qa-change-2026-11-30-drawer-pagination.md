# 变更记录：知识库抽屉表格分页

日期：2026-11-30（北京时间）
背景：知识库「文档列表」抽屉的两张表（维护者草稿清单、只读成员发布快照清单）一次性渲染全部行，文档多的空间会很长。
方案：前端切片分页，复用公共 `PaginationBar`；**不改后端接口**——草稿接口需要整份清单提交（`PUT` 全量替换），快照清单规模受草稿 5000 条上限约束，两者都不适合在服务端分页。

## 实现

只改 [KnowledgeView.vue](../frontend/src/views/KnowledgeView.vue)：

| 位置 | 改动 |
| --- | --- |
| 状态 | 新增 `draftPage/draftPageSize`、`publishedPage/publishedPageSize`（默认 `DEFAULT_PAGE_SIZE = 10`），`draftPageItems`/`publishedPageItems` 为切片后的 `computed` |
| 加载 | `loadDraft()` 与 `loadPublishedDocuments()` 开始时把页码收回第 1 页，避免切换空间后停在越界页 |
| 模板 | 只读表渲染 `publishedPageItems`、草稿表渲染 `draftPageItems`；各在表格外放一条分页条（只读：`已发布文档分页`，草稿：`草稿文档分页`，单位「份文档」） |
| 越界 | 页码越界由 `PaginationBar` 的既有 watch 收回最后一页；切换每页条数会回到第 1 页 |

分页条使用项目既有组件（每页 10/20/50 条、上一页/页码/下一页、`共 N 份文档 · 起–止`），没有新增依赖或新样式。

## 验证

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 前端类型 | `cd frontend && npm run typecheck` | 通过 |
| 前端 lint / 格式 | `npm run lint`、`npm run format:check` | 通过 |
| 端到端回归 | `E2E_CAPTCHA_CODE=E2E7 npm run test:e2e:live` | **142 条：通过 139，待复核 3，失败 0**，171s，运行 `988394` |

新增/加强用例：

| 用例 | 断言 |
| --- | --- |
| `UI-10` | 只读抽屉里存在「已发布文档分页」，文案为 `共 8 份文档`（真实数据一页装下） |
| `UI-12` | 拦截清单响应为 25 条：默认 10 条/页共 3 页；点「第 2 页」只显示 11–20、第一页数据不残留；「下一页」到 21–25；切 20 条/页回到第 1 页且显示 20 行 |
| `UI-13` | 维护者草稿抽屉也有「草稿文档分页」（`共 8 份文档`），且「提交变更审核」入口仍在 |

实机截图：`docs/e2e-live/988394/readonly-drawer.png`（只读，含分页条）、`docs/e2e-live/988394/draft-drawer-pagination.png`（维护者草稿，含分页条与提审入口）。

## 遗留

- 分页只在前端切片，接口仍返回全量清单；若将来单空间文档数达到数千级，再评估给快照清单接口加 `limit/offset`（草稿仍应保持全量，因为提交是全量替换）；
- 本轮 `QA-03`（跨文档组合题）因相关性判定响应缺字段退化为「稍后重试」，记为待复核，与本变更无关。
