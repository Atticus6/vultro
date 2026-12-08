# @vultro/test

In-memory test backend for `@vultro/core`, with an API modeled on
`@concavejs/test`'s `createTestConcave` but with **no dependency on any
`@concavejs/*` package**.

- Uses an in-memory `bun:sqlite` database;
- Runs the production `Runtime`, transactions, query engine and schema
  validation directly;
- Needs no server / workerd / Cloudflare process;
- Suits `bun test`, TDD and function-level unit tests.

## Quick start

```ts
import { describe, expect, test } from "bun:test";
import { createTestBackend } from "@vultro/test";
import { api } from "../convex/_generated/api";
import * as messages from "../convex/messages";
import schema from "../convex/schema";

describe("messages", () => {
  test("send and list", async () => {
    const t = createTestBackend({
      modules: {
        "messages.ts": messages,
        "schema.ts": schema,
      },
    });

    try {
      await t.mutation(api.messages.send, { body: "hi" });
      expect(await t.query(api.messages.list)).toHaveLength(1);
    } finally {
      await t.close();
    }
  });
});
```

## API

### `createTestBackend(options)`

```ts
const t = createTestBackend({
  modules: Record<string, unknown>;
  schema?: unknown;
  identity?: TestIdentity;
  onCommit?: (version: number) => void;
});
```

- `modules`: matches production; keys can be `"messages.ts"`,
  `"../convex/messages.ts"` or `"messages"`;
- `schema`: optional; when omitted it is discovered from the modules via
  `schema.ts` / `schema`;
- `identity`: default test identity;
- `onCommit`: called after every commit, for asserting version numbers.

### Running functions

```ts
await t.query(api.messages.list);
await t.mutation("messages:send", { body: "string path works too" });
await t.action(api.emails.send, { to: "ada@example.com" });
```

The test caller is trusted, so `internalQuery` / `internalMutation` /
`internalAction` can be called directly.

### `t.run(handler)`

Runs an arbitrary handler inside a real write transaction:

```ts
const id = await t.run(async (ctx) => {
  return ctx.db.insert("messages", { body: "seeded" });
});
```

Returning normally commits; throwing rolls back the whole transaction.

### `t.withIdentity(identity)`

Returns a view over the same backend with a different identity:

```ts
const asAda = t.withIdentity({ subject: "ada", email: "ada@example.com" });
const identity = await asAda.query(api.users.me);
```

Missing fields are filled in automatically:

- `issuer`: `https://vultro-test.example`
- `subject`: `test-user-N`
- `tokenIdentifier`: `${issuer}|${subject}`

### `t.close()`

Closes the in-memory database; call it at the end of every test. It is safe to
call more than once.

### Advanced access

- `t.runtime`: the underlying `Runtime`;
- `t.db`: the underlying `bun:sqlite` Database.

Ordinary tests should prefer `query` / `mutation` / `action` / `run` /
`withIdentity`.

## Limitations

`@vultro/core` does not implement the following yet, so the test package does
not offer them either:

- `ctx.scheduler` (scheduled jobs)
- `ctx.storage` (file storage)
- the `httpRouter` / `httpAction` routing layer

For the full HTTP + WebSocket path, use the official Convex client E2E in
`apps/play/scripts/e2e.ts`.

## Why not `@concavejs/test`

This project requires **zero `@concavejs/*` dependencies**. `@vultro/test`
reuses our own `@vultro/core`, so tests cover the code path that actually gets
deployed instead of another mock implementation.
