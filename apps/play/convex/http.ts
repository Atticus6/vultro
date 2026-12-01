import { httpRouter } from "convex/server";
import { api } from "./_generated/api";
import { httpAction } from "./_generated/server";

/**
 * 自定义 HTTP action 示例（convex/http.ts）。
 *
 * 单 Worker 部署里根路径已经被 SPA / API 占用，因此 play 应用通过
 * `/_http<path>` 访问这些路由：
 *
 *   POST http://localhost:8787/_http/echo
 *   GET  http://localhost:8787/_http/todos
 *
 * 如果部署在独立的 site worker 上，可以直接使用 `/echo`、`/todos`。
 */
const http = httpRouter();

http.route({
  path: "/echo",
  method: "POST",
  handler: httpAction(async (_ctx, request) => {
    const body = await request.json();
    return Response.json({
      echo: body,
      path: new URL(request.url).pathname,
    });
  }),
});

http.route({
  path: "/todos",
  method: "GET",
  handler: httpAction(async (ctx) => {
    const todos = await ctx.runQuery(api.todos.list);
    return Response.json({ count: todos.length, todos });
  }),
});

export default http;
