# @vultro/ui

`apps/play` 使用的 shadcn + Tailwind v4 组件包。

- 组件源码：`src/components`
- 工具函数：`src/lib`
- Tailwind / shadcn 主题：`src/styles/globals.css`
- 通过 `@vultro/ui/*` 子路径导出，例如：

```tsx
import { Button } from "@vultro/ui/components/button";
import { Card, CardContent } from "@vultro/ui/components/card";
import { cn } from "@vultro/ui/lib/utils";
```

## 添加组件

在仓库根目录运行：

```bash
bunx --bun shadcn@latest add card input checkbox badge separator -c packages/ui
```

`packages/ui/components.json` 已配置 `@vultro/ui` 别名，组件会写入
`packages/ui/src/components`。

## 使用

`apps/play` 通过 workspace 依赖引入本包：

```json
{
  "dependencies": {
    "@vultro/ui": "workspace:*"
  }
}
```

并在 `src/client.tsx` 先加载主题 CSS：

```ts
import "@vultro/ui/globals.css";
import "./styles.css";
```
