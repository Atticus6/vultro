# @vultro/shared

跨 app / package 共用的纯函数。这里只放**不依赖 React、DOM、Cloudflare binding、
i18n 文案或应用状态**的工具，保证 Dashboard、Worker、CLI 都能安全引用。

## 当前导出

### `formatBytes(bytes, options?)`

按 1024 进位，默认风格：

```ts
formatBytes(0); // "0 B"
formatBytes(512); // "512 B"
formatBytes(1536); // "1.5 KB"
formatBytes(10 * 1024 * 1024); // "10 MB"
```

选项：

- `precision`: 数字或 `"auto"`（默认：KB 及以上且小于 10 时 1 位小数）
- `compact`: `true` 时数字和单位之间不加空格
- `maxUnit`: 最大单位，例如 `"MB"`

### `formatDurationMs(ms)` / `formatDurationSeconds(seconds)`

```ts
formatDurationMs(0); // "<1ms"（Workers 时钟只有 1ms 精度）
formatDurationMs(174); // "174ms"
formatDurationMs(1234); // "1.23s"
formatDurationSeconds(0.25); // "250ms"
```

## 使用

```ts
import { formatBytes, formatDurationMs } from "@vultro/shared";
```

Apps 在 `package.json` 中声明：

```json
{ "@vultro/shared": "workspace:*" }
```

## 不放进来的东西

- React hooks / 组件 / 主题；
- 需要 DOM 的剪贴板、下载、滚动；
- i18n 文案与 `tr()`；
- Cloudflare binding（R2 / D1 / AE）；
- 具体业务错误码。

`packages/devtools/src/client.ts` 仍保留自己的 `formatBytes`：该文件会被
Vite 插件作为**单文件运行时模块**直接注入浏览器，刻意不引入任何运行时依赖。
