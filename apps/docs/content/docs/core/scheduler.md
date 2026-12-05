---
title: 调度与 Cron
description: ctx.scheduler 的 runAfter / runAt / cancel，以及 convex/crons.ts 周期任务。
---

## 一次性任务

在 mutation 里调度未来任务：

```ts
import { internal } from "./_generated/api";

export const sendLater = mutation({
  args: { body: v.string() },
  handler: async (ctx, args) => {
    await ctx.scheduler.runAfter(60_000, internal.messages.send, args);
  },
});
```

- `runAfter(delayMs, fn, args)`：延迟执行；
- `runAt(timestamp, fn, args)`：指定时间点；
- `cancel(id)`：取消尚未执行的任务。

调度写入属于事务副作用：mutation 提交后才真正入队，回滚时不会留下任务。

## 执行方式

| 运行时     | 驱动器                                            | 持久性                 |
| ---------- | ------------------------------------------------- | ---------------------- |
| Cloudflare | `@vultro/runtime-cf` 的 DO alarm 驱动器           | DO 重启后 alarm 保留   |
| Cloud      | 同一套 `VultroDO` + DO alarm（workerd）           | DO 重启后 alarm 保留   |
| Bun        | `@vultro/runtime-bun` 的 `setTimeout` 驱动器      | 进程重启后按数据库恢复 |
| Node       | 复用 `@vultro/runtime-bun` 的 `setTimeout` 驱动器 | 进程重启后按数据库恢复 |

`@vultro/core` 只负责把任务写入 `_vultro_scheduled_jobs` / `_vultro_crons`
并计算下一次执行时间；「到点唤醒进程」由 `SchedulerDriver` 接口负责：

```ts
interface SchedulerDriver {
  start(): void | Promise<void>;
  schedule(runAt: number): void | Promise<void>;
  fire(): Promise<void>;
  dispose?(): void | Promise<void>;
}
```

运行时包根据自己的平台实现它：

- `@vultro/runtime-cf`：`createAlarmSchedulerDriver`，`storage.setAlarm()`，
  由 DO `alarm()` 调用 `fire()`；
- `@vultro/runtime-bun`：`createTimeoutSchedulerDriver`，`setTimeout()`，
  到点调用 `fire()`；Node 运行时复用同一份实现；
- 测试 / 嵌入式：不传驱动器时只手动调用 `runDueScheduledJobs()`。

`start()` 会在运行时启动时从数据库恢复下一个待执行时间，因此进程重启后
pending 任务不会丢；`schedule()` 只允许提前，不会把已经排好的更早时间推迟。

存储侧也有统一接口 `CronStore`：

- `CronService`：同步 SQLite（DO SQLite / 本地 SQLite）；
- `D1CronService`：D1 异步后端。

两者都提供 `sync` / `list` / `listDue` / `finish` / `nextRun`，异步实现额外
提供 `load` / `flush`。

到点后由 Runtime 在内部执行对应的 mutation / action。任务状态包括
`pending`、`running`、`success`、`error`、`cancelled`，官方 dashboard 的
Schedules 页可以查看与取消。

## 周期任务

`convex/crons.ts`：

```ts
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("cleanup", { minutes: 15 }, internal.maintenance.cleanup);
crons.daily("digest", { hourUTC: 9, minuteUTC: 0 }, internal.emails.digest);

export default crons;
```

支持：

- `interval`：分钟级间隔；
- `hourly` / `daily` / `weekly` / `monthly`；
- `cron("0 9 * * 1-5", ...)`：标准五段 cron 表达式。

`computeNextRun()` 会计算下一次执行时间，适配层把它接到 DO alarm 或定时器上。

## 组件命名空间

组件里的调度任务与文件、cron 一样拥有独立命名空间。任务记录会带组件路径，
官方 dashboard 可以按组件筛选；Deployment 快照会一并导出和恢复。

## 注意事项

- 任务参数必须可序列化；
- `cancel` 只能取消尚未开始的任务；
- 长任务应放在 action 里；mutation 应保持短小；
- 本地运行时重启后，已落库的 pending 任务会按 `runAt` 重新安排。
