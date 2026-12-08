import { extname } from "node:path";

/**
 * File filtering for the `convex/` directory and codegen scheduling.
 *
 * This deliberately has no Vite types: the filter rules and the "merge bursts of
 * events, run serially" scheduling can be verified with `bun:test` alone, and the
 * Vite integration only feeds watcher events in.
 */

/** Source extensions loaded as Convex modules, matching `@vultro/cli`'s scanning rules. */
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
 * Decides whether a change to a path relative to `convex/` requires a new codegen
 * run.
 *
 * The rules match the CLI when it scans `convex/`:
 * - skip `_generated/`: it is codegen's own output, and watching it would create
 *   a write file → trigger codegen → write file loop;
 * - skip `node_modules/` and hidden directories / files starting with a dot;
 * - skip declaration files and test files: they are neither Convex modules nor
 *   part of the function metadata;
 * - accept source extensions only.
 *
 * @param relativePath Path relative to `convex/`; `/` and `\` are both allowed.
 */
export function shouldTriggerCodegen(relativePath: string): boolean {
  if (relativePath.length === 0) return false;

  // The Vite watcher reports paths relative to the project root and the caller has
  // already converted them; this is a second guard against escaping `convex/`
  // (e.g. `../schema.ts`).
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

/** Callbacks the scheduler needs. */
export interface CodegenQueueOptions {
  /** Event coalescing window in milliseconds; one editor save usually produces several watcher events. */
  debounceMs: number;
  /** Actually runs one codegen; a thrown error goes to `onError`. */
  run: () => Promise<void>;
  /** Receives errors; the plugin decides whether to log or abort the build. */
  onError: (error: unknown) => void;
}

/**
 * A serializing, debounced codegen scheduler.
 *
 * Why it exists:
 * - saving one file often fires a `change` plus several `add` / `change` events,
 *   and starting a child process per event is both slow and can let an older
 *   generation overwrite a newer one;
 * - codegen runs in an async child process, so only one may run at a time; events
 *   arriving while it runs merely mark "one more round needed", which is merged
 *   into a single run once the current one finishes.
 */
export class CodegenQueue {
  private readonly options: CodegenQueueOptions;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Whether a codegen run is in progress. */
  private running = false;
  /** Whether another run was requested while one was in progress. */
  private pending = false;
  /** Whether the scheduler is disposed (the Vite dev server closed). */
  private disposed = false;
  /** Callers waiting for the scheduler to become completely idle. */
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: CodegenQueueOptions) {
    this.options = options;
  }

  /** Receives a file change event and resets the debounce timer. */
  schedule(): void {
    if (this.disposed) return;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.start();
    }, this.options.debounceMs);
  }

  /** Starts one round; if a run is already in progress it only marks `pending`. */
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
      // One failure must not stop the scheduler: after the user fixes the schema,
      // generation has to continue.
      this.options.onError(error);
    } finally {
      this.running = false;
      if (this.pending && !this.disposed) {
        this.pending = false;
        this.start();
        return;
      }
      // A `schedule()` received during the run may still be sitting on the
      // debounce timer; waking the `whenIdle()` waiters now would make callers
      // believe the scheduler is idle before the second round even starts.
      if (this.timer === undefined) this.resolveIdle();
    }
  }

  /**
   * Waits until the scheduler is idle (for tests and for "generation finished at
   * startup" scenarios).
   *
   * When only a debounce timer is armed and nothing has started yet, it still waits
   * for that round to complete before resolving.
   */
  whenIdle(): Promise<void> {
    if (!this.running && this.timer === undefined) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  /** Disposes the scheduler: cancels the not-yet-started timer and stops accepting events. */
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
