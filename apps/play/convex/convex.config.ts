import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";

/**
 * 应用级组件配置。
 *
 * CLI 会静态解析这里的 `.use(...)`，并生成
 * `convex/_generated/components.ts` 供运行时注册。
 */
const app = defineApp();
app.use(counter);

export default app;
