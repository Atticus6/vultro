// Nitro 路由可用生成的 Convex 引用调用同一进程中的引擎。
import {
  type FunctionReference,
  type FunctionReturnType,
  getFunctionName,
  type OptionalRestArgs,
} from "convex/server";
import { waitForConvexRuntime } from "@vultro/cli/nitro-shared/state";

/** 执行已注册的公开查询，从函数引用推断参数和返回类型。 */
export async function runQuery<Ref extends FunctionReference<"query">>(
  reference: Ref,
  ...[args]: OptionalRestArgs<Ref>
): Promise<FunctionReturnType<Ref>> {
  const { engine } = await waitForConvexRuntime();
  const value = await engine.runQuery(getFunctionName(reference), args ?? {});
  return (value ?? null) as FunctionReturnType<Ref>;
}

/** 执行已注册的公开 mutation，返回事务提交后的业务结果。 */
export async function runMutation<Ref extends FunctionReference<"mutation">>(
  reference: Ref,
  ...[args]: OptionalRestArgs<Ref>
): Promise<FunctionReturnType<Ref>> {
  const { engine } = await waitForConvexRuntime();
  const { value } = await engine.runMutation(
    getFunctionName(reference),
    args ?? {},
  );
  return (value ?? null) as FunctionReturnType<Ref>;
}

/** 执行已注册的公开 action，并返回函数结果。 */
export async function runAction<Ref extends FunctionReference<"action">>(
  reference: Ref,
  ...[args]: OptionalRestArgs<Ref>
): Promise<FunctionReturnType<Ref>> {
  const { engine } = await waitForConvexRuntime();
  const value = await engine.runAction(getFunctionName(reference), args ?? {});
  return (value ?? null) as FunctionReturnType<Ref>;
}

/** 在受信任的 Nitro 代码中调用内部 mutation。函数路径必须来自生成的引用。 */
export async function runInternalMutation<
  Ref extends FunctionReference<"mutation", "internal">,
>(
  reference: Ref,
  ...[args]: OptionalRestArgs<Ref>
): Promise<FunctionReturnType<Ref>> {
  const { engine } = await waitForConvexRuntime();
  const { value } = await engine.runMutation(
    getFunctionName(reference),
    args ?? {},
    {
      allowInternal: true,
    },
  );
  return (value ?? null) as FunctionReturnType<Ref>;
}

/** 在受信任的 Nitro 代码中执行固定引用指向的内部查询。 */
export async function runInternalQuery<
  Ref extends FunctionReference<"query", "internal">,
>(
  reference: Ref,
  ...[args]: OptionalRestArgs<Ref>
): Promise<FunctionReturnType<Ref>> {
  const { engine } = await waitForConvexRuntime();
  const value = await engine.runQuery(getFunctionName(reference), args ?? {}, {
    allowInternal: true,
  });
  return (value ?? null) as FunctionReturnType<Ref>;
}
