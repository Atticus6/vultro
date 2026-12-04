/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */

import { anyApi } from "convex/server";

const toReferencePath = Symbol.for("toReferencePath");

function makeComponentReference(referencePath, children) {
  const node = {
    ...children,
    [toReferencePath]: referencePath,
    [Symbol.toStringTag]: "FunctionReference",
  };
  // 静态树 + 动态兜底：codegen 之后的未知属性（例如刚新增的模块）也会
  // 构造出正确的引用，与官方 componentsGeneric() 的行为一致。
  return new Proxy(node, {
    get(target, prop) {
      // 只认自己的属性；继承属性（constructor 等）走动态兜底。
      if (Object.hasOwn(target, prop)) return target[prop];
      if (typeof prop === "string") {
        return makeComponentReference(referencePath + "/" + prop);
      }
      return undefined;
    },
  });
}

/** 公开函数引用（anyApi 与 Convex 官方客户端的 getFunctionName() 兼容）。 */
export const api = anyApi;
export const internal = anyApi;

/** 组件函数引用树，形状与 Convex / @concavejs/cli codegen 一致。 */
export const components = {
  "counter": makeComponentReference("_reference/childComponent/counter", {
    "counter": makeComponentReference("_reference/childComponent/counter/counter", {
      "add": makeComponentReference("_reference/childComponent/counter/counter/add"),
      "clear": makeComponentReference("_reference/childComponent/counter/counter/clear"),
      "list": makeComponentReference("_reference/childComponent/counter/counter/list"),
      "saveFile": makeComponentReference("_reference/childComponent/counter/counter/saveFile"),
      "schedule": makeComponentReference("_reference/childComponent/counter/counter/schedule")
    }),
    "notes": makeComponentReference("_reference/childComponent/counter.notes", {
      "notes": makeComponentReference("_reference/childComponent/counter.notes/notes", {
        "add": makeComponentReference("_reference/childComponent/counter.notes/notes/add"),
        "clear": makeComponentReference("_reference/childComponent/counter.notes/notes/clear"),
        "list": makeComponentReference("_reference/childComponent/counter.notes/notes/list")
      })
    })
  }),
  "workflow": makeComponentReference("_reference/childComponent/workflow", {
    "event": makeComponentReference("_reference/childComponent/workflow/event", {
      "create": makeComponentReference("_reference/childComponent/workflow/event/create"),
      "send": makeComponentReference("_reference/childComponent/workflow/event/send")
    }),
    "journal": makeComponentReference("_reference/childComponent/workflow/journal", {
      "load": makeComponentReference("_reference/childComponent/workflow/journal/load"),
      "startSteps": makeComponentReference("_reference/childComponent/workflow/journal/startSteps")
    }),
    "pool": makeComponentReference("_reference/childComponent/workflow/pool", {
      "handlerOnComplete": makeComponentReference("_reference/childComponent/workflow/pool/handlerOnComplete"),
      "nestedWorkflowOnComplete": makeComponentReference("_reference/childComponent/workflow/pool/nestedWorkflowOnComplete"),
      "onComplete": makeComponentReference("_reference/childComponent/workflow/pool/onComplete")
    }),
    "utils": makeComponentReference("_reference/childComponent/workflow/utils", {
      "updateConfig": makeComponentReference("_reference/childComponent/workflow/utils/updateConfig")
    }),
    "workflow": makeComponentReference("_reference/childComponent/workflow/workflow", {
      "cancel": makeComponentReference("_reference/childComponent/workflow/workflow/cancel"),
      "cleanup": makeComponentReference("_reference/childComponent/workflow/workflow/cleanup"),
      "cleanupContinue": makeComponentReference("_reference/childComponent/workflow/workflow/cleanupContinue"),
      "complete": makeComponentReference("_reference/childComponent/workflow/workflow/complete"),
      "create": makeComponentReference("_reference/childComponent/workflow/workflow/create"),
      "getStatus": makeComponentReference("_reference/childComponent/workflow/workflow/getStatus"),
      "list": makeComponentReference("_reference/childComponent/workflow/workflow/list"),
      "listByName": makeComponentReference("_reference/childComponent/workflow/workflow/listByName"),
      "listSteps": makeComponentReference("_reference/childComponent/workflow/workflow/listSteps"),
      "restart": makeComponentReference("_reference/childComponent/workflow/workflow/restart"),
      "sleep": makeComponentReference("_reference/childComponent/workflow/workflow/sleep")
    }),
    "workpool": makeComponentReference("_reference/childComponent/workflow.workpool", {
      "complete": makeComponentReference("_reference/childComponent/workflow.workpool/complete", {
        "complete": makeComponentReference("_reference/childComponent/workflow.workpool/complete/complete")
      }),
      "config": makeComponentReference("_reference/childComponent/workflow.workpool/config", {
        "update": makeComponentReference("_reference/childComponent/workflow.workpool/config/update")
      }),
      "danger": makeComponentReference("_reference/childComponent/workflow.workpool/danger", {
        "clearOldWork": makeComponentReference("_reference/childComponent/workflow.workpool/danger/clearOldWork"),
        "clearPending": makeComponentReference("_reference/childComponent/workflow.workpool/danger/clearPending")
      }),
      "deadLetter": makeComponentReference("_reference/childComponent/workflow.workpool/deadLetter", {
        "discard": makeComponentReference("_reference/childComponent/workflow.workpool/deadLetter/discard"),
        "list": makeComponentReference("_reference/childComponent/workflow.workpool/deadLetter/list"),
        "retry": makeComponentReference("_reference/childComponent/workflow.workpool/deadLetter/retry")
      }),
      "kick": makeComponentReference("_reference/childComponent/workflow.workpool/kick", {
        "forceKick": makeComponentReference("_reference/childComponent/workflow.workpool/kick/forceKick")
      }),
      "lib": makeComponentReference("_reference/childComponent/workflow.workpool/lib", {
        "cancel": makeComponentReference("_reference/childComponent/workflow.workpool/lib/cancel"),
        "cancelAll": makeComponentReference("_reference/childComponent/workflow.workpool/lib/cancelAll"),
        "enqueue": makeComponentReference("_reference/childComponent/workflow.workpool/lib/enqueue"),
        "enqueueBatch": makeComponentReference("_reference/childComponent/workflow.workpool/lib/enqueueBatch"),
        "status": makeComponentReference("_reference/childComponent/workflow.workpool/lib/status"),
        "statusBatch": makeComponentReference("_reference/childComponent/workflow.workpool/lib/statusBatch")
      }),
      "loop": makeComponentReference("_reference/childComponent/workflow.workpool/loop", {
        "getBatch": makeComponentReference("_reference/childComponent/workflow.workpool/loop/getBatch"),
        "main": makeComponentReference("_reference/childComponent/workflow.workpool/loop/main"),
        "run": makeComponentReference("_reference/childComponent/workflow.workpool/loop/run"),
        "updateRunStatus": makeComponentReference("_reference/childComponent/workflow.workpool/loop/updateRunStatus")
      }),
      "migrations": makeComponentReference("_reference/childComponent/workflow.workpool/migrations", {
        "backfillPendingStartIds": makeComponentReference("_reference/childComponent/workflow.workpool/migrations/backfillPendingStartIds")
      }),
      "recovery": makeComponentReference("_reference/childComponent/workflow.workpool/recovery", {
        "legacyCandidates": makeComponentReference("_reference/childComponent/workflow.workpool/recovery/legacyCandidates"),
        "recover": makeComponentReference("_reference/childComponent/workflow.workpool/recovery/recover"),
        "recoverLegacy": makeComponentReference("_reference/childComponent/workflow.workpool/recovery/recoverLegacy"),
        "recoverLegacyCompletions": makeComponentReference("_reference/childComponent/workflow.workpool/recovery/recoverLegacyCompletions")
      }),
      "stats": makeComponentReference("_reference/childComponent/workflow.workpool/stats", {
        "calculateBacklogAndReport": makeComponentReference("_reference/childComponent/workflow.workpool/stats/calculateBacklogAndReport"),
        "diagnostics": makeComponentReference("_reference/childComponent/workflow.workpool/stats/diagnostics"),
        "running": makeComponentReference("_reference/childComponent/workflow.workpool/stats/running"),
        "scheduledFunctionsInRange": makeComponentReference("_reference/childComponent/workflow.workpool/stats/scheduledFunctionsInRange")
      }),
      "worker": makeComponentReference("_reference/childComponent/workflow.workpool/worker", {
        "getWorkArgs": makeComponentReference("_reference/childComponent/workflow.workpool/worker/getWorkArgs"),
        "runActionWrapper": makeComponentReference("_reference/childComponent/workflow.workpool/worker/runActionWrapper"),
        "runBatch": makeComponentReference("_reference/childComponent/workflow.workpool/worker/runBatch"),
        "runMutationWrapper": makeComponentReference("_reference/childComponent/workflow.workpool/worker/runMutationWrapper"),
        "scheduleCompletion": makeComponentReference("_reference/childComponent/workflow.workpool/worker/scheduleCompletion")
      }),
      "batchWorker": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker", {
        "lib": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib", {
          "getCursor": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/getCursor"),
          "kick": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/kick"),
          "ping": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/ping"),
          "setCursor": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/setCursor"),
          "start": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/start"),
          "status": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/status"),
          "stop": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/lib/stop")
        }),
        "loop": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/loop", {
          "loop": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/loop/loop")
        }),
        "monitor": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/monitor", {
          "monitor": makeComponentReference("_reference/childComponent/workflow.workpool.batchWorker/monitor/monitor")
        })
      })
    })
  }),
  "auth": makeComponentReference("_reference/childComponent/auth", {
    "public": makeComponentReference("_reference/childComponent/auth/public", {
      "_internal_dangerous_signIn": makeComponentReference("_reference/childComponent/auth/public/_internal_dangerous_signIn"),
      "_internal_dangerous_signUp": makeComponentReference("_reference/childComponent/auth/public/_internal_dangerous_signUp"),
      "_internal_dangerous_signUpWithoutSession": makeComponentReference("_reference/childComponent/auth/public/_internal_dangerous_signUpWithoutSession"),
      "getSession": makeComponentReference("_reference/childComponent/auth/public/getSession"),
      "listSessions": makeComponentReference("_reference/childComponent/auth/public/listSessions"),
      "markUserIdCreated": makeComponentReference("_reference/childComponent/auth/public/markUserIdCreated"),
      "refresh": makeComponentReference("_reference/childComponent/auth/public/refresh"),
      "revokeSessions": makeComponentReference("_reference/childComponent/auth/public/revokeSessions"),
      "signOut": makeComponentReference("_reference/childComponent/auth/public/signOut")
    }),
    "sessions": makeComponentReference("_reference/childComponent/auth/sessions", {
      "deleteSessionTokens": makeComponentReference("_reference/childComponent/auth/sessions/deleteSessionTokens")
    })
  }),
  "authPassword": makeComponentReference("_reference/childComponent/authPassword", {
    "public": makeComponentReference("_reference/childComponent/authPassword/public", {
      "_internal_dangerous_setPassword": makeComponentReference("_reference/childComponent/authPassword/public/_internal_dangerous_setPassword"),
      "verifyPassword": makeComponentReference("_reference/childComponent/authPassword/public/verifyPassword")
    }),
    "rateLimiter": makeComponentReference("_reference/childComponent/authPassword.rateLimiter", {
      "lib": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib", {
        "checkRateLimit": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/checkRateLimit"),
        "clearAll": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/clearAll"),
        "getServerTime": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/getServerTime"),
        "getValue": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/getValue"),
        "rateLimit": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/rateLimit"),
        "resetRateLimit": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/lib/resetRateLimit")
      }),
      "time": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/time", {
        "getServerTime": makeComponentReference("_reference/childComponent/authPassword.rateLimiter/time/getServerTime")
      })
    })
  }),
  "authUsername": makeComponentReference("_reference/childComponent/authUsername", {
    "public": makeComponentReference("_reference/childComponent/authUsername/public", {
      "deleteUsername": makeComponentReference("_reference/childComponent/authUsername/public/deleteUsername"),
      "getUserIdByUsername": makeComponentReference("_reference/childComponent/authUsername/public/getUserIdByUsername"),
      "getUsername": makeComponentReference("_reference/childComponent/authUsername/public/getUsername"),
      "setUsername": makeComponentReference("_reference/childComponent/authUsername/public/setUsername")
    })
  }),
};
