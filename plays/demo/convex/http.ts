/** HTTP action 示例：通过挂载前缀下的路径获取最近的工作流状态。 */
import { httpRouter } from "convex/server";
import { api } from "./_generated/api";
import { httpAction } from "./_generated/server";

const http = httpRouter();
http.route({
  path: "/demo/workflows",
  method: "GET",
  handler: httpAction(async (ctx) =>
    Response.json(await ctx.runQuery(api.workflow.list)),
  ),
});
export default http;
