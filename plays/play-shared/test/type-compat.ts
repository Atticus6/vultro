import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api } from "../convex/_generated/api";

/**
 * Compile-time compatibility check (never executed).
 *
 * The query / mutation / action generic parameter of the official
 * `ConvexHttpClient` / `ConvexClient` is `FunctionReference`. If this file passes
 * `bun check`, function references such as `api.messages.send` are accepted by
 * the official clients at the type level too.
 */
export function typeCompatibility(client: ConvexHttpClient, live: ConvexClient) {
  void client.mutation(api.messages.send, { body: "hello" });
  void client.query(api.messages.list, {});
  void client.action(api.e2e.sendFromAction, { body: "hello" });
  void live.mutation(api.messages.send, { body: "hello" });
  const unsubscribe = live.onUpdate(api.messages.list, {}, (messages) => {
    messages.forEach((message) => message.body);
  });
  unsubscribe();
}
