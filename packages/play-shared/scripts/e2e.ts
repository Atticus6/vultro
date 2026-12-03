/**
 * 端到端验收脚本。
 *
 * 用官方 `convex` 客户端（HTTP + WebSocket）直接连接本地 `vite dev`，
 * 验证：
 * 1. ConvexHttpClient 能调用 query / mutation / action；
 * 2. ConvexClient 能建立 WebSocket 订阅并收到实时更新；
 * 3. internal 函数不能通过公开 API 调用；
 * 4. 参数校验与服务端错误能正确回传。
 *
 * 运行方式：
 *   cd apps/play-cloudflare && bun run dev
 *   VULTRO_URL=http://localhost:8787 bun ../../packages/play-shared/scripts/e2e.ts
 */
import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { api, internal } from "../convex/_generated/api.js";
import { ROUTE_PREFIX } from "../src/route-prefix.ts";

// API 挂在 `ROUTE_PREFIX` 下（见 apps/play-cloudflare/vultro.config.ts 的 prefix）。
// 允许用 `VULTRO_URL` 覆盖主机地址；如果已经带前缀则不重复拼接。
const baseUrl = (process.env.VULTRO_URL ?? "http://localhost:8787").replace(/\/$/, "");
const url = baseUrl.endsWith(ROUTE_PREFIX) ? baseUrl : `${baseUrl}${ROUTE_PREFIX}`;

/**
 * 系统 UDF 的 admin key。
 *
 * 生产 / 非本机部署必须与 Worker secret 的 `VULTRO_ADMIN_TOKEN` 一致。
 *
 * 本地开发：SyncDO **默认不再按 localhost 受信**——DO 收到的 hostname 来自
 * 可伪造的 Host 头，用它判断来源是安全漏洞。要免 token 跑 E2E，先在
 * 对应 app 的 `.dev.vars`（已 gitignore）里写入：
 *
 * ```bash
 * VULTRO_TRUST_LOCALHOST=true
 * ```
 *
 * 然后 `bun run dev`；`@cloudflare/vite-plugin` 会自动注入这个文件。
 */
const adminKey = process.env.VULTRO_ADMIN_TOKEN ?? "e2e-admin-key";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`断言失败：${message}`);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(`${label} 超时（${ms}ms）`)), ms);
    }),
  ]);
}

function step(message: string): void {
  console.log(`\n▶ ${message}`);
}

async function main() {
  const http = new ConvexHttpClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
  });

  step("清空数据库（mutation）");
  const removed = await http.mutation(api.e2e.clear, {});
  console.log(`  已删除 ${removed} 条旧消息`);

  step("query 空列表");
  const empty = (await http.query(api.messages.list, {})) as unknown[];
  assert(Array.isArray(empty), "query 应返回数组");
  assert(empty.length === 0, "清空后列表应为空");

  step("通过 HTTP 发送 mutation");
  const firstId = await http.mutation(api.messages.send, { body: "hello-http" });
  assert(typeof firstId === "string", "mutation 应返回文档 ID");
  const afterFirst = (await http.query(api.messages.list, {})) as Array<{ body: string }>;
  assert(afterFirst.length === 1, "应有一条消息");
  assert(afterFirst[0]!.body === "hello-http", "消息内容应匹配");

  step("建立 WebSocket 订阅（ConvexClient）");
  const wsClient = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);

  let latest: Array<{ body: string }> = [];
  let firstReceived = false;
  const waiters: Array<() => void> = [];
  const unsubscribe = wsClient.onUpdate(
    api.messages.list,
    {},
    (messages) => {
      latest = messages as Array<{ body: string }>;
      firstReceived = true;
      for (const wake of waiters.splice(0)) wake();
    },
    (error: Error) => {
      console.error("  订阅错误：", error.message);
    },
  );

  const waitFor = (
    predicate: (messages: Array<{ body: string }>) => boolean,
    label: string,
  ) =>
    withTimeout(
      new Promise<Array<{ body: string }>>((resolve) => {
        const check = () => {
          if (predicate(latest)) resolve(latest);
          else waiters.push(check);
        };
        check();
      }),
      10_000,
      label,
    );

  const initial = await waitFor(() => firstReceived, "首次订阅结果");
  console.log(`  初始订阅结果：${initial.length} 条`);
  assert(
    initial.some((message) => message.body === "hello-http"),
    "首次结果应包含已有消息",
  );

  // 第二个客户端用于验证 SyncDO 的 fan-out：一次提交应广播给所有连接。
  const wsClient2 = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);
  let latest2: Array<{ body: string }> = [];
  let first2 = false;
  const waiters2: Array<() => void> = [];
  const unsubscribe2 = wsClient2.onUpdate(api.messages.list, {}, (messages) => {
    latest2 = messages as Array<{ body: string }>;
    first2 = true;
    for (const wake of waiters2.splice(0)) wake();
  });
  const waitFor2 = (
    predicate: (messages: Array<{ body: string }>) => boolean,
    label: string,
  ) =>
    withTimeout(
      new Promise<Array<{ body: string }>>((resolve) => {
        const check = () => {
          if (predicate(latest2)) resolve(latest2);
          else waiters2.push(check);
        };
        check();
      }),
      10_000,
      label,
    );
  await waitFor2(() => first2, "第二个客户端首次订阅结果");
  console.log("  第二个客户端订阅成功");

  step("HTTP mutation 触发 WebSocket 实时更新（广播到两个连接）");
  await http.mutation(api.messages.send, { body: "live-over-http" });
  const live = await waitFor(
    (messages) => messages.some((message) => message.body === "live-over-http"),
    "HTTP 提交后的实时更新",
  );
  const live2 = await waitFor2(
    (messages) => messages.some((message) => message.body === "live-over-http"),
    "第二个客户端的实时更新",
  );
  console.log(`  两个客户端均收到实时更新：${live.length} / ${live2.length} 条`);

  step("WebSocket mutation");
  const wsId = await withTimeout(
    wsClient.mutation(api.messages.send, { body: "live-over-ws" }),
    10_000,
    "WebSocket mutation",
  );
  assert(typeof wsId === "string", "WebSocket mutation 应返回 ID");
  const afterWs = await waitFor(
    (messages) => messages.some((message) => message.body === "live-over-ws"),
    "WebSocket mutation 后的实时更新",
  );
  console.log(`  WebSocket mutation 成功，当前 ${afterWs.length} 条`);

  step("HTTP action 调用 ctx.runMutation");
  const actionId = await http.action(api.e2e.sendFromAction, { body: "from-action" });
  assert(typeof actionId === "string", "action 应返回 mutation 写入的 ID");
  const afterAction = (await http.query(api.messages.list, {})) as Array<{
    body: string;
  }>;
  assert(
    afterAction.some((message) => message.body === "from-action"),
    "action 写入的消息应出现在查询结果中",
  );

  step("WebSocket action");
  const wsActionId = await withTimeout(
    wsClient.action(api.e2e.sendFromAction, { body: "from-ws-action" }),
    10_000,
    "WebSocket action",
  );
  assert(typeof wsActionId === "string", "WebSocket action 应返回 ID");
  await waitFor(
    (messages) => messages.some((message) => message.body === "from-ws-action"),
    "WebSocket action 后的实时更新",
  );
  console.log("  WebSocket action 成功");

  step("结构化 ConvexError（errorData）");
  try {
    await http.mutation(api.e2e.explode, {});
    throw new Error("explode 应该失败");
  } catch (error) {
    const data = (error as { data?: { code?: string } }).data;
    assert(
      data?.code === "EXPECTED_FAILURE",
      `errorData 应包含结构化数据，实际：${JSON.stringify(data)}`,
    );
    console.log("  正确收到 errorData：", data);
  }

  step("internal 函数被公开 API 拒绝");
  await expectReject(
    // 内部函数在类型上也会被官方客户端拒绝；这里强制绕过类型，
    // 用于验证服务端同样会拒绝。
    () => http.query(internal.e2e.secret as never, {}),
    /internal/i,
    "internal query 应被拒绝",
  );

  step("WebSocket 也不能调用 internal mutation");
  await expectReject(
    // 类型上 internal 函数不可用于公开客户端，这里绕过类型验证服务端行为。
    () => wsClient.mutation(internal.e2e.seed as never, { count: 1 } as never),
    /internal/i,
    "internal mutation 应被拒绝",
  );

  step("参数校验错误");
  await expectReject(
    () => http.mutation(api.messages.send, { body: 123 } as never),
    /expected string/i,
    "错误参数应被拒绝",
  );

  step("Todo CRUD（React 页面使用的同一组函数）");
  await http.mutation(api.e2e.clearTodos, {});
  const todoId = await http.mutation(api.todos.add, { text: "写一个 todo e2e" });
  assert(typeof todoId === "string", "add 应返回 todo ID");

  let todos = (await http.query(api.todos.list, {})) as Array<{
    _id: string;
    text: string;
    completed: boolean;
  }>;
  assert(todos.length === 1, "应有一条 todo");
  assert(todos[0]!.text === "写一个 todo e2e", "todo 文本应匹配");
  assert(todos[0]!.completed === false, "新 todo 应为未完成");

  await http.mutation(api.todos.toggle, { id: todoId as never });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  const afterToggle = todos[0] as { completed: boolean; text: string } | undefined;
  assert(afterToggle?.completed === true, "toggle 后应变为已完成");

  await http.mutation(api.todos.updateText, {
    id: todoId as never,
    text: "写一个 todo e2e（已编辑）",
  });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  const afterEdit = todos[0] as { completed: boolean; text: string } | undefined;
  assert(afterEdit?.text === "写一个 todo e2e（已编辑）", "updateText 应更新文本");

  const secondId = await http.mutation(api.todos.add, { text: "保留的 todo" });
  const cleared = await http.mutation(api.todos.clearCompleted, {});
  assert(cleared === 1, `clearCompleted 应删除 1 条，实际 ${cleared}`);
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  assert(todos.length === 1 && todos[0]!._id === secondId, "应只剩未完成的 todo");

  await http.mutation(api.todos.remove, { id: secondId as never });
  todos = (await http.query(api.todos.list, {})) as typeof todos;
  assert(todos.length === 0, "remove 后 todo 列表应为空");
  console.log("  add / list / toggle / updateText / clearCompleted / remove 全部通过");

  step("全文搜索（withSearchIndex）");
  const searched = (await http.query(api.messages.search, {
    term: "hello",
  })) as Array<{ body: string }>;
  assert(searched.length > 0, "搜索 hello 应返回消息");
  assert(
    searched.every((message) => message.body.toLowerCase().includes("hello")),
    "搜索结果应包含搜索词",
  );
  const noMatch = (await http.query(api.messages.search, {
    term: "does-not-exist",
  })) as Array<{ body: string }>;
  assert(noMatch.length === 0, "不存在的词应返回空结果");
  console.log(`  搜索 hello 返回 ${searched.length} 条`);

  step("向量搜索（ctx.vectorSearch）");
  const embedding = (axis: number): number[] =>
    Array.from({ length: 32 }, (_, index) => (index === axis ? 1 : 0));
  await http.mutation(api.documents.clear, {});
  await http.mutation(api.documents.add, {
    text: "e2e x axis",
    channel: "general",
    embedding: embedding(0),
  });
  await http.mutation(api.documents.add, {
    text: "e2e y axis",
    channel: "news",
    embedding: embedding(1),
  });
  const vectorResults = (await http.action(api.documents.search, {
    vector: embedding(0),
    limit: 1,
  })) as Array<{ _id: string; _score: number }>;
  assert(vectorResults.length === 1, "向量搜索应返回 1 条");
  assert(vectorResults[0]!._score > 0.99, "最相似向量分数应接近 1");
  const vectorFiltered = (await http.action(api.documents.search, {
    vector: embedding(0),
    limit: 10,
    channel: "news",
  })) as Array<{ _id: string; _score: number }>;
  assert(vectorFiltered.length === 1, "channel 过滤后应只剩 1 条");
  assert(vectorFiltered[0]!._score < 0.01, "y 轴向量与 x 轴查询不相似");
  console.log(`  向量搜索返回 ${vectorResults.length} 条，filter 生效`);

  step("最终一致性检查");
  const finalList = (await http.query(api.messages.list, {})) as Array<{ body: string }>;
  const bodies = new Set(finalList.map((message) => message.body));
  for (const expected of [
    "hello-http",
    "live-over-http",
    "live-over-ws",
    "from-action",
    "from-ws-action",
  ]) {
    assert(bodies.has(expected), `最终结果应包含 ${expected}`);
  }
  assert(finalList.length === 5, `最终应有 5 条消息，实际 ${finalList.length}`);

  unsubscribe();
  unsubscribe2();
  wsClient.close();
  wsClient2.close();

  // ---------------------------------------------------------------------
  // 认证前订阅系统 UDF 的恢复行为。
  //
  // 如果客户端在 Admin 认证**之前**就订阅了 `_system/frontend/getSchemas`，
  // 那次查询会因 allowSystem=false 以 QueryFailed 结束。SyncDO 在认证成功后
  // 会重跑已有订阅，让这条连接恢复。
  //
  // 注意：官方 dashboard 的登录流程是「先认证、再订阅」，正常不会触发这个
  // 时序；这里验证的是协议健壮性，不是 Schema 页 loading 的回归用例
  // （那个问题由双斜杠路径导致，见 http.ts / worker.ts / vite.config.ts）。
  // ---------------------------------------------------------------------
  step("Admin 认证后重跑此前失败的系统 UDF 订阅");
  const adminClient = new ConvexClient(url, {
    skipConvexDeploymentUrlCheck: true,
    logger: false,
    unsavedChangesWarning: false,
  } as never);

  let schemaValue: { active?: string } | undefined;
  let schemaUpdates = 0;
  const adminWaiters: Array<() => void> = [];
  const adminUnsub = adminClient.onUpdate(
    "_system/frontend/getSchemas:default" as never,
    { componentId: null } as never,
    (value: { active?: string }) => {
      schemaValue = value;
      schemaUpdates += 1;
      for (const wake of adminWaiters.splice(0)) wake();
    },
    () => {
      // 首次（未认证）订阅必然失败，这里忽略；关键是认证后能恢复。
    },
  );

  // 先让未认证的订阅失败一次，再完成 Admin 认证。
  await new Promise((resolve) => setTimeout(resolve, 200));
  (adminClient as unknown as { setAdminAuth: (token: string) => void }).setAdminAuth(
    adminKey,
  );

  await withTimeout(
    new Promise<void>((resolve) => {
      const check = () => {
        if (schemaValue?.active) resolve();
        else adminWaiters.push(check);
      };
      check();
    }),
    10_000,
    "Admin 认证后系统 UDF 订阅恢复",
  );
  assert(schemaUpdates >= 1, "认证后应至少收到一次系统 UDF 结果");
  assert(
    typeof schemaValue?.active === "string" && schemaValue.active.length > 0,
    "getSchemas 应返回非空的 active schema",
  );
  console.log(`  认证后收到 active schema（${schemaValue!.active!.length} 字节）`);
  adminUnsub();
  adminClient.close();

  console.log("\n✅ 全部端到端检查通过\n");
}

async function expectReject(
  action: () => Promise<unknown>,
  pattern: RegExp,
  message: string,
): Promise<void> {
  try {
    await withTimeout(action(), 10_000, message);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (pattern.test(text)) {
      console.log(`  正确拒绝：${text}`);
      return;
    }
    throw new Error(`${message}，但错误信息不匹配：${text}`);
  }
  throw new Error(`${message}，但调用成功了`);
}

main().catch((error) => {
  console.error("\n❌ e2e 失败：", error);
  process.exit(1);
});
