# @vultro/ui

[English](README.md)

Vultro 的通用 React 组件和 Tailwind CSS v4 主题。此包为私有工作区包，在使用方的 `package.json` 中声明 `"@vultro/ui": "workspace:*"`。

## 接入

在应用的全局样式入口导入主题和基础样式，由应用的 Tailwind CSS v4 构建处理：

```css
@import "@vultro/ui/globals.css";
```

React 组件按子路径导入，例如：

```tsx
import { Button } from "@vultro/ui/components/button";

export function SaveButton() {
  return <Button type="submit">保存</Button>;
}
```

| 导出路径                  | 用途                                                               |
| ------------------------- | ------------------------------------------------------------------ |
| `@vultro/ui/globals.css`  | Tailwind、全局样式和主题变量；应用可按需补充扫描其文件的 `@source` |
| `@vultro/ui/theme.css`    | 单独使用亮色、暗色和语义配色变量                                   |
| `@vultro/ui/components/*` | 按钮、表单控件、弹窗、侧栏、表格、图表和消息等通用组件             |
| `@vultro/ui/hooks/*`      | `use-mobile`、`use-departing-rows` 等共享 Hook                     |
| `@vultro/ui/lib/utils`    | `cn` 类名工具                                                      |

部署页面布局、文档编辑器等控制台领域组件放在 [`@vultro/dashboard-ui`](../dashboard-ui/README.zh-CN.md)；共享控件的接入示例见[自托管 Dashboard](../../apps/dashboard-self-hosted/README.zh-CN.md)。

在仓库根目录运行 `bun run --filter @vultro/ui typecheck` 检查类型。
