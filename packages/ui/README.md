# @vultro/ui

`plays/play-*` 与 `apps/dashboard-self-hosted` 共用的 shadcn + Tailwind v4 组件包。

- 组件源码：`src/components`
- hooks：`src/hooks`（例如 Sidebar 使用的 `use-mobile`）
- 工具函数：`src/lib`
- Tailwind / shadcn 主题：`src/styles/globals.css`

`sidebar` / `chart` / `sheet` / `tooltip` 直接来自 shadcn 的 `base-nova`
注册表；`chart` 依赖 `recharts@3.8.0`，随本包一起安装。

- 通过 `@vultro/ui/*` 子路径导出，例如：

```tsx
import { Button } from "@vultro/ui/components/button"
import { Card, CardContent } from "@vultro/ui/components/card"
import {
  Sidebar,
  SidebarProvider,
  SidebarInset,
} from "@vultro/ui/components/sidebar"
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@vultro/ui/components/chart"
import { cn } from "@vultro/ui/lib/utils"
```

## 添加组件

在仓库根目录运行：

```bash
bunx --bun shadcn@latest add card input checkbox badge separator -c packages/ui
```

`packages/ui/components.json` 已配置 `@vultro/ui` 别名，组件会写入
`packages/ui/src/components`。

## 使用

`plays/play-*` 通过 workspace 依赖引入本包：

```json
{
  "dependencies": {
    "@vultro/ui": "workspace:*"
  }
}
```

并在 `src/client.tsx` 先加载主题 CSS：

```ts
import "@vultro/ui/globals.css"
import "./styles.css"
```
