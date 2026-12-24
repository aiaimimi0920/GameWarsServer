# GameWars 分片秒玩协议、HTTP API 与 SpringBok 部署契约

本文档定义 `GameWarsServer`（`https://gamewars.aiaimimi.com`）与 `GameWarsClient`（`gamewars-core` Rust 引擎、`gamewars-sdk.js`、五端原生客户端及 `gamewars-cli`）之间的正式协议契约。

## 1. 游戏包与爽点直达预算（`gamewars.game.json`）

- **容量红线**：整包总上限 **1 GiB（`1,073,741,824` bytes）**，单文件分块上限 **32 MiB（`33,554,432` bytes）**，最多 `512` 个文件。
- **爽点切片**：必须声明 `1–3` 个 `climaxSlices`，每个 `.mp4` 实机短片经服务端 ISO-BMFF `ftyp` + `moov/mvhd` O(1) 内存探针核验严格落在 **`10.0s–15.0s`（`10,000–15,000 ms`）**。
- **首跳预算**：任意爽点的 `unique(entry + bootFiles + presetPath + preloadFiles)` 去重总字节不得超过 **25 MiB（`26,214,400` bytes）**。

## 2. 宿主沙箱桥接协议（`gamewars-bridge-v1`）

对外游戏 HTML/SVG 均下发 `Content-Security-Policy: sandbox allow-scripts; ...` 及 `X-GameWars-Content-Sha256`。Web 宿主使用无 `allow-same-origin` 的 `<iframe sandbox="allow-scripts">`，游戏内 `gamewars-sdk.js` 在首帧握手时转交 `MessageChannel` 专属端口并绑定单局 `sessionId`：

- `gamewars:sdk-hello` → 宿主认领专属 `MessagePort` 并回复 `gamewars:init`（携带 `sessionId`、`mode`、`sliceId`、`preset` 与 `initialSave`）及当前页面 `gamewars:lifecycle`（`pause` / `resume`）。仅在当前身份成功读取云端 `progress` 后，Web 宿主附带 `initialSaveSlot: "progress"`；此时即使 `initialSave: null` 也无需重复自动读该槽。旧宿主、访客、审核、请求失败或其他槽位仍按原逻辑恢复；手动读取始终重新请求。
- `gamewars:ready` → 宿主冻结后台预热并零黑屏切换至交互画布
- `gamewars:save` / `gamewars:save:ack` → 代理写入 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:load` / `gamewars:load:ack` → 代理读取 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:delete-save` / `gamewars:delete-save:ack` → 代理删除 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:list-saves` / `gamewars:list-saves:ack` → 代理列出 `/v1/me/games/:gameId/saves`

## 3. HTTP API 路由总表

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /healthz` | 公开 | 存活探针与固定 `sourceSha` / `version` |
| `GET /readyz` / `GET /readyz/games` | 公开 | 只读探测身份配置、15 张 D1 表与私有 R2 存储就绪状态 |
| `GET /v1/games/feed` | 公开（边缘 SWR + `ETag` `304`） | 分片秒玩信息流，支持 `limit`、`after`、`orientation`、`q`。默认含原生 VFS 所需的可信 `files` 摘要；Web 可选 `view=cards`，仅省略 `files`，保留入口、爽点预设与预热依赖。原生条件刷新可协商下述增量清单。 |
| `GET \| HEAD /v1/games/feed/:pubId` | 公开（边缘 SWR + `ETag` `304`） | 单款已上架作品详情（含 `files` 摘要清单，供精准分享直达） |
| `GET \| HEAD /v1/games/play/:pubId/*path` | 公开（实时核验上架） | 流式返回游戏分块（`Range` `206` / `ETag` `304`；缺子文件返回 `404 GAME_FILE_NOT_FOUND`，已下架返回 `410 PUBLICATION_UNLISTED`） |
| `GET \| HEAD /v1/games/preview/:ticket/*path` | 10 分钟能力票据 | 审核员/创作者隔离沙箱实测流（`private, no-store`） |
| `GET /v1/games/feed/:pubId/social` | 公开（`ETag` `304`） | 作者公开资料及作品喜欢、收藏、作者粉丝总数（`followerCount`） |
| `GET /v1/games/creators/:creatorId` | 公开（`ETag` `304`） | 作者公开主页（含 `followerCount`）与已上架作品分页 |
| `POST /v1/games` / `GET /v1/me/games` | NAccount | 登记新游戏与查询本人名下游戏 |
| `GET \| POST /v1/games/:id/versions` | Owner | 查询版本或提交 `gamewars.game.json` 清单并返回差量 `missingBlobs` |
| `PUT /v1/games/:id/versions/:verId/blobs/:sha256` | Owner | `FixedLengthStream` 上传缺失分块并核验 SHA-256 与 MP4 时长 |
| `POST /v1/games/:id/versions/:verId/submit` | Owner | 核对全部分块与 R2 `head` 后提交独立审核 |
| `GET /v1/game-reviews` | 审核名单 | 查询他人待审分片游戏版本 |
| `GET /v1/game-versions/:verId` | Owner / 审核名单 | 读取版本详情与缺失块列表 |
| `POST /v1/game-versions/:verId/preview-tickets` | Owner / 审核名单 | 签发 10 分钟预览能力票据 |
| `POST /v1/game-versions/:verId/review` | 审核名单 | 禁止自审；`approved` 要求 `verifiedSliceIds` 100% 覆盖爽点 |
| `POST /v1/game-versions/:verId/publish` | Owner | 发布已批准版本并刷新边缘缓存 |
| `POST /v1/game-publications/:pubId/unlist` | Owner | 即时下架并清理边缘缓存 |
| `GET /v1/me/games/:gameId/saves` | NAccount | 列出当前账号在该游戏下的云存档槽（最多 16 槽） |
| `GET \| PUT /v1/me/games/:gameId/saves/:slot` | NAccount | 跨端 CAS 云存档读写（冲突返回 `409 SAVE_REVISION_CONFLICT`） |
| `DELETE /v1/me/games/:gameId/saves/:slot` | NAccount | 删除指定云存档槽与 R2 对象（可选 `?expectedRevision=<n>` CAS 保护） |
| `GET /v1/me/games/:pubId/social` | NAccount | 读取作品社交计数（含 `followerCount`）及本人喜欢/收藏/关注状态 |
| `PUT /v1/me/games/:pubId/social/:kind` | NAccount | 幂等切换 `like` / `bookmark` / `follow` |
| `GET \| PUT /v1/me/game-creator` | NAccount | 读取或更新本人公开创作者昵称与简介 |
| `GET /v1/me/game-social?kind=...` | NAccount | 分页读取我的喜欢、收藏或关注作者作品。默认返回摘要；`view=cards` 在同一次私有查询中返回与公开流同结构的可播放卡片，不进入公共缓存。 |

### 原生文件清单增量刷新

首次加载仍使用默认完整页。持有同源同筛选条件的完整页标签时，原生 GET 可与 `If-None-Match` 一起发送 `X-GameWars-Known-Manifests`：最多 20 个 `publicationId:versionId`（小写 UUID v4，以英文逗号连接，无空格，不重复发布 ID）。该头不能搭配 `view=cards` 或 HEAD，不含账号、文件名或存档。旧服务忽略协商头并返回完整页时按原逻辑处理。

- 完整页未变仍返回 `304`。变化时返回完整卡片顺序及 `nextAfter`；只有发布 ID 与不可变版本 ID 都匹配的记录可用 `filesUnchanged: true` 代替 `files`。其余记录携带完整文件表。换文件必须创建新版本，不得原地修改已发布版本的文件表。
- 增量响应为 `private, no-store`，`X-GameWars-Feed-ETag` 是重建后完整页的标签，供下次 `If-None-Match` 使用，不作为增量正文的强 `ETag`。共享边缘缓存、单飞与发布失效仍只使用完整页。
- 原生公开首屏（`limit=20`、无搜索词和游标、非卡片视图）回源时，Worker 可按 D1 绑定复用最近一页每款 8–512 个文件的完整清单。每次仍以同一条查询检查当前上架条件、排序和切片；仅发布 ID、版本 ID、文件数和总字节都匹配时跳过文件聚合。此优化不依赖客户端声明，冷启动或快照未命中时照常读取，完整页标签仍由完整正文计算。
- 同一 Worker 实例内，每个 D1 绑定最多保留一页不超过 2 MiB 的完整编码正文及对应强标签。回源后必须确认游标、顺序、全部卡片字段和清单一致才复用编码；边缘增量响应只在强标签一致时复用已解析对象，标签不同则读取边缘实际返回的正文。两条路径都不缓存客户端专属增量结果。
- 客户端仅声明已完整校验且至少 8 个文件的远端清单。收到复用标记须核对本次声明、版本、文件数和当前授权，整页核验成功后再提交。来源或游戏会话已切换、清单失效或被撤销时丢弃过期结果。

## 4. SpringBok 部署与保数据升级

- `.sba/manifest.json`（v3，`id: "gamewars-server"`）与 `.sba/deployment.json`（v2，`target: "cloudflare-workers"`）声明单账号 Worker、自定义域名（`https://gamewars.aiaimimi.com`）、D1 数据库与私有 R2 存储桶。
- `deploy` 校验目标 Worker 未占用、D1 为空库、R2 关闭公开访问与 `https://auth.aiaimimi.com` OIDC Discovery 正常后，应用 `db/*.sql` 并上传 Worker、Static Assets、限流绑定、自定义域名与每分钟定时清理触发器。
- `update` 在迁移前导出 D1 快照至同实例私有 R2 `_sba_backups/<taskId>/<sha256>.sql` 并独立读回校验，迁移后逐表核对全部持久业务行摘要与非备份 R2 对象清单未丢失（`backup-created` + `data-preserved`），再切换新版本 Worker。
- `verify` 不使用云部署写凭据，只读核验 `/healthz`、`/readyz`、`/readyz/games`、`/auth/session` 与 `/v1/games/feed?limit=1`。
