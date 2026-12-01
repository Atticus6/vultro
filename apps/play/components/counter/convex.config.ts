import { defineComponent } from "convex/server";
import notes from "./components/notes/convex.config";

/**
 * Counter component 的构建期定义。
 *
 * 目录约定与 Convex 组件一致：
 * - convex.config.ts 在组件根目录；
 * - 实现放在相邻的 convex/ 目录。
 */
const counter = defineComponent("counter");
// 子组件会被 CLI 递归解析并生成 `components.counter.components.notes`。
counter.use(notes);

export default counter;
