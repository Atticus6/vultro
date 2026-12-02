import { extname } from "node:path";

/**
 * `convex/` 目录的文件过滤与 codegen 调度。
 *
 * 这里刻意不依赖 Vite 类型：过滤规则与「合并连续事件、串行执行」的调度
 * 都可以单独用 `bun:test` 验证，Vite 集成只负责把 watcher 事件喂进来。
 */

/** 会被当作 Convex 模块加载的源码扩展名，与 `@vultro/cli` 的扫描规则一致。 */
const SOURCE_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
]);

/**
 * 判断一个相对 `convex/` 的路径发生变化时是否需要重新 codegen。
 *
 * 规则与 CLI 扫描 `convex/` 时保持一致：
 * - 跳过 `_generated/`：它是 codegen 自己的产物，监听它会造成写文件 →
 *   再触发 codegen 的死循环；
 * - 跳过 `node_modules/`、点开头的隐藏目录 / 文件；
 * - 跳过声明文件与测试文件：它们既不是 Convex 模块，也不参与函数元数据；
 * - 只接受源码扩展名。
 *
 * @param relativePath 相对于 `convex/` 的路径，允许使用 `/` 或 `\`。
 */
export function shouldTriggerCodegen(relativePath: string): boolean {
  if (relativePath.length === 0) return false;

  // Vite watcher 传进来的是相对项目根目录的路径，调用方已经换算过；
  // 这里再防御一次「跑到 convex/ 外面」的情况（例如 `../schema.ts`）。
  const normalized = relativePath.split("\\").join("/");
  if (normalized.startsWith("../") || normalized.startsWith("/")) return false;

  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return false;

  for (const segment of segments) {
    if (segment === "_generated" || segment === "node_modules") return false;
    if (segment.startsWith(".")) return false;
  }

  const fileName = segments[segments.length - 1]!;
  if (fileName.endsWith(".d.ts")) return false;
  if (/\.(test|spec)\.[^.]+$/.test(fileName)) return false;

  return SOURCE_EXTENSIONS.has(extname(fileName));
}

/** 调度器需要的回调。 */
export interface CodegenQueueOptions {
  /** 事件合并窗口（毫秒）；编辑器保存一次通常会产生多个 watcher 事件。 */
  debounceMs: number;
  /** 真正执行一次 codegen；抛出的错误交给 `onError`。 */
  run: () => Promise<void>;
  /** 透传错误，由插件决定打印还是中断构建。 */
  onError: (error: unknown) => void;
}

/**
 * 串行化 + 防抖的 codegen 调度器。
 *
 * 为什么需要它：
 * - 保存一个文件往往会触发 `change` 与随后的 `add` / `change` 多个事件，
 *   连续启动多个子进程既慢又可能让旧的生成结果覆盖新的；
 * - codegen 是异步子进程，同一时刻只允许一个在跑；运行期间来的事件只
 *   标记「还有一轮要跑」，等当前结束后再合并执行一次。
 */
export class CodegenQueue {
  private readonly options: CodegenQueueOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 当前是否有 codegen 在运行。 */
  private running = false;
  /** 运行期间是否又收到了需要重跑的事件。 */
  private pending = false;
  /** 调度器是否已销毁（Vite dev server 关闭时）。 */
  private disposed = false;
  /** 等待「彻底空闲」的调用方。 */
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: CodegenQueueOptions) {
    this.options = options;
  }

  /** 收到文件变化事件：重置防抖计时器。 */
  schedule(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.start();
    }, this.options.debounceMs);
  }

  /** 启动一轮执行；如果已有任务在跑则只登记 pending。 */
  private start(): void {
    if (this.disposed) return;
    if (this.running) {
      this.pending = true;
      return;
    }

    this.running = true;
    void this.execute();
  }

  private async execute(): Promise<void> {
    try {
      await this.options.run();
    } catch (error) {
      // 单次失败不应该让调度器停止工作：用户修好 schema 后仍要继续生成。
      this.options.onError(error);
    } finally {
      this.running = false;
      if (this.pending && !this.disposed) {
        this.pending = false;
        this.start();
        return;
      }
      // 运行期间收到的 `schedule()` 可能还只是挂在防抖计时器上，此时
      // 不能提前把 `whenIdle()` 的等待者唤醒，否则调用方会在第二轮
      // 生成开始前误以为已经空闲。
      if (this.timer === undefined) this.resolveIdle();
    }
  }

  /**
   * 等待调度器空闲（用于测试和需要「启动时生成完成」的场景）。
   *
   * 如果只挂着防抖计时器还没开始跑，也会等这一轮跑完再返回。
   */
  whenIdle(): Promise<void> {
    if (!this.running && this.timer === undefined) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** 关闭调度器：取消未开始的计时器，不再接受新事件。 */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.running) this.resolveIdle();
  }

  private resolveIdle(): void {
    for (const waiter of this.idleWaiters.splice(0)) waiter();
  }
}
