# @vultro/shared

[简体中文](README.zh-CN.md)

Pure formatting utilities shared across workspace packages. This package is private; workspace consumers declare `"@vultro/shared": "workspace:*"` in `package.json`.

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

- `formatBytes(bytes, options?)` uses powers of 1024. `precision` is a number or `"auto"` (the default); the default uses one decimal for scaled values below 10. `compact` removes the space before the unit; `maxUnit` caps scaling, for example at `"MB"`.
- `formatDurationMs(ms)` renders zero as `"<1ms"`; `formatDurationSeconds(seconds)` accepts seconds and delegates to the same formatter.

Keep utilities independent of React, the DOM, platform bindings, translations, and application state. DevTools has a local byte formatter so its browser entry does not depend on this workspace package.

Run `bun run --filter @vultro/shared test` from the repository root.
