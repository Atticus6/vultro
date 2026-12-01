/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * 在标准 Convex 项目里，这个文件由代码生成器生成。本项目的运行时是
 * @vultro/core，函数引用在运行时由 `anyApi` 代理提供（见 api.js），
 * 这里给出显式的模块形状，方便 TypeScript 推断 `api.messages.send`
 * 之类的引用。
 *
 * @module
 */

import type * as e2e from "../e2e.js";
import type * as messages from "../messages.js";
import type * as todos from "../todos.js";

export declare const api: {
  messages: typeof messages;
  e2e: typeof e2e;
  todos: typeof todos;
};

export declare const internal: {
  messages: typeof messages;
  e2e: typeof e2e;
  todos: typeof todos;
};

export declare const components: {};
