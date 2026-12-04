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

- `plays/play-cloudflare`：`http://localhost:8787`
- `plays/play-bun`：`http://localhost:8788`
- `plays/play-node`：`http://localhost:8789`

三个 app 的 `vultro.config.ts` 都把 `convexDir` 指向本包的 `convex/`，并由
`@vultro/vite-plugin` 在编译期注入虚拟入口。

## Workflow 组件

`convex/convex.config.ts` 通过 npm 包直接 mount 了官方 Workflow 组件：

```ts
import workflow from "@convex-dev/workflow/convex.config";
app.use(workflow);
```

`vultro codegen` 会递归解析 npm 组件包（包括内部 mount 的
`@convex-dev/workpool` / `@convex-dev/batch-worker`），把编译后的组件模块
注册到 `node_modules/.vultro/components.manifest.json`。`test/workflow.test.ts` 使用真实的
workflow / workpool 组件模块，覆盖官方客户端的 start、status、list、
listSteps、sendEvent、createEvent、cancel、restart、cleanup、onComplete，
以及 runQuery / runMutation / runAction / sleep / awaitEvent / runWorkflow
等 step API。

## 测试

```bash
# 共享业务函数单元测试
bun test

# 每个运行时单独跑 Playwright
cd plays/play-cloudflare && bun run test:playwright
cd plays/play-bun && bun run test:playwright
cd plays/play-node && bun run test:playwright
```

首次运行 Playwright 前需要安装浏览器：

```bash
bunx playwright install chromium
```

## Dashboard

本地 dashboard 通过 `_system/frontend/*` 连接任一 app。本地开发对来自本机的
请求**直接放行**（bun/node 的 runtime 直接挂在 Vite middleware 上，
Cloudflare dev 由 vite 插件注入 trust 变量），无需任何环境变量。

生产环境必须设置 `VULTRO_ADMIN_TOKEN`（`Authorization: Convex <key>`）。
