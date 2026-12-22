# @vultro/dashboard-ui

[English](README.md)

自托管 Dashboard 的共享 React 组件。建立在 [`@vultro/ui`](../ui/README.zh-CN.md) 之上，封装部署页面布局和常见的数据交互。应用层负责登录、路由和部署数据的读取与写入。

## 接入

在应用的 `package.json` 中声明 `"@vultro/dashboard-ui": "workspace:*"` 和 `"@vultro/ui": "workspace:*"`。在应用的 CSS 入口加载基础主题和控制台样式，并让 Tailwind 扫描本包的组件源文件（下面的路径以 `apps/dashboard-self-hosted/src/styles.css` 为例）：

```css
@import "@vultro/ui/globals.css";
@import "@vultro/dashboard-ui/deployment-dashboard.css";

@source "../../../packages/dashboard-ui/src/**/*.{ts,tsx}";
```

组件从 `@vultro/dashboard-ui` 导出，例如 `import { PageHeader, PageBody } from "@vultro/dashboard-ui"`。使用带路由链接的组件时，宿主需要提供 TanStack Router 上下文。

| 入口                                     | 用途                                                       |
| ---------------------------------------- | ---------------------------------------------------------- |
| `PageHeader`、`PageBody`、`SettingsCard` | 控制台的页面结构与设置区块                                 |
| `DocumentEditor`                         | 按字段或以 JSON 形式编辑表文档                             |
| `FunctionRunnerPanel`                    | 编辑函数参数，以及展示返回值和运行状态；调用方式由应用传入 |
| `SchemaGraph`                            | 根据表、字段和索引数据渲染 Schema 关系图                   |
| `useRememberedTable`                     | 记住控制台最近选择的表                                     |

本包为私有工作区包。可在仓库根目录运行 `bun run --filter @vultro/dashboard-ui typecheck`，然后通过[自托管 Dashboard](../../apps/dashboard-self-hosted/README.zh-CN.md) 查看实际页面。
