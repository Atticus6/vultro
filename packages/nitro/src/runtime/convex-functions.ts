/** 让通过官方 Convex 构建器导出的函数可由 Core 的同一套执行和校验逻辑运行。 */
import {
  isFunctionDefinition,
  type ComponentDefinitionInput,
  type FunctionDefinition,
  type ValidatorLike,
} from "@vultro/core";
import { jsonToConvex, type ValidatorJSON } from "convex/values";

type OfficialFunction = {
  isQuery?: boolean;
  isMutation?: boolean;
  isAction?: boolean;
  isInternal?: boolean;
  _handler: FunctionDefinition["handler"];
  exportArgs(): string;
  exportReturns(): string;
};

/** 官方 SDK 通过 exportArgs/exportReturns 暴露 JSON，Core 接收 validator 实例的结构。 */
function validator(definition: ValidatorJSON): ValidatorLike {
  const kind = definition.type;
  switch (kind) {
    case "bigint":
      return { kind: "int64" };
    case "id":
      return { kind, tableName: definition.tableName };
    case "literal":
      return { kind, literalValue: jsonToConvex(definition.value) };
    case "array":
      return { kind, element: validator(definition.value) };
    case "union":
      return { kind, members: definition.value.map(validator) };
    case "record":
      return {
        kind,
        key: validator(definition.keys),
        value: validator(definition.values.fieldType),
      };
    case "object":
      return {
        kind,
        fields: Object.fromEntries(
          Object.entries(definition.value).map(([name, field]) => [
            name,
            {
              ...validator(field.fieldType),
              isOptional: field.optional ? "optional" : "required",
            },
          ]),
        ),
      };
    default:
      return { kind };
  }
}

/** 保留官方函数的可见性和校验规则，调用 handler 时由 Core 提供 ctx。 */
function adaptFunction(value: unknown): unknown {
  if (isFunctionDefinition(value) || typeof value !== "function") return value;
  const fn = value as unknown as OfficialFunction;
  const kind = fn.isQuery
    ? "query"
    : fn.isMutation
      ? "mutation"
      : fn.isAction
        ? "action"
        : undefined;
  if (!kind || typeof fn._handler !== "function") return value;
  const args = JSON.parse(fn.exportArgs()) as ValidatorJSON | null;
  const returns = JSON.parse(fn.exportReturns()) as ValidatorJSON | null;
  return {
    _isConvexFunction: true,
    kind,
    internal: fn.isInternal === true,
    _type: kind,
    _visibility: fn.isInternal ? "internal" : "public",
    args: args ? validator(args) : undefined,
    returns: returns ? validator(returns) : undefined,
    handler: fn._handler,
  } satisfies FunctionDefinition;
}

/** 递归转换根应用和组件的函数注册表，组件仍由 Core 负责隔离。 */
export function adaptConvexFunctions<T extends ComponentDefinitionInput>(
  entry: T,
): T {
  return {
    ...entry,
    modules: Object.fromEntries(
      Object.entries(entry.modules).map(([name, exports]) => [
        name,
        Object.fromEntries(
          Object.entries(exports).map(([key, value]) => [
            key,
            adaptFunction(value),
          ]),
        ),
      ]),
    ),
    components: Object.fromEntries(
      Object.entries(entry.components ?? {}).map(([name, child]) => [
        name,
        adaptConvexFunctions(child),
      ]),
    ),
  };
}
