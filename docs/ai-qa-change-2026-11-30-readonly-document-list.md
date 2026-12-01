# 变更记录：只读成员的发布文档清单（知识库文档列表）

日期：2026-11-30（北京时间）
背景：只读成员在知识库点「查看」，抽屉加载的是维护者的草稿视图，直接显示「你没有该空间的维护权限。」，无法浏览已发布文档。
方案：用户选定方案 A —— 不改授权模型，新增「当前发布快照文档清单」只读接口，抽屉按 `canMaintain` 切换视图。

## 实现

### 后端

| 文件 | 改动 |
| --- | --- |
| `publish/PublishRepository.java` | 新增 `snapshotOfPublication`（发布 → 快照）与 `publishedDocuments`（快照内文档：名称/解析状态/政策状态/有效期/版本/大小/格式，按名称排序）；SQL 用 `v.display_filename AS name` 对齐记录属性名 |
| `publish/PublishService.java` | 透传上述两个查询 |
| `space/SpaceService.java` | 新增 `requireDocumentsVisible(user, spaceId)`：普通成员须「成员 + 当前已发布」，否则 404；管理员可读任意空间 |
| `api/SpaceController.java` | 新增 `GET /api/v1/spaces/{spaceId}/documents`，返回 `{items,total}`；未发布/无快照（管理员）返回空清单 |
| `docs/ai-qa-openapi.yaml` | 新增该路径与 `SpaceDocument`、`SpaceDocumentList` 两个 schema |

授权口径与检索、预览、下载一致：普通成员未发布/已撤回/无权限统一 `404 RESOURCE_NOT_FOUND`（不泄露存在性，响应体不含受限内容）；管理员在未发布空间得到空清单。

### 前端

| 文件 | 改动 |
| --- | --- |
| `src/api/knowledge.ts` | 新增 `SpaceDocument`、`SpaceDocumentList` 类型与 `listSpaceDocuments()` |
| `src/views/KnowledgeView.vue` | 只读成员走 `loadPublishedDocuments()`；抽屉提示改为「只读成员可预览并下载当前已发布版本」；只读表格 5 列（名称/格式·大小/可检索/政策状态/操作），「预览」跳 `/documents/:id?space=...`；维护者草稿视图不变；草稿动作栏（草稿版本、导入新文档、提交变更审核）对只读成员隐藏 |

## 验证

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 契约与实现双向一致 | `cd backend && mvn -q test -Dtest=OpenApiContractTest` | 通过 |
| 前端 lint | `cd frontend && npm run lint` | 通过（0 warning） |
| 前端类型 | `cd frontend && npm run typecheck` | 通过 |
| 端到端回归 | `cd frontend && E2E_CAPTCHA_CODE=E2E7 npm run test:e2e:live` | **142 条：通过 139，待复核 3，失败 0**，171s，运行 `988394`（含分页用例） |

新增用例：

| 用例 | 断言 |
| --- | --- |
| `KB-22` | 读者甲读差旅空间清单 = 当前发布快照 8 份（版本 ID 全等、按名称排序、含政策状态与生效日）；读者乙读受限空间、范围外读者、读者甲读未发布空间均 404 且不泄露 873；管理员读未发布空间为空清单、读已发布与读者同源 |
| `AUTHZ-W08` | 撤回后读者清单 404，管理员清单为空 |
| `UI-10` | 只读成员打开抽屉看到文档清单（无「维护权限」提示、无导入/提审按钮、无草稿版本），点「预览」进入详情并看到「15 个工作日内」 |

实机核对（只读账号 `e2e_2f8682_reader_b`）：抽屉 `GET /spaces/.../documents` 200，列出 8 份文档，预览跳转 `/documents/<id>` 正常渲染；截图见 `docs/e2e-live/988394/readonly-drawer.png`。

## 遗留

- 只读清单只展示**当前**发布快照；最近一次已撤回快照仍只对管理员开放（`source=latest`），与检索口径一致；
- 清单分页由前端切片实现（见[抽屉表格分页](ai-qa-change-2026-11-30-drawer-pagination.md)）；接口仍返回全量快照，规模达数千级时再评估服务端分页；
- 「提交用户（获维护权限）」仍按空间授权派生，未新增全局角色（该问题另议）。
