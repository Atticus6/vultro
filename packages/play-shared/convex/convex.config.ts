import { defineApp } from "convex/server";
import workflow from "@convex-dev/workflow/convex.config";
import auth from "@convex-dev/auth/convex.config.js";
import authPassword from "@convex-dev/auth/components/password/convex.config.js";
import authUsername from "@convex-dev/auth/components/username/convex.config.js";
import counter from "../components/counter/convex.config";

/**
 * 应用级组件配置。
 *
 * CLI 会静态解析这里的 `.use(...)`，并生成
 * `node_modules/.vultro/components.manifest.json`，入口据此生成运行时注册对象。
 */
const app = defineApp();
app.use(counter);
// 官方 Workflow 组件（内部还会 mount 自己的 workpool 子组件）。
app.use(workflow);
// 官方 Convex Auth 组件：core 管会话，password / username 是
// username+password 登录方式依赖的两个子组件。
app.use(auth);
app.use(authPassword);
app.use(authUsername);

export default app;
