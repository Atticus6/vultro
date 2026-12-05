import { v } from "convex/values";
import { query } from "../convex/_generated/server";

/**
 * 编译期 handler 类型测试。
 *
 * 只参与 `bun run typecheck`，不会被执行。
 *
 * 如果 `query()` 的 `ctx` / `args` 退化成 `any`，下面的
 * `@ts-expect-error` 会变成“未使用的抑制指令”，TypeScript 会报错。
 */
const typedHandler = query({
  args: { name: v.string() },
  handler: (ctx, args) => {
    // ctx.db 是 GenericDatabaseReader<DataModel>，未知表名必须报错。
    // @ts-expect-error 不存在的表不能在强类型 ctx.db 上查询
    ctx.db.query("definitely_not_a_table");

    // args 从 v.string() 推导为 string，不能赋给 number。
    // @ts-expect-error args.name 是 string，不是 number
    const invalid: number = args.name;

    void invalid;
    return args.name;
  },
});

void typedHandler;

export {};
