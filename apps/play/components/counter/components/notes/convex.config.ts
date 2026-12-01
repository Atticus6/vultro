import { defineComponent } from "convex/server";

/**
 * Counter 的子组件：演示 nested component（`counter.notes`）。
 *
 * 子组件拥有独立的 `notes` 表和 storage / scheduler / cron 命名空间；
 * 运行时路径由父组件的 `convex.config.ts` 自动生成。
 */
export default defineComponent("notes");
