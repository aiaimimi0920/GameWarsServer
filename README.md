# GameWarsServer

**GameWars（`https://gamewars.aiaimimi.com`）** 独立云端游戏平台服务端仓库，运行在 **Cloudflare Workers + D1 + R2 + Workers Static Assets** 上，为 Web 端与原生五端客户端仓库 `GameWarsClient`（iOS / Android 手机 / iPadOS / Android 平板 / PC Tauri 2）提供分片秒玩信息流、创作者去重上传、并排爽点审核、跨端 CAS 云存档与创作者社交服务。

## 核心架构与职责

| 组件 | 职责 |
| --- | --- |
| TypeScript / Cloudflare Workers | 公开秒玩流 API、不透明源沙箱供流、NAccount 鉴权、审核工作流、CAS 云存档与社交 API |
| Cloudflare Workers Static Assets | 内置 Web 首页 `/`（即刷即玩流 + 社交栏）与 `/workspace`（创作者 1 GiB 去重上传 + 并排审核台），边缘零 Worker 调用承载 |
| Cloudflare D1 (`DB`) | 游戏、版本、爽点切片、发布状态、幂等回执、审计事件、创作者档案与喜欢/收藏/关注权威事实源 |
| Cloudflare R2 (`OBJECTS`) | 私有内容寻址分块 `game-blobs/<sha256>`、CAS 云存档 `game-saves/...` 与 SpringBok 升级前 D1 备份 |
| SpringBok (`.sba/`) | SBA manifest v3 + deployment v2 固定版本部署、保数据 D1 备份与迁移核验、独立只读可用性验证 |

## 协议与安全边界

- **清单与打包契约**：包根目录必须包含 `gamewars.game.json`（`schemaVersion: 1`）；整包上限 `1 GiB`、单块上限 `32 MiB`、最多 `512` 个文件；必须声明 `1–3` 个 `climaxSlices`，每个 `.mp4` 短片经服务端二进制 `ftyp` + `moov/mvhd` 核验严格落在 `10.0s–15.0s`（`10,000–15,000 ms`），任意爽点首跳去重依赖上限 `25 MiB`。
- **不透明源沙箱隔离**：所有游戏 HTML/SVG 下发 `Content-Security-Policy: sandbox allow-scripts; ...`；Web 宿主挂载 `<iframe sandbox="allow-scripts">`（无 `allow-same-origin`，运行在 `Origin: null`），通过 `gamewars-bridge-v1` `postMessage` 协议注入爽点预设并代理存档读写。
- **统一身份认证**：接入唯一公网 OIDC issuer `https://auth.aiaimimi.com`（NAccount）；Web 端采用 `__Host-gamewars-session` + `X-GameWars-CSRF` 同源会话，原生 `GameWarsClient` 采用 OAuth2 `S256` PKCE + `Authorization: Bearer` 令牌。

详见 [GameWars 平台协议与部署规范](docs/GAMEWARS_PROTOCOL.md)。

## 本地开发与验证

需要 Node.js 22+、`pnpm@10.33.0` 与 Python 3.12+：

```powershell
pnpm install --frozen-lockfile
pnpm check
pnpm typecheck
pnpm sizecheck
pnpm test
python tests/sba_contract_checks.py
```

### 本地免账号体验

```powershell
pnpm trial
```

启动独占本地 workerd/D1/R2 回环体验环境，内置合成身份 `10001`（创作者）、`10002`（独立审核员）与 `10003`（玩家），可直接体验分片上传、并排爽点审核、上架秒玩、云存档与社交互动全流程。
