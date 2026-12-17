# GameWars 分片秒玩协议、HTTP API 与 SpringBok 部署契约

本文档定义 `GameWarsServer`（`https://gamewars.aiaimimi.com`）与 `GameWarsClient`（`gamewars-core` Rust 引擎、`gamewars-sdk.js`、五端原生客户端及 `gamewars-cli`）之间的正式协议契约。

## 1. 游戏包与爽点直达预算（`gamewars.game.json`）

- **容量红线**：整包总上限 **1 GiB（`1,073,741,824` bytes）**，单文件分块上限 **32 MiB（`33,554,432` bytes）**，最多 `512` 个文件。
- **爽点切片**：必须声明 `1–3` 个 `climaxSlices`，每个 `.mp4` 实机短片经服务端 ISO-BMFF `ftyp` + `moov/mvhd` O(1) 内存探针核验严格落在 **`10.0s–15.0s`（`10,000–15,000 ms`）**。
- **首跳预算**：任意爽点的 `unique(entry + bootFiles + presetPath + preloadFiles)` 去重总字节不得超过 **25 MiB（`26,214,400` bytes）**。

## 2. 宿主沙箱桥接协议（`gamewars-bridge-v1`）

对外游戏 HTML/SVG 均下发 `Content-Security-Policy: sandbox allow-scripts; ...` 及 `X-GameWars-Content-Sha256`。Web 宿主使用无 `allow-same-origin` 的 `<iframe sandbox="allow-scripts">`，游戏内 `gamewars-sdk.js` 在首帧握手时转交 `MessageChannel` 专属端口并绑定单局 `sessionId`：

- `gamewars:sdk-hello` → 宿主认领专属 `MessagePort` 并回复 `gamewars:init`（携带 `sessionId`、`mode`、`sliceId`、`preset` 与 `initialSave`）及当前页面 `gamewars:lifecycle`（`pause` / `resume`）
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
| `GET /v1/games/feed` | 公开（边缘 SWR + `ETag` `304`） | 分片秒玩信息流（含可信版本 `files` 摘要清单，支持 `limit`、`after`、`orientation`、`q`） |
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
| `GET /v1/me/game-social?kind=...` | NAccount | 分页读取我的喜欢、收藏或关注作者作品 |

## 4. SpringBok 部署与保数据升级

- `.sba/manifest.json`（v3，`id: "gamewars-server"`）与 `.sba/deployment.json`（v2，`target: "cloudflare-workers"`）声明单账号 Worker、自定义域名（`https://gamewars.aiaimimi.com`）、D1 数据库与私有 R2 存储桶。
- `deploy` 校验目标 Worker 未占用、D1 为空库、R2 关闭公开访问与 `https://auth.aiaimimi.com` OIDC Discovery 正常后，应用 `db/*.sql` 并上传 Worker、Static Assets、限流绑定、自定义域名与每分钟定时清理触发器。
- `update` 在迁移前导出 D1 快照至同实例私有 R2 `_sba_backups/<taskId>/<sha256>.sql` 并独立读回校验，迁移后逐表核对全部持久业务行摘要与非备份 R2 对象清单未丢失（`backup-created` + `data-preserved`），再切换新版本 Worker。
- `verify` 不使用云部署写凭据，只读核验 `/healthz`、`/readyz`、`/readyz/games`、`/auth/session` 与 `/v1/games/feed?limit=1`。
