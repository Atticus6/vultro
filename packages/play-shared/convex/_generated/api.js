/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */

import { anyApi } from "convex/server";

/**
 * 运行时函数引用代理。
 *
 * anyApi 与 Convex 客户端的 getFunctionName() 完全兼容，因此
 * api.messages.send 可以直接传给 ConvexHttpClient / ConvexClient。
 */
export const api = anyApi;
export const internal = anyApi;

/**
 * 组件函数引用代理。
 *
 * 复用 Convex 官方的 "toReferencePath" 约定：
 * components.workflow.workflow.create 会生成
 * "_reference/childComponent/workflow/workflow/create"，运行时据此把调用
 * 转发到对应组件的函数注册表。
 */
function createComponentApi(componentPath, pathParts = []) {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (typeof prop === "string") {
          return createComponentApi(componentPath, [...pathParts, prop]);
        }
        if (prop === Symbol.for("toReferencePath")) {
          return (
            `_reference/childComponent/${componentPath}` +
            pathParts.map((part) => `/${part}`).join("")
          );
        }
        if (prop === Symbol.toStringTag) return "FunctionReference";
        return undefined;
      },
    },
  );
}

export const components = {
  "counter": createComponentApi("counter"),
  "workflow": createComponentApi("workflow"),
  "auth": createComponentApi("auth"),
  "authPassword": createComponentApi("authPassword"),
  "authUsername": createComponentApi("authUsername"),
};
