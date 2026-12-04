---
title: Convex Components
description: 组件如何 mount、命名空间如何隔离，以及 codegen 如何生成组件 manifest。
---

Convex components 把一组表、函数、文件和调度任务封装成可复用的模块。Vultro
在运行时为每个组件建立独立的 schema 与函数注册表，但共享同一个事务和提交版本。

## 声明组件

组件目录通常长这样：

```text
components/counter/
  convex.config.ts
  convex/
    schema.ts
    counter.ts
```

```ts
// components/counter/convex.config.ts
import { defineComponent } from "convex/server";
import notes from "./components/notes/convex.config";

const counter = defineComponent("counter");
counter.use(notes);
export default counter;
```

应用在 `convex/convex.config.ts` 里 mount：

```ts
import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";

const app = defineApp();
app.use(counter);
export default app;
```

也可以 mount npm 包里的组件，例如官方 Workflow 组件：

```ts
import workflow from "@convex-dev/workflow/convex.config";
app.use(workflow);
```

## codegen

`vultro codegen` 会静态解析 `.use(...)`（包括 npm 包内部的嵌套 mount），生成：

```text
node_modules/.vultro/components.manifest.json（构建期产物，不进 `_generated/`）
```

运行时把它传给 `createRuntime`：

```ts
// 自定义入口（不经过 Vite 插件）用 loadComponentsFromManifest 读取
// node_modules/.vultro/components.manifest.json 并组装注册对象：
import { componentsManifestPath, loadComponentsFromManifest } from "@vultro/runtime-bun";

const components = await loadComponentsFromManifest(componentsManifestPath("./convex"));

const runtime = createRuntime({ schema, modules, components });
```

## 命名空间

- 组件路径使用 `.`：`counter`、`counter.notes`；
- SQLite 物理表名使用 `/`：`counter/items`、`counter/notes/items`；
- 组件函数里的 `ctx.db.query("items")` 会自动映射到组件表；
- 文件、上传 token、计划任务、cron 都按组件隔离；
- 普通 app 与组件共享事务锁、提交版本和同步通知。

## 调用组件

HTTP / WebSocket 请求携带 `componentPath: "counter"` 即可调用组件函数；
官方 dashboard 的系统 UDF 携带 `componentId` 时会自动切换到组件 Runtime。

## Dashboard 与快照

- Data / Schema / Files / Schedules / Logs 页都能按组件浏览；
- Deployment 快照用 `counter.notes` 作为 key 保存组件数据；
- 恢复前会检查组件是否已经 mount，避免恢复一半才发现缺组件。

## 测试

`@vultro/test` 的 `createTestBackend` 接受 `components` 选项，可以直接运行组件
函数。示例见 `packages/play-shared/test/workflow.test.ts`，它使用真实的
workflow / workpool 组件模块覆盖 start、status、listSteps、事件与取消等流程。
