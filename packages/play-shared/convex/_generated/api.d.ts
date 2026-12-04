/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */

/* vultro-codegen: inference-api */

import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
import type * as currentUser from "../currentUser.js";
import type * as demo from "../demo.js";
import type * as documents from "../documents.js";
import type * as e2e from "../e2e.js";
import type * as files from "../files.js";
import type * as messages from "../messages.js";
import type * as todos from "../todos.js";
import type * as users from "../users.js";

declare const fullApi: ApiFromModules<{
  "currentUser": Pick<typeof currentUser, "loggedInUser">;
  "demo": Pick<typeof demo, "logDemo" | "readText" | "saveText" | "scheduleTodo">;
  "documents": Pick<typeof documents, "add" | "clear" | "search">;
  "e2e": Pick<typeof e2e, "clear" | "clearTodos" | "explode" | "secret" | "seed" | "sendFromAction">;
  "files": Pick<typeof files, "clear" | "generateUploadUrl" | "get" | "list" | "paginated" | "remove" | "rename" | "replaceFile" | "saveFile">;
  "messages": Pick<typeof messages, "list" | "search" | "send">;
  "todos": Pick<typeof todos, "add" | "clearCompleted" | "list" | "remove" | "toggle" | "updateText">;
  "users": Pick<typeof users, "createUser">;
}>;

/** 公开函数引用。 */
export declare const api: FilterApi<typeof fullApi, FunctionReference<any, "public">>;

/** 内部函数引用。 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: Record<string, any>;
