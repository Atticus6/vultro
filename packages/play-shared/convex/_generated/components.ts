/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：vultro codegen
 */

/* vultro-codegen: components */

import * as __component_0_schema from "../../components/counter/convex/schema";
import * as __component_1_module_0 from "../../components/counter/convex/counter";
import * as __component_1_schema from "../../components/counter/components/notes/convex/schema";
import * as __component_2_module_0 from "../../components/counter/components/notes/convex/notes";
import * as __component_2_schema from "../../node_modules/@convex-dev/workflow/dist/component/schema";
import * as __component_3_module_0 from "../../node_modules/@convex-dev/workflow/dist/component/event";
import * as __component_3_module_1 from "../../node_modules/@convex-dev/workflow/dist/component/journal";
import * as __component_3_module_2 from "../../node_modules/@convex-dev/workflow/dist/component/logging";
import * as __component_3_module_3 from "../../node_modules/@convex-dev/workflow/dist/component/model";
import * as __component_3_module_4 from "../../node_modules/@convex-dev/workflow/dist/component/oversizedValues";
import * as __component_3_module_5 from "../../node_modules/@convex-dev/workflow/dist/component/pool";
import * as __component_3_module_6 from "../../node_modules/@convex-dev/workflow/dist/component/utils";
import * as __component_3_module_7 from "../../node_modules/@convex-dev/workflow/dist/component/workflow";
import * as __component_3_schema from "../../node_modules/@convex-dev/workpool/dist/component/schema";
import * as __component_4_module_0 from "../../node_modules/@convex-dev/workpool/dist/component/complete";
import * as __component_4_module_1 from "../../node_modules/@convex-dev/workpool/dist/component/config";
import * as __component_4_module_2 from "../../node_modules/@convex-dev/workpool/dist/component/danger";
import * as __component_4_module_3 from "../../node_modules/@convex-dev/workpool/dist/component/deadLetter";
import * as __component_4_module_4 from "../../node_modules/@convex-dev/workpool/dist/component/errors";
import * as __component_4_module_5 from "../../node_modules/@convex-dev/workpool/dist/component/kick";
import * as __component_4_module_6 from "../../node_modules/@convex-dev/workpool/dist/component/lib";
import * as __component_4_module_7 from "../../node_modules/@convex-dev/workpool/dist/component/logging";
import * as __component_4_module_8 from "../../node_modules/@convex-dev/workpool/dist/component/loop";
import * as __component_4_module_9 from "../../node_modules/@convex-dev/workpool/dist/component/migrations";
import * as __component_4_module_10 from "../../node_modules/@convex-dev/workpool/dist/component/pendingStart";
import * as __component_4_module_11 from "../../node_modules/@convex-dev/workpool/dist/component/recovery";
import * as __component_4_module_12 from "../../node_modules/@convex-dev/workpool/dist/component/shared";
import * as __component_4_module_13 from "../../node_modules/@convex-dev/workpool/dist/component/stats";
import * as __component_4_module_14 from "../../node_modules/@convex-dev/workpool/dist/component/worker";
import * as __component_4_schema from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/schema";
import * as __component_5_module_0 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/functions";
import * as __component_5_module_1 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/kick";
import * as __component_5_module_2 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/lib";
import * as __component_5_module_3 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/logging";
import * as __component_5_module_4 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/loop";
import * as __component_5_module_5 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/monitor";
import * as __component_5_module_6 from "../../../../node_modules/.bun/@convex-dev+batch-worker@0.3.7+c45171688dbfa1b7/node_modules/@convex-dev/batch-worker/dist/component/shared";
import * as __component_5_schema from "../../node_modules/@convex-dev/auth/dist/component/schema";
import * as __component_6_module_0 from "../../node_modules/@convex-dev/auth/dist/component/crypto";
import * as __component_6_module_1 from "../../node_modules/@convex-dev/auth/dist/component/expiry";
import * as __component_6_module_2 from "../../node_modules/@convex-dev/auth/dist/component/public";
import * as __component_6_module_3 from "../../node_modules/@convex-dev/auth/dist/component/sessions";
import * as __component_6_schema from "../../node_modules/@convex-dev/auth/dist/components/password/schema";
import * as __component_7_module_0 from "../../node_modules/@convex-dev/auth/dist/components/password/commonPasswords";
import * as __component_7_module_1 from "../../node_modules/@convex-dev/auth/dist/components/password/commonPasswords.generated";
import * as __component_7_module_2 from "../../node_modules/@convex-dev/auth/dist/components/password/public";
import * as __component_7_module_3 from "../../node_modules/@convex-dev/auth/dist/components/password/validation";
import * as __component_7_schema from "../../../../node_modules/.bun/@convex-dev+rate-limiter@0.3.2+7ecfef7441d76e3c/node_modules/@convex-dev/rate-limiter/dist/component/schema";
import * as __component_8_module_0 from "../../../../node_modules/.bun/@convex-dev+rate-limiter@0.3.2+7ecfef7441d76e3c/node_modules/@convex-dev/rate-limiter/dist/component/internal";
import * as __component_8_module_1 from "../../../../node_modules/.bun/@convex-dev+rate-limiter@0.3.2+7ecfef7441d76e3c/node_modules/@convex-dev/rate-limiter/dist/component/lib";
import * as __component_8_module_2 from "../../../../node_modules/.bun/@convex-dev+rate-limiter@0.3.2+7ecfef7441d76e3c/node_modules/@convex-dev/rate-limiter/dist/component/time";
import * as __component_8_schema from "../../node_modules/@convex-dev/auth/dist/components/username/schema";
import * as __component_9_module_0 from "../../node_modules/@convex-dev/auth/dist/components/username/public";
import * as __component_9_module_1 from "../../node_modules/@convex-dev/auth/dist/components/username/validation";

export const components = {
  "counter": {
    schema: __component_0_schema.default,
    modules: { "counter": __component_1_module_0 },
    components: {
      "notes": {
        schema: __component_1_schema.default,
        modules: { "notes": __component_2_module_0 },
      },
    },
  },
  "workflow": {
    schema: __component_2_schema.default,
    modules: { "event": __component_3_module_0, "journal": __component_3_module_1, "logging": __component_3_module_2, "model": __component_3_module_3, "oversizedValues": __component_3_module_4, "pool": __component_3_module_5, "utils": __component_3_module_6, "workflow": __component_3_module_7 },
    components: {
      "workpool": {
        schema: __component_3_schema.default,
        modules: { "complete": __component_4_module_0, "config": __component_4_module_1, "danger": __component_4_module_2, "deadLetter": __component_4_module_3, "errors": __component_4_module_4, "kick": __component_4_module_5, "lib": __component_4_module_6, "logging": __component_4_module_7, "loop": __component_4_module_8, "migrations": __component_4_module_9, "pendingStart": __component_4_module_10, "recovery": __component_4_module_11, "shared": __component_4_module_12, "stats": __component_4_module_13, "worker": __component_4_module_14 },
        components: {
          "batchWorker": {
            schema: __component_4_schema.default,
            modules: { "functions": __component_5_module_0, "kick": __component_5_module_1, "lib": __component_5_module_2, "logging": __component_5_module_3, "loop": __component_5_module_4, "monitor": __component_5_module_5, "shared": __component_5_module_6 },
          },
        },
      },
    },
  },
  "auth": {
    schema: __component_5_schema.default,
    modules: { "crypto": __component_6_module_0, "expiry": __component_6_module_1, "public": __component_6_module_2, "sessions": __component_6_module_3 },
  },
  "authPassword": {
    schema: __component_6_schema.default,
    modules: { "commonPasswords": __component_7_module_0, "commonPasswords.generated": __component_7_module_1, "public": __component_7_module_2, "validation": __component_7_module_3 },
    components: {
      "rateLimiter": {
        schema: __component_7_schema.default,
        modules: { "internal": __component_8_module_0, "lib": __component_8_module_1, "time": __component_8_module_2 },
      },
    },
  },
  "authUsername": {
    schema: __component_8_schema.default,
    modules: { "public": __component_9_module_0, "validation": __component_9_module_1 },
  },
};
