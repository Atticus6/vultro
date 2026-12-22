#!/usr/bin/env node
/**
 * `vultro` 无作用域 CLI 入口。
 *
 * 实际命令实现全部复用 `@vultro/cli`，这里只提供 npm 包名 `vultro` 与
 * `vultro` 可执行文件，方便用户直接执行 `bunx vultro ...`。
 */
import { main } from "@vultro/cli";

export { main };

if (import.meta.main) {
  const exitCode = await main(process.argv.slice(2));
  // 不强制 process.exit：大 JSON 输出写到管道时可能被截断。
  process.exitCode = exitCode;
}
