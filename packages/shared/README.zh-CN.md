# @vultro/shared

[English](README.md)

工作区各包共用的纯格式化工具。此包为私有包，使用方在 `package.json` 中声明 `"@vultro/shared": "workspace:*"`。

```ts
import {
  formatBytes,
  formatDurationMs,
  formatDurationSeconds,
} from "@vultro/shared";

formatBytes(1536); // "1.5 KB"
formatBytes(1536, { compact: true }); // "1.5KB"
formatDurationMs(174); // "174ms"
formatDurationMs(1234); // "1.23s"
formatDurationSeconds(0.25); // "250ms"
```

- `formatBytes(bytes, options?)` 按 1024 进位。`precision` 接受数字或 `"auto"`（默认）；自动模式下，进位后小于 10 的数值保留一位小数。`compact` 去掉单位前的空格，`maxUnit` 限制最大单位，例如 `"MB"`。
- `formatDurationMs(ms)` 将零显示为 `"<1ms"`；`formatDurationSeconds(seconds)` 接收秒数，使用同一套格式。

这里的工具不依赖 React、DOM、平台绑定、翻译或应用状态。DevTools 保留自己的字节格式化函数，使浏览器入口无需依赖此工作区包。

在仓库根目录运行 `bun run --filter @vultro/shared test`。
