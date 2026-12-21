# Vultro

日常开发以 `dev` 为基线，功能 PR 默认合并到 `dev`。推送 `dev` 只运行 CI；需要发版时，提交 `dev → main` 的 PR，通过检查后再合并。发布流程见 [Changesets](.changeset/README.md)。

安装依赖后，在仓库根目录运行完整质量检查：

```bash
bun install --frozen-lockfile
cd plays/demo && bunx playwright install chromium && cd ../..
bun run verify
```

Turborepo Remote Cache 链接到 Vercel 的 `atticus6s-projects` 团队。新的本地环境运行 `bunx turbo login` 后即可使用；GitHub Actions 通过 OIDC 获取短期令牌，不需要保存 Vercel Token。

`verify` 按 **格式检查 → 类型检查 → Bun 测试 → Playwright E2E** 的顺序运行全仓检查；任一阶段失败就停止。Turborepo 会缓存可复用的检查结果，E2E 每次都启动真实运行时。

也可以单独运行某一阶段：

| 命令                   | 用途                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------- |
| `bun run format`       | 用 `bun fmt` 修复格式；生成文件和构建产物会被排除                                     |
| `bun run format:check` | 检查格式，不修改文件                                                                  |
| `bun run check`        | 先检查工作区格式和依赖包类型，再检查本包类型；`typecheck` 仍是可用别名                |
| `bun run test`         | 在类型检查及依赖包测试通过后，运行本包测试                                            |
| `bun run e2e`          | 在 Demo 及其依赖通过测试后，运行 Bun、Node.js 和 Cloudflare Worker 的 Playwright 矩阵 |

[Demo 和官方 Convex 组件示例](plays/demo/README.md)
