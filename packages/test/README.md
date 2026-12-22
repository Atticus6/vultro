# @vultro/test

[简体中文](README.zh-CN.md)

An isolated backend for `bun:test`. Each `createTestBackend()` call creates an in-memory `bun:sqlite` database, an in-memory key-value store, and a real `@vultro/core` engine. Use it to test functions and their database behavior without starting a server.

## Quick start

```ts
import { expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import schema from "../convex/schema";
import * as todos from "../convex/todos";

test("adds a todo", async () => {
  const backend = createTestBackend({ schema, modules: { todos } });
  try {
    await backend.mutation("todos:add", { text: "Write a test" });
    expect(await backend.query("todos:list")).toHaveLength(1);
  } finally {
    await backend.close();
  }
});
```

This example uses the [Demo's Todo functions](../../plays/demo/convex/todos.ts). Run it with `bun test` in your project.

## API

- `query`, `mutation`, and `action` accept a path such as `todos:list`, a reference from `makeFunctionReference()`, or a generated `api` reference. Internal functions can also be called from tests.
- `run(handler)` gives the handler a mutation context for seeding data and inspecting state. `withIdentity(identity)` supplies a test identity for the same backend instance.
- `ready` is a promise for the engine. Function calls wait for it automatically; await it before reading `runtime`. Call `close()` when done; repeat calls are safe.

| Option                         | Purpose                                                                                                                      |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `modules`, `schema`            | Function modules, with path keys normalized. If `schema` is omitted, the toolkit reads the `schema` module's default export. |
| `identity`, `onCommit`         | Default identity and a callback receiving the committed version                                                              |
| `components`                   | Component registry with namespaced tables and functions                                                                      |
| `http`, `crons`                | HTTP router and cron definitions; the corresponding module default exports are also supported                                |
| `adminToken`, `prefix`         | Admin key and HTTP mount prefix for the test engine                                                                          |
| `convexAuth`, `initialEnvVars` | Optional auth configuration and initial environment variables                                                                |
| `timer`                        | Custom timer; use `backend.runtime.runDueJobs()` to advance scheduled work manually                                          |

`createTestFlat` and `createTestRuntime` are aliases for `createTestBackend`. Run `bun run --filter @vultro/test test` from the repository root. For browser and transport coverage, use the [Demo's E2E suite](../../plays/demo/README.md).
