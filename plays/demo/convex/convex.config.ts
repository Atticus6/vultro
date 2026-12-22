/** 挂载 Convex 官方 Workflow 和 Convex Auth 的用户名密码组件。 */
import auth from "@convex-dev/auth/convex.config.js";
import authPassword from "@convex-dev/auth/components/password/convex.config.js";
import authUsername from "@convex-dev/auth/components/username/convex.config.js";
import workflow from "@convex-dev/workflow/convex.config";
import { defineApp } from "convex/server";
import counter from "../components/counter/convex.config";

const app = defineApp();
app.use(counter);

app.use(workflow);
app.use(auth);
app.use(authPassword);
app.use(authUsername);
export default app;
