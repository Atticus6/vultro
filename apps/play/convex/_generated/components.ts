/* eslint-disable */
/**
 * 此文件由 `vultro codegen` 生成，请勿手动修改。
 * 重新生成：bunx vultro codegen
 */

/* vultro-codegen: components */

import * as __component_0_schema from "../../components/counter/convex/schema";
import * as __component_1_module_0 from "../../components/counter/convex/counter";
import * as __component_1_schema from "../../components/counter/components/notes/convex/schema";
import * as __component_2_module_0 from "../../components/counter/components/notes/convex/notes";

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
};
