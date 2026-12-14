/** KV 用到的子集；避免为此引入 @cloudflare/workers-types。 */
interface KvNamespace {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

/** 绑定由 vite-plugin-workerd 写进 capnp；默认 KV 命名空间 id 是 counter。 */
export interface Env {
  COUNTER: KvNamespace;
}

/** 计数器在 KV 里的 key。 */
const COUNTER_KEY = "count";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    // GET /api/counter → { count }，每次自增 1（读改写，够本地/单实例演示用）。
    if (pathname === "/api/counter") {
      const current = Number((await env.COUNTER.get(COUNTER_KEY)) ?? "0");
      const count = current + 1;
      await env.COUNTER.put(COUNTER_KEY, String(count));
      return Response.json({ count });
    }

    return new Response("hello");
  },
};
