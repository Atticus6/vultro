# @vultro/play-shared

三个 play 运行时示例共享的业务代码：

```text
convex/           Convex 函数、schema、components 与 _generated
src/              React UI（App / FilesPage / client / route-prefix / styles）
components/       Convex component 示例（counter）
test/             业务函数单元测试（bun:test + @vultro/test）
e2e/              Playwright 页面测试（三个 app 共用）
scripts/          官方 Convex 客户端 E2E 脚本
src/vite-config.ts 三个 app 共用的 Vite 配置工厂
```

## 运行时 app

- `apps/play-cloudflare`：`http://localhost:8787`
- `apps/play-bun`：`http://localhost:8788`
- `apps/play-node`：`http://localhost:8789`

三个 app 的 `vultro.config.ts` 都把 `convexDir` 指向本包的 `convex/`，并由
`@vultro/vite-plugin` 在编译期注入虚拟入口。

## 测试

```bash
# 共享业务函数单元测试
bun test

# 每个运行时单独跑 Playwright
cd apps/play-cloudflare && bun run test:playwright
cd apps/play-bun && bun run test:playwright
cd apps/play-node && bun run test:playwright
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```

## Dashboard

本地 dashboard 通过 `_system/frontend/*` 连接任一 app。默认只对 localhost
开放系统 UDF；要在非 localhost 或脚本里免 token 访问，请在对应 app 的
`.dev.vars` 中显式设置：

```bash
VULTRO_TRUST_LOCALHOST=true
```

生产环境必须设置 `VULTRO_ADMIN_TOKEN`。
