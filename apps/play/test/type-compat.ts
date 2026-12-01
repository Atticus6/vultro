import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

/**
 * 编译期兼容性检查（不参与运行）。
 *
 * 官方 `ConvexHttpClient` / `ConvexClient` 的 query / mutation / action
 * 泛型参数是 `FunctionReference`。如果这个文件能通过 `bun check`，说明
 * `api.messages.send` 等函数引用在类型层面也能被官方客户端接受。
 */
export function typeCompatibility(client: ConvexHttpClient, live: ConvexClient) {
  void client.mutation(api.messages.send, { body: "hello" });
  void client.query(api.messages.list, {});
  void client.action(api.e2e.sendFromAction, { body: "hello" });
  void live.mutation(api.messages.send, { body: "hello" });
  const unsubscribe = live.onUpdate(api.messages.list, {}, (messages) => {
    messages.forEach((message: any) => message.body);
  });
  unsubscribe();
}
