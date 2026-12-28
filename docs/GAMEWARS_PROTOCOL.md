# GameWars 分片秒玩协议、HTTP API 与 SpringBok 部署契约

本文档定义 `GameWarsServer`（`https://gamewars.aiaimimi.com`）与 `GameWarsClient`（`gamewars-core` Rust 引擎、`gamewars-sdk.js`、五端原生客户端及 `gamewars-cli`）之间的正式协议契约。

## 1. 游戏包与爽点直达预算（`gamewars.game.json`）

- **容量红线**：整包总上限 **1 GiB（`1,073,741,824` bytes）**，单文件分块上限 **32 MiB（`33,554,432` bytes）**，最多 `512` 个文件。
- **爽点切片**：必须声明 `1–3` 个 `climaxSlices`，每个 `.mp4` 实机短片经服务端 ISO-BMFF `ftyp` + `moov/mvhd` O(1) 内存探针核验严格落在 **`10.0s–15.0s`（`10,000–15,000 ms`）**。
- **首跳预算**：任意爽点的 `unique(entry + bootFiles + presetPath + preloadFiles)` 去重总字节不得超过 **25 MiB（`26,214,400` bytes）**。

Web 短片流停留 220 ms 后最多并发预热两个文件。横滑时复用仍需的在途资源，跳过播放器已负责的当前短片，当前切片完成后才预热下一款入口；切到后台或开玩即取消预热，后台不保留视频解码器。预热失败不阻断按需加载。

## 2. 宿主沙箱桥接协议（`gamewars-bridge-v1`）

对外游戏 HTML/SVG 均下发 `Content-Security-Policy: sandbox allow-scripts; ...` 及 `X-GameWars-Content-Sha256`。Web 宿主使用无 `allow-same-origin` 的 `<iframe sandbox="allow-scripts">`，游戏内 `gamewars-sdk.js` 在首帧握手时转交 `MessageChannel` 专属端口并绑定单局 `sessionId`：

- `gamewars:sdk-hello` → 宿主认领专属 `MessagePort` 并回复 `gamewars:init`（携带 `sessionId`、`mode`、`sliceId`、`preset` 与 `initialSave`）及当前页面 `gamewars:lifecycle`（`pause` / `resume`）。仅在当前身份成功读取云端 `progress` 后，Web 宿主附带 `initialSaveSlot: "progress"`；此时即使 `initialSave: null` 也无需重复自动读该槽。旧宿主、访客、审核、请求失败或其他槽位仍按原逻辑恢复；手动读取始终重新请求。
- `gamewars:ready` → 宿主冻结后台预热并零黑屏切换至交互画布
- `gamewars:save` / `gamewars:save:ack` → 代理写入 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:load` / `gamewars:load:ack` → 代理读取 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:delete-save` / `gamewars:delete-save:ack` → 代理删除 `/v1/me/games/:gameId/saves/:slot`
- `gamewars:list-saves` / `gamewars:list-saves:ack` → 代理列出 `/v1/me/games/:gameId/saves`

## 3. HTTP API 路由总表

个人互动库在同一条 D1 查询内检查 `after` 之后的前 `limit + 1` 条在架记录。若全部可玩且属于当前用户，就在相同快照、游标、发布顺序和条数上限内复用这次核验，不跨请求缓存。否则先沿个人关系索引探测是否超限：点赞、收藏各限 128 条，关注限 256 位作者，均多探一条。未超限时优先按关系查作品；关注另限 256 款活跃游戏，无作品作者不占游戏名额。

关系数 `n` 超过 `max(64, 4 × limit)` 但仍在预算内时，按游标后的在架记录选择查找路径：

- 常规页：第 2–13 条中有至少两条可玩且命中关系，就沿发布游标查找。
- 小页（`limit ≤ 3`）：第 2–13 条中有命中时，从游标后第一条开始探测附近的可玩结果。点赞和收藏取前 `n` 条在架记录，关注取前 `⌊n / 2⌋` 条，两者最多探测 128 条。结果不够一页时仍走个人关系查询。凑齐 `limit + 1` 条时，已知存在下一页，只需取出本页的 `limit` 条。
- 若窗口内恰好满一页，只需按当前用户的关系确认是否存在发布 ID 更大的可玩作品，无需找出或加载下一张卡片。关注最多核验 256 款活跃作品；没找到后继但还有第 257 款时，回退沿发布游标查找，不能判成末页。只有穷尽候选才确认没有下一页。内部标志不出现在响应中，`nextAfter` 仍取本页最后一条可见发布的 ID 或 `null`。
- 带 `after` 的翻页：若样本末尾再查最多 8 个发布索引项即可确认只剩不超过 20 条在架记录，则直接沿发布游标查找。

沿发布游标查找时仍逐项核验关系、游戏和版本，最坏可能扫描剩余目录。抽样和预算只决定查询路径，不截断结果；所有路径均在分页前排除不可玩作品。

| 路由 | 鉴权 | 说明 |
| --- | --- | --- |
| `GET /healthz` | 公开 | 存活探针与固定 `sourceSha` / `version` |
| `GET /readyz` / `GET /readyz/games` | 公开 | 只读探测身份配置、15 张 D1 表与私有 R2 存储就绪状态 |
| `GET /v1/games/feed` | 公开（边缘 SWR + `ETag` `304`） | 分片秒玩信息流，支持 `limit`、`after`、`orientation`、`q`。默认含原生 VFS 所需的可信 `files` 摘要；Web 可选 `view=cards`，仅省略 `files`，保留入口、爽点预设与预热依赖。原生条件刷新可协商下述增量清单。 |
| `GET \| HEAD /v1/games/feed/:pubId` | 公开（边缘 SWR + `ETag` `304`） | 默认含 `files` 摘要清单；Web 分享直达和作者作品跳转用 `?view=cards` 省略 `files`。两种视图独立缓存和计算标签，发布、下架时同时失效。 |
| `GET \| HEAD /v1/games/play/:pubId/*path` | 公开（实时核验上架） | 流式返回游戏分块（`Range` `206` / `ETag` `304`；缺子文件返回 `404 GAME_FILE_NOT_FOUND`，已下架返回 `410 PUBLICATION_UNLISTED`） |
| `GET \| HEAD /v1/games/preview/:ticket/*path` | 10 分钟能力票据 | 审核员/创作者隔离沙箱实测流（`private, no-store`） |
| `GET /v1/games/feed/:pubId/social` | 公开（`ETag` `304`） | 作者公开资料及作品喜欢、收藏、作者粉丝总数（`followerCount`） |
| `GET /v1/games/creators/:creatorId` | 公开（`ETag` `304`） | 作者公开主页（含 `followerCount`）与已上架作品分页 |
| `POST /v1/games` / `GET /v1/me/games` | NAccount | 登记新游戏与查询本人名下游戏 |
| `GET \| POST /v1/games/:id/versions` | Owner | 查询版本或提交 `gamewars.game.json` 清单。POST 默认返回完整详情；`?view=upload` 仅返回 `id`、`label`、`state`、`revision` 和当前差量 `missingBlobs: [{sha256, size}]`。重放同一幂等键可切换视图。 |
| `PUT /v1/games/:id/versions/:verId/blobs/:sha256` | Owner | `FixedLengthStream` 上传缺失分块并核验 SHA-256 与 MP4 时长。默认 `200` JSON 含 `missingBlobCount`；仅需确认时可加 `?view=ack`，成功登记或去重后返回空 `204`，不统计整版缺块。旧服务可能仍返回 `200`；失败按原错误处理，提审仍完整复核 D1 和 R2。 |
| `POST /v1/games/:id/versions/:verId/submit` | Owner | 核对全部分块与 R2 `head` 的实际长度后提交独立审核。默认返回完整详情；`?view=upload` 只回读当前 `id`、`label`、`state` 和 `revision`，不再次扫描分块。两种 POST 视图均兼容旧服务返回的完整详情。 |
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

### 创建版本与重试

`POST /v1/games/:gameId/versions` 每次都校验当前所有者、游戏状态和清单。相同账号、相同幂等键及相同请求命中已提交的成功回执时，不再发送文件写入批次，直接按原版本 ID 返回 `201` 和**当前**版本详情、缺块列表。参数冲突仍返回 `409 IDEMPOTENCY_CONFLICT`，并发首写仍由数据库原子批次裁决。

### 公开播放区间读取

每个请求先独立核验发布状态。大块的首个播放窗口优先用一次 R2 整读同时返回 `206` 并回填边缘缓存。无法发起或加入回填时，`16–256 KiB` 的精确区间读取（含偏移 `0`）可在同一实例内合并，只加入同桶、同内容、完全覆盖且长度不超过所需两倍的在途窗口。精确窗口与中等块整读共用 16 个名额，读完即移除；较小的窗口不必等待过大的首窗读完。预览请求不参与共享。

`1–65536` 字节的小块无法直接共享整块回填时，整读和局部 `GET` 也可共用上述 16 个名额，不扩大回源区间。这包括边缘缓存不可用、回填字节预算不足、32 个小块读槽已满，以及边缘忽略 Range 且无法从完整正文切片。后一种情况下，若等待边缘查询时已有同桶整块回填，至少半块的请求可直接复用；更短的探测不等整块，也不新发整块读取。若探测回源期间预算恢复，后台整块回填同样登记在上述 16 个名额内。单读者直接取流；仅在等 R2 响应头时遇到跟随请求才分流。

若整读先因预算不足进入精确窗口，随后预算恢复，后到的整读或至少半块的请求可用在途整块的已校验字节回填，无需第二次 R2 读取。仍需小块读槽和整块回填预算；失败时释放窗口与读槽，不写入失败内容。

### 原生云存档条件刷新

已同步的原生槽位可在单槽 GET 发送 `X-GameWars-Known-Save: <revision>:<sha256>`（正十进制安全整数，无前导零；64 位小写十六进制）。服务端先鉴权，按当前账号、游戏、槽位查询 D1，两个字段完全匹配才返回 `204`、`private, no-store`，不读取 R2。这只确认已登记的进度未变，不代表本次检查了对象完整性。格式错误返回 `400 INVALID_SAVE_HINT`。

无提示或未命中时仍返回原有完整结果，已有对象须通过大小、摘要及 JSON 校验；空槽仍为 `200`、`revision: 0`。首读、待上传的本地修改和写冲突后的权威回读不使用提示。旧服务忽略提示时，客户端仍按完整响应处理。

### 原生文件清单增量刷新

播放请求即使已有文件提示也要实时校验发布绑定与版本。发现换版或下架时，同一 Worker 实例会移除该发布旧版本的清单和各路径提示，不影响并发填入的新版信息。

首次加载仍取完整页。仅对 `/v1/games/feed?limit=20` 及在其后追加 `&orientation=landscape`、`&orientation=portrait`、`&orientation=adaptive` 的三个固定地址，GET / HEAD 可带 `X-GameWars-Manifest-Format: tuples-v1`。响应回显该头时，所有实际返回的 `files` 行均为 `[path, sha256, size]`，顺序固定，按 ASCII 路径严格升序排列。文件数、大小、摘要和授权范围不变。无协商、未知值、其他查询和详情仍用对象清单；旧服务不回显时直接读原正文，无需重试。

上述四个地址两种格式都声明 `Vary: X-GameWars-Manifest-Format`。完整页按各自字节计算强标签，边缘缓存和单飞只按固定格式分开，发布和下架同步失效两组键。Worker 内部共享一份元组清单，输出旧格式时才展开。两种格式交替刷新时，只有重新查询后全部卡片、顺序和游标未变，才可用另一种格式此前实际计算过的强标签响应 `304`；不额外保留第二份正文，边缘回填始终使用对应格式的完整字节。

持有同源同筛选条件的完整页标签时，原生 GET 可与 `If-None-Match` 一起发送 `X-GameWars-Known-Manifests`：最多 20 个 `publicationId:versionId`（小写 UUID v4，以英文逗号连接，无空格，不重复发布 ID）。该头不能搭配 `view=cards` 或 HEAD，不含账号、文件名或存档。旧服务忽略协商头并返回完整页时按原逻辑处理。

- 完整页未变仍返回 `304`。变化时默认返回完整卡片顺序及 `nextAfter`；只有发布 ID 与不可变版本 ID 都匹配的记录可用 `filesUnchanged: true` 代替 `files`。其余记录携带完整文件表。换文件必须创建新版本，不得原地修改已发布版本的文件表。
- 上述四个原生地址还声明 `Vary: X-GameWars-Card-Delta`。请求 `tuples-v1`、已知清单和单一完整页强标签时，可加 `X-GameWars-Card-Delta: refs-v1`。若该标签正是上一版元组页的标签，且本次返回的完整页标签与 Worker 快照一致，才可省略已知且整张卡未变的记录。Worker 仅额外保存上一版元组标签和本页经逐字段核实的未变位置，最多 20 个；不保存上版正文。冷实例、过期标签、弱标签、标签列表及未协商客户端仍用普通清单增量。
- 存在引用时，响应头 `X-GameWars-Card-Base` 必须等于请求的 `If-None-Match`；正文 `reusedCards` 为非空的 `[新页零基位置, publicationId, versionId, fileCount]` 数组。先取按新页顺序排列的其余 `items`（允许为空），再按位置严格递增插入原卡，合计不超过 20 款。两部分发布 ID 不得重复。标题、预载、切片等任一字段变化都必须返回新卡，即使文件表可复用。缺少基准头或引用、版本或授权不符时，客户端拒绝整页，不部分替换。
- 增量响应为 `private, no-store`，`X-GameWars-Feed-ETag` 是重建后完整页的标签，供下次 `If-None-Match` 使用，不作为增量正文的强 `ETag`。共享边缘缓存、单飞与发布失效仍只使用完整页。
- 原生公开首屏（`limit=20`、无搜索词和游标、非卡片视图）回源时，Worker 可按 D1 绑定复用最近一页每款 8–512 个文件的完整清单。每次仍以同一条查询检查当前上架条件、排序和切片；仅发布 ID、版本 ID、文件数和总字节都匹配时跳过文件聚合。此优化不依赖客户端声明，冷启动或快照未命中时照常读取，完整页标签仍由完整正文计算。
- 默认公开详情只绑定目标发布的清单键。其他完整列表（含不同页大小、搜索和翻页）只尝试游标后的快照项，最多绑定本页条数且不超过 20 款。每个键是 `[发布 ID, 版本 ID, 文件数, 总字节]` 的完整 JSON 数组文本，在快照内生成一次，D1 按标量精确比较，不截断、不散列。所有请求都重新核验上架和版本状态；未命中仍在同一查询中读取文件。只有原生首屏可更新快照，`view=cards` 不查询文件表。
- 上次原生首屏中至少三款游戏使用完全相同的长启动列表或切片数据时，下一次回源可为每列绑定一份原文（512–16,384 个 UTF-16 码元）。D1 仍读取当前值，仅按二进制精确相等时省去该字段的重复传输，由发起查询时的绑定值还原。非重复列不增加参数；此优化不改变公开响应或客户端协商。
- 同一 Worker 实例内，每个 D1 绑定最多保留一页不超过 2 MiB 的完整编码正文及对应强标签。另保留该页每款最多 64 Ki 个 UTF-16 码元的原始卡片输入，不保存大清单原文。每次回源核对 D1 返回的全部卡片字段；大清单须命中同一个文件快照，小清单须原文一致，才能跳过该卡片的解析和重建。只有游标、顺序和全部卡片都一致才复用编码。边缘增量响应只在强标签一致时复用已解析对象，标签不同则读取边缘实际返回的正文。两条路径都不缓存客户端专属增量结果。
- 原生首屏至少两款游戏各有 64 个或更多文件时，可在这份公开正文内索引各卡片的字节范围。换页时仅按已复核的同一公开卡对象复用片段，按当前顺序和游标组装并计算整页强标签。混合增量仅在仍需发送大清单时借用未裁剪的公开卡，裁剪和组合按请求执行，不保存客户端名单或增量字节。此优化不改变清单协商规则。
- 客户端仅声明已完整校验且至少 8 个文件的远端清单。收到复用标记须核对本次声明、版本、文件数和当前授权，整页核验成功后再提交。来源或游戏会话已切换、清单失效或被撤销时丢弃过期结果。

## 4. SpringBok 部署与保数据升级

- `.sba/manifest.json`（v3，`id: "gamewars-server"`）与 `.sba/deployment.json`（v2，`target: "cloudflare-workers"`）声明单账号 Worker、自定义域名（`https://gamewars.aiaimimi.com`）、D1 数据库与私有 R2 存储桶。
- `deploy` 校验目标 Worker 未占用、D1 为空库、R2 关闭公开访问与 `https://auth.aiaimimi.com` OIDC Discovery 正常后，应用 `db/*.sql` 并上传 Worker、Static Assets、限流绑定、自定义域名与每分钟定时清理触发器。
- `update` 在迁移前导出 D1 快照至同实例私有 R2 `_sba_backups/<taskId>/<sha256>.sql` 并独立读回校验，迁移后逐表核对全部持久业务行摘要与非备份 R2 对象清单未丢失（`backup-created` + `data-preserved`），再切换新版本 Worker。
- `verify` 不使用云部署写凭据，只读核验 `/healthz`、`/readyz`、`/readyz/games`、`/auth/session` 与 `/v1/games/feed?limit=1`。
