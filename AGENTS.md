# GameWarsServer 开发规则

## 仓库边界与定位

- `GameWarsServer` 是 `GameWars`（`https://gamewars.aiaimimi.com`）的独立云端服务端与内置 Web 前端仓库，对应原生跨端客户端仓库 `GameWarsClient`。
- 主业务运行于 Cloudflare Workers；D1（`DB`）保存结构化业务事实；私有 R2（`OBJECTS`）保存内容寻址游戏分块与云存档字节；静态 Web 资源通过 Cloudflare Workers Static Assets 托管。
- 账号服务保持独立，仅信任 `https://auth.aiaimimi.com`（NAccount）签发的身份与不透明 `PrincipalRef`，不存储密码、邮箱主键或 MFA 凭据。
- 部署编排统一由 `.sba/`（SpringBok manifest v3 / deployment v2）管理；生产 `update` 必须先导出并读回 D1 备份、核验既有业务行与 R2 对象保全后再切换 Worker。

## 工程规范

- 所有新增与修改文件使用 UTF-8 无 BOM；解释与文档使用简体中文，标识符、命令与日志原文不改。
- 单文件有效代码行控制在 `<= 500` 行（推荐 `100–350` 行），通过 `pnpm sizecheck` 强校验；禁止使用巨型 `utils/helpers` 或压缩单行规避检查。
- 每次改动后运行 `pnpm check`、`pnpm typecheck`、`pnpm sizecheck`、`pnpm test`、`python tests/sba_contract_checks.py` 与 `git diff --check`。
- 测试与构建临时产物输出至仓库外的 `linshi` 临时目录，不混入工作树或提交历史。
- 未获明确授权，不擅自修改生产凭据、清空数据库或覆盖外部账号配置；未知部署回执（`unknown`）先对账现场状态，禁止自动重放。
