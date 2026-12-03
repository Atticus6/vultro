import { defineApp } from "convex/server";
import workflow from "@convex-dev/workflow/convex.config";
import counter from "../components/counter/convex.config";

/**
 * 应用级组件配置。
 *
 * CLI 会静态解析这里的 `.use(...)`，并生成
 * `convex/_generated/components.ts` 供运行时注册。
 */
const app = defineApp();
app.use(counter);
// 官方 Workflow 组件（内部还会 mount 自己的 workpool 子组件）。
app.use(workflow);

export default app;
