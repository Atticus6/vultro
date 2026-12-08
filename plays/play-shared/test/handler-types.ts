import { v } from "convex/values";
import { query } from "../convex/_generated/server";

/**
 * Compile-time handler type tests.
 *
 * Only participates in `bun run typecheck`; it is never executed.
 *
 * If `query()`'s `ctx` / `args` degrade to `any`, the `@ts-expect-error`
 * directives below become unused suppression comments and TypeScript errors out.
 */
const typedHandler = query({
  args: { name: v.string() },
  handler: (ctx, args) => {
    // ctx.db is a GenericDatabaseReader<DataModel>, so unknown table names must fail.
    // @ts-expect-error a nonexistent table cannot be queried on a strongly typed ctx.db
    ctx.db.query("definitely_not_a_table");

    // args is inferred as string from v.string() and cannot be assigned to number.
    // @ts-expect-error args.name is a string, not a number
    const invalid: number = args.name;

    void invalid;
    return args.name;
  },
});

void typedHandler;

export {};
