import { httpRouter } from "convex/server";
import { api } from "./_generated/api";
import { httpAction } from "./_generated/server";

/**
 * Custom HTTP action example (convex/http.ts).
 *
 * In a single-Worker deployment the root path is already taken by the SPA / API,
 * so the play apps reach these routes under `/_http<path>`:
 *
 *   POST http://localhost:8787/_http/echo
 *   GET  http://localhost:8787/_http/todos
 *
 * When deployed on a separate site worker they are available directly as
 * `/echo` and `/todos`.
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
