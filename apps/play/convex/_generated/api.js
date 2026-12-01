/* eslint-disable */
/**
 * Convex API 代理。
 *
 * 运行时使用官方 `convex/server` 的 `anyApi` 代理；它与 Convex 客户端的
 * `getFunctionName` 完全兼容，因此 `api.messages.send` 可以直接传给
 * `ConvexHttpClient` / `ConvexClient`。
 *
 * 本项目不使用任何代码生成器，也没有 @concavejs 依赖。
 * @module
 */

import { anyApi } from "convex/server";

/**
 * A utility for referencing Convex functions in your app's API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export const api = anyApi;
export const internal = anyApi;

export const components = {};
