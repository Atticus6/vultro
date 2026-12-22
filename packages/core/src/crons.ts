/**
 * ============================================================================
 * Cron 声明与下次执行时间
 * ============================================================================
 *
 * 用户在 `convex/crons.ts` 里用官方 `cronJobs()` 声明周期任务：
 *
 * ```ts
 * import { cronJobs } from "convex/server";
 * import { api } from "./_generated/api";
 *
 * const crons = cronJobs();
 * crons.interval("清理过期消息", { minutes: 5 }, api.messages.cleanup);
 * crons.daily("每日统计", { hourUTC: 2, minuteUTC: 0 }, api.stats.daily);
 * export default crons;
 * ```
 *
 * 官方 `Crons` 对象在运行时是 `{ isCrons: true, crons: { [标识]: spec } }`，
 * 其中 `spec.name` 是函数路径、`spec.args` 是 `[convexJson]`、
 * `spec.schedule` 是下面 `CronSchedule` 的形状。这里直接读取它，
 * 不依赖 `convex` 包的内部实现，也不解析源码。
 *
 * 对齐官方 Convex 的静态 cron 约束：
 * - 只读取根应用的 `convex/crons.ts`；组件没有组件级 `crons.ts`，
 *   组件里的周期任务通过 `ctx.scheduler` 或运行时 `@convex-dev/crons` 注册；
 * - 静态 cron 的目标只能是根应用注册表里的 mutation / action；
 *   要调度组件函数时，先指向根应用的 wrapper，再在 wrapper 里通过
 *   `ctx.scheduler` 传入组件函数引用（`components.foo...` 引用本身不会被
 *   `cronJobs()` 接受，读取阶段也只接受根应用函数路径字符串）。
 *
 * 时间一律按 UTC 计算（与 Convex 文档一致）。
 */

/** 支持的周期声明（与官方 `crons.*` 对齐）。 */
export type CronSchedule =
  | { type: "interval"; seconds?: number; minutes?: number; hours?: number }
  | { type: "hourly"; minuteUTC?: number }
  | { type: "daily"; hourUTC: number; minuteUTC?: number }
  | { type: "weekly"; dayOfWeek: string; hourUTC: number; minuteUTC?: number }
  | { type: "monthly"; day: number; hourUTC: number; minuteUTC?: number }
  | { type: "cron"; cron: string };

/** 从 `convex/crons.ts` 的默认导出里读出的一条声明。 */
export interface CronSpec {
  /** 用户给的唯一标识（`crons.interval("...", ...)` 的第一个参数）。 */
  identifier: string;
  /** 目标函数路径，例如 `messages:cleanup`。 */
  path: string;
  /** 已经编码成 Convex 线格式的参数对象。 */
  args: unknown;
  schedule: CronSchedule;
}

/** 读取官方 `Crons` 对象；形状不对时返回空数组。 */
export function readCronSpecs(crons: unknown): CronSpec[] {
  const value = crons as
    | {
        crons?: Record<
          string,
          { name?: unknown; args?: unknown[]; schedule?: unknown }
        >;
      }
    | undefined;
  if (!value?.crons || typeof value.crons !== "object") return [];

  const specs: CronSpec[] = [];
  for (const [identifier, definition] of Object.entries(value.crons)) {
    if (!definition || typeof definition !== "object") continue;
    if (typeof definition.name !== "string" || !definition.name) continue;
    const schedule = definition.schedule;
    if (!isCronSchedule(schedule)) continue;
    specs.push({
      identifier,
      path: definition.name,
      args: Array.isArray(definition.args) ? definition.args[0] : undefined,
      schedule,
    });
  }
  return specs;
}

function isCronSchedule(value: unknown): value is CronSchedule {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === "interval" ||
    type === "hourly" ||
    type === "daily" ||
    type === "weekly" ||
    type === "monthly" ||
    type === "cron"
  );
}

/**
 * 计算下一次执行时间。
 *
 * `from` 是「从什么时间开始算」，测试里可以任意指定；生产环境传当前时间
 * 或上一次的执行时间。
 */
export function computeNextRun(schedule: CronSchedule, from: number): number {
  if (schedule.type === "interval") {
    const seconds =
      schedule.seconds ??
      (schedule.minutes !== undefined
        ? schedule.minutes * 60
        : (schedule.hours ?? 0) * 3600);
    return from + Math.max(1, seconds) * 1000;
  }

  if (schedule.type === "hourly") {
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const date = new Date(from);
    const candidate = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      date.getUTCHours(),
      minute,
    );
    return candidate > from ? candidate : candidate + 60 * 60 * 1000;
  }

  if (schedule.type === "daily") {
    return nextDaily(
      from,
      clamp(schedule.hourUTC, 0, 23),
      clamp(schedule.minuteUTC ?? 0, 0, 59),
    );
  }

  if (schedule.type === "weekly") {
    const day = dayOfWeekNumber(schedule.dayOfWeek);
    if (day === null) {
      throw new Error(`Invalid dayOfWeek: ${schedule.dayOfWeek}`);
    }
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const hour = clamp(schedule.hourUTC, 0, 23);
    const date = new Date(from);
    date.setUTCSeconds(0, 0);
    let delta = (day - date.getUTCDay() + 7) % 7;
    if (delta === 0) {
      const candidate = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth(),
        date.getUTCDate(),
        hour,
        minute,
      );
      if (candidate > from) return candidate;
      delta = 7;
    }
    return Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate() + delta,
      hour,
      minute,
    );
  }

  if (schedule.type === "monthly") {
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const hour = clamp(schedule.hourUTC, 0, 23);
    const day = clamp(schedule.day, 1, 31);
    const date = new Date(from);
    for (let monthOffset = 0; monthOffset < 24; monthOffset += 1) {
      const candidate = Date.UTC(
        date.getUTCFullYear(),
        date.getUTCMonth() + monthOffset,
        day,
        hour,
        minute,
      );
      // Date.UTC 会把 2 月 31 日滚到 3 月；只有日期完全一致才说明该月有这个日。
      if (new Date(candidate).getUTCDate() !== day) continue;
      if (candidate > from) return candidate;
    }
    throw new Error("Could not compute next monthly run");
  }

  return nextCronMatch(schedule.cron, from);
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function nextDaily(base: number, hour: number, minute: number): number {
  const date = new Date(base);
  const candidate = Date.UTC(
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    hour,
    minute,
  );
  return candidate > base ? candidate : candidate + 24 * 60 * 60 * 1000;
}

function dayOfWeekNumber(value: string): number | null {
  const days = [
    "sunday",
    "monday",
    "tuesday",
    "wednesday",
    "thursday",
    "friday",
    "saturday",
  ];
  const index = days.indexOf(value.toLowerCase());
  return index >= 0 ? index : null;
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  days: Set<number> | null;
  months: Set<number> | null;
  weekdays: Set<number> | null;
}

/**
 * 解析 5 段 cron 表达式。
 *
 * 支持 `*`、数字、`a-b`、步长（`* / n`、`a-b/n`）与逗号列表；
 * 星期字段 0-7（0 和 7 都表示周日）。不支持 `L` / `W` / `#` 等扩展语法。
 */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields: ${expression}`);
  }
  const [minuteField, hourField, dayField, monthField, weekdayField] =
    fields as [string, string, string, string, string];

  return {
    minutes: parseField(minuteField, 0, 59),
    hours: parseField(hourField, 0, 23),
    days: dayField === "*" ? null : parseField(dayField, 1, 31),
    months: monthField === "*" ? null : parseField(monthField, 1, 12),
    weekdays:
      weekdayField === "*"
        ? null
        : new Set([...parseField(weekdayField, 0, 7)].map((day) => day % 7)),
  };
}

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const [rangePart = "", stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step: ${part}`);
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart.includes("-")) {
        const [startPart, endPart] = rangePart.split("-");
        start = Number(startPart);
        end = Number(endPart);
      } else {
        start = Number(rangePart);
        end = stepPart === undefined ? start : max;
      }
    }
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < min ||
      end > max ||
      start > end
    ) {
      throw new Error(`Invalid cron field: ${part}`);
    }
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values;
}

/** 按分钟扫描，最多找一年；足够覆盖常见表达式。 */
function nextCronMatch(expression: string, base: number): number {
  const cron = parseCron(expression);
  const start = Math.floor(base / 60_000) * 60_000 + 60_000;
  const limit = start + 366 * 24 * 60 * 60 * 1000;

  for (let timestamp = start; timestamp <= limit; timestamp += 60_000) {
    const date = new Date(timestamp);
    if (!cron.minutes.has(date.getUTCMinutes())) continue;
    if (!cron.hours.has(date.getUTCHours())) continue;
    if (cron.months && !cron.months.has(date.getUTCMonth() + 1)) continue;
    // 标准 cron：日期与星期都受限时按“或”匹配（crontab(5)），只受限一个时
    // 必须匹配该字段。此前按“与”处理会让 `0 0 1 * 1` 这类表达式漏跑。
    const dayMatches = cron.days ? cron.days.has(date.getUTCDate()) : undefined;
    const weekdayMatches = cron.weekdays
      ? cron.weekdays.has(date.getUTCDay())
      : undefined;
    if (
      dayMatches !== undefined &&
      weekdayMatches !== undefined &&
      !dayMatches &&
      !weekdayMatches
    ) {
      continue;
    }
    if (dayMatches === false && weekdayMatches === undefined) continue;
    if (weekdayMatches === false && dayMatches === undefined) continue;
    return timestamp;
  }
  throw new Error(`Cron expression never matches: ${expression}`);
}
