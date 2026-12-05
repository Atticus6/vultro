/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */

/* vultro-codegen: inference-api */

import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";
import type * as auth from "../auth.js";
import type * as currentUser from "../currentUser.js";
import type * as demo from "../demo.js";
import type * as documents from "../documents.js";
import type * as e2e from "../e2e.js";
import type * as files from "../files.js";
import type * as messages from "../messages.js";
import type * as todos from "../todos.js";
import type * as users from "../users.js";

declare const fullApi: ApiFromModules<{
  "auth": Pick<typeof auth, "changePassword" | "isAuthenticated" | "refreshSession" | "signInWithUsernamePassword" | "signOut" | "signUpWithUsernamePassword">;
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

export declare const components: {
  "counter": {
    "counter": {
      "add": FunctionReference<"mutation", "internal", any, any>;
      "clear": FunctionReference<"mutation", "internal", any, any>;
      "list": FunctionReference<"query", "internal", any, any>;
      "saveFile": FunctionReference<"mutation", "internal", any, any>;
      "schedule": FunctionReference<"mutation", "internal", any, any>;
    };
    "notes": {
      "notes": {
        "add": FunctionReference<"mutation", "internal", any, any>;
        "clear": FunctionReference<"mutation", "internal", any, any>;
        "list": FunctionReference<"query", "internal", any, any>;
      };
    };
  };
  "workflow": {
    "event": {
      "create": FunctionReference<"mutation", "internal", any, any>;
      "send": FunctionReference<"mutation", "internal", any, any>;
    };
    "journal": {
      "load": FunctionReference<"query", "internal", any, any>;
      "startSteps": FunctionReference<"mutation", "internal", any, any>;
    };
    "pool": {
      "handlerOnComplete": FunctionReference<"mutation", "internal", any, any>;
      "nestedWorkflowOnComplete": FunctionReference<"mutation", "internal", any, any>;
      "onComplete": FunctionReference<"mutation", "internal", any, any>;
    };
    "utils": {
      "updateConfig": FunctionReference<"mutation", "internal", any, any>;
    };
    "workflow": {
      "cancel": FunctionReference<"mutation", "internal", any, any>;
      "cleanup": FunctionReference<"mutation", "internal", any, any>;
      "cleanupContinue": FunctionReference<"mutation", "internal", any, any>;
      "complete": FunctionReference<"mutation", "internal", any, any>;
      "create": FunctionReference<"mutation", "internal", any, any>;
      "getStatus": FunctionReference<"query", "internal", any, any>;
      "list": FunctionReference<"query", "internal", any, any>;
      "listByName": FunctionReference<"query", "internal", any, any>;
      "listSteps": FunctionReference<"query", "internal", any, any>;
      "restart": FunctionReference<"mutation", "internal", any, any>;
      "sleep": FunctionReference<"query", "internal", any, any>;
    };
    "workpool": {
      "complete": {
        "complete": FunctionReference<"mutation", "internal", any, any>;
      };
      "config": {
        "update": FunctionReference<"mutation", "internal", any, any>;
      };
      "danger": {
        "clearOldWork": FunctionReference<"mutation", "internal", any, any>;
        "clearPending": FunctionReference<"mutation", "internal", any, any>;
      };
      "deadLetter": {
        "discard": FunctionReference<"mutation", "internal", any, any>;
        "list": FunctionReference<"query", "internal", any, any>;
        "retry": FunctionReference<"mutation", "internal", any, any>;
      };
      "kick": {
        "forceKick": FunctionReference<"mutation", "internal", any, any>;
      };
      "lib": {
        "cancel": FunctionReference<"mutation", "internal", any, any>;
        "cancelAll": FunctionReference<"mutation", "internal", any, any>;
        "enqueue": FunctionReference<"mutation", "internal", any, any>;
        "enqueueBatch": FunctionReference<"mutation", "internal", any, any>;
        "status": FunctionReference<"query", "internal", any, any>;
        "statusBatch": FunctionReference<"query", "internal", any, any>;
      };
      "loop": {
        "getBatch": FunctionReference<"query", "internal", any, any>;
        "main": FunctionReference<"mutation", "internal", any, any>;
        "run": FunctionReference<"mutation", "internal", any, any>;
        "updateRunStatus": FunctionReference<"mutation", "internal", any, any>;
      };
      "migrations": {
        "backfillPendingStartIds": FunctionReference<"mutation", "internal", any, any>;
      };
      "recovery": {
        "legacyCandidates": FunctionReference<"query", "internal", any, any>;
        "recover": FunctionReference<"mutation", "internal", any, any>;
        "recoverLegacy": FunctionReference<"mutation", "internal", any, any>;
        "recoverLegacyCompletions": FunctionReference<"action", "internal", any, any>;
      };
      "stats": {
        "calculateBacklogAndReport": FunctionReference<"mutation", "internal", any, any>;
        "diagnostics": FunctionReference<"query", "internal", any, any>;
        "running": FunctionReference<"query", "internal", any, any>;
        "scheduledFunctionsInRange": FunctionReference<"query", "internal", any, any>;
      };
      "worker": {
        "getWorkArgs": FunctionReference<"query", "internal", any, any>;
        "runActionWrapper": FunctionReference<"action", "internal", any, any>;
        "runBatch": FunctionReference<"action", "internal", any, any>;
        "runMutationWrapper": FunctionReference<"mutation", "internal", any, any>;
        "scheduleCompletion": FunctionReference<"mutation", "internal", any, any>;
      };
      "batchWorker": {
        "lib": {
          "getCursor": FunctionReference<"query", "internal", any, any>;
          "kick": FunctionReference<"mutation", "internal", any, any>;
          "ping": FunctionReference<"mutation", "internal", any, any>;
          "setCursor": FunctionReference<"mutation", "internal", any, any>;
          "start": FunctionReference<"mutation", "internal", any, any>;
          "status": FunctionReference<"query", "internal", any, any>;
          "stop": FunctionReference<"mutation", "internal", any, any>;
        };
        "loop": {
          "loop": FunctionReference<"mutation", "internal", any, any>;
        };
        "monitor": {
          "monitor": FunctionReference<"mutation", "internal", any, any>;
        };
      };
    };
  };
  "auth": {
    "public": {
      "_internal_dangerous_signIn": FunctionReference<"mutation", "internal", any, any>;
      "_internal_dangerous_signUp": FunctionReference<"mutation", "internal", any, any>;
      "_internal_dangerous_signUpWithoutSession": FunctionReference<"mutation", "internal", any, any>;
      "getSession": FunctionReference<"query", "internal", any, any>;
      "listSessions": FunctionReference<"query", "internal", any, any>;
      "markUserIdCreated": FunctionReference<"mutation", "internal", any, any>;
      "refresh": FunctionReference<"mutation", "internal", any, any>;
      "revokeSessions": FunctionReference<"mutation", "internal", any, any>;
      "signOut": FunctionReference<"mutation", "internal", any, any>;
    };
    "sessions": {
      "deleteSessionTokens": FunctionReference<"mutation", "internal", any, any>;
    };
  };
  "authPassword": {
    "public": {
      "_internal_dangerous_setPassword": FunctionReference<"mutation", "internal", any, any>;
      "verifyPassword": FunctionReference<"mutation", "internal", any, any>;
    };
    "rateLimiter": {
      "lib": {
        "checkRateLimit": FunctionReference<"query", "internal", any, any>;
        "clearAll": FunctionReference<"mutation", "internal", any, any>;
        "getServerTime": FunctionReference<"mutation", "internal", any, any>;
        "getValue": FunctionReference<"query", "internal", any, any>;
        "rateLimit": FunctionReference<"mutation", "internal", any, any>;
        "resetRateLimit": FunctionReference<"mutation", "internal", any, any>;
      };
      "time": {
        "getServerTime": FunctionReference<"mutation", "internal", any, any>;
      };
    };
  };
  "authUsername": {
    "public": {
      "deleteUsername": FunctionReference<"mutation", "internal", any, any>;
      "getUserIdByUsername": FunctionReference<"query", "internal", any, any>;
      "getUsername": FunctionReference<"query", "internal", any, any>;
      "setUsername": FunctionReference<"mutation", "internal", any, any>;
    };
  };
};
