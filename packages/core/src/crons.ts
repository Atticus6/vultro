import type { SqlExecutor } from "./sql.ts";

/**
 * ============================================================================
 * Cron 任务（convex/crons.ts）
 * ============================================================================
 *
 * Convex 用 `convex/crons.ts` 的 `cronJobs()` 声明周期任务。这里把
 * `Crons` 对象里的声明同步到 `_vultro_crons` 表，并由平台的
 * `SchedulerDriver`（Cloudflare: DO alarm，Bun / Node: setTimeout）到点执行。
 *
 * 支持的 schedule 与官方一致：
 * - `interval`：每 N 秒 / 分钟 / 小时；
 * - `hourly` / `daily` / `weekly` / `monthly`（UTC）；
 * - 5 段 cron 表达式（分 时 日 月 周）。
 *
 * 实现取舍：
 * - 下一次执行时间在写入时计算并持久化，alarm 只做「到点执行 + 重算」；
 * - 修改代码后重新部署会 upsert 同名 cron，并删除已删除的条目；
 * - cron 表达式使用逐分钟扫描（最多一年），足够覆盖常见表达式，避免引入
 *   第三方 cron 解析器。
 */

export type CronSchedule =
  | { type: "interval"; seconds?: number; minutes?: number; hours?: number }
  | { type: "hourly"; minuteUTC?: number }
  | { type: "daily"; hourUTC: number; minuteUTC?: number }
  | { type: "weekly"; dayOfWeek: string; hourUTC: number; minuteUTC?: number }
  | { type: "monthly"; day: number; hourUTC: number; minuteUTC?: number }
  | { type: "cron"; cron: string };

export interface CronSpec {
  name: string;
  path: string;
  args: Record<string, unknown>;
  schedule: CronSchedule;
}

export interface CronJob {
  name: string;
  path: string;
  args: Record<string, unknown>;
  schedule: CronSchedule;
  nextRun: number;
  lastRun?: number;
  lastError?: string;
}

interface CronRow {
  name: string;
  path: string;
  args_json: string;
  schedule_json: string;
  next_run: number;
  last_run: number | null;
  last_error: string | null;
}

function rowToCron(row: CronRow): CronJob {
  let args: Record<string, unknown> = {};
  let schedule: CronSchedule = { type: "interval", seconds: 60 };
  try {
    const parsed = JSON.parse(row.args_json) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    // 损坏的数据保持空参数，dashboard 仍能展示任务本身。
  }
  try {
    schedule = JSON.parse(row.schedule_json) as CronSchedule;
  } catch {
    // 同上。
  }
  return {
    name: row.name,
    path: row.path,
    args,
    schedule,
    nextRun: Number(row.next_run),
    ...(row.last_run !== null ? { lastRun: Number(row.last_run) } : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
  };
}

/** Cron 任务持久化与下一次执行时间计算。 */
export interface CronStore {
  /**
   * 同步 `crons.ts` 声明。
   *
   * `now` 只在测试 / 迁移时显式传入；生产使用当前时间。
   */
  sync(specs: CronSpec[], now?: number): void;
  list(): CronJob[];
  listDue(now: number, limit?: number): CronJob[];
  finish(job: CronJob, now?: number, error?: string): number;
  nextRun(): number | null;
  /** 异步后端（D1）从数据库恢复记录；同步实现没有这个方法。 */
  load?(): Promise<void>;
  /** 异步后端把排队写入刷到数据库；同步实现没有这个方法。 */
  flush?(): Promise<void>;
}

/** 同步 SQLite 的 `CronStore` 实现（DO SQLite / 本地 SQLite）。 */
export class CronService implements CronStore {
  private readonly namespace: string;

  constructor(
    private readonly sql: SqlExecutor,
    namespace = "",
  ) {
    this.namespace = namespace;
    this.initialize();
  }

  private initialize(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_crons (
        name TEXT PRIMARY KEY,
        path TEXT NOT NULL,
        args_json TEXT NOT NULL,
        schedule_json TEXT NOT NULL,
        next_run REAL NOT NULL,
        last_run REAL,
        last_error TEXT,
        namespace TEXT NOT NULL DEFAULT ''
      )
    `);
    const columns = this.sql.exec<{ name: string }>(`PRAGMA table_info(_vultro_crons)`);
    if (!columns.some((column) => column.name === "namespace")) {
      this.sql.exec(
        `ALTER TABLE _vultro_crons ADD COLUMN namespace TEXT NOT NULL DEFAULT ''`,
      );
    }
    this.sql.exec(`
      CREATE INDEX IF NOT EXISTS _vultro_crons_next_ns
      ON _vultro_crons (namespace, next_run)
    `);
  }

  /**
   * 同步 crons.ts 里的声明。
   *
   * 同名但 schedule / 函数 / 参数变化时重新计算 next_run；代码里删掉的
   * cron 会从表里删除，避免旧任务继续执行。
   */
  sync(specs: CronSpec[], now = Date.now()): void {
    const names = new Set(specs.map((spec) => spec.name));
    const existing = this.list();

    for (const spec of specs) {
      const argsJson = JSON.stringify(spec.args ?? {});
      const scheduleJson = JSON.stringify(spec.schedule);
      const previous = existing.find((cron) => cron.name === spec.name);
      if (
        previous &&
        previous.path === spec.path &&
        JSON.stringify(previous.args) === argsJson &&
        JSON.stringify(previous.schedule) === scheduleJson
      ) {
        continue;
      }
      const nextRun = computeNextRun(spec.schedule, now);
      this.sql.exec(
        `INSERT INTO _vultro_crons
         (name, path, args_json, schedule_json, next_run, last_run, last_error, namespace)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           path = excluded.path,
           args_json = excluded.args_json,
           schedule_json = excluded.schedule_json,
           next_run = excluded.next_run,
           last_error = NULL`,
        spec.name,
        spec.path,
        argsJson,
        scheduleJson,
        nextRun,
        previous?.lastRun ?? null,
        null,
        this.namespace,
      );
    }

    for (const cron of existing) {
      if (!names.has(cron.name)) {
        this.sql.exec(
          `DELETE FROM _vultro_crons WHERE name = ? AND namespace = ?`,
          cron.name,
          this.namespace,
        );
      }
    }
  }

  list(): CronJob[] {
    const rows = this.sql.exec<CronRow>(
      `SELECT * FROM _vultro_crons WHERE namespace = ? ORDER BY next_run, name`,
      this.namespace,
    );
    return rows.map(rowToCron);
  }

  listDue(now: number, limit = 10): CronJob[] {
    const rows = this.sql.exec<CronRow>(
      `SELECT * FROM _vultro_crons
       WHERE next_run <= ? AND namespace = ?
       ORDER BY next_run, name
       LIMIT ?`,
      now,
      this.namespace,
      Math.max(1, Math.min(limit, 100)),
    );
    return rows.map(rowToCron);
  }

  /** 记录执行结果并计算下一次执行时间。 */
  finish(job: CronJob, now = Date.now(), error?: string): number {
    const nextRun = computeNextRun(job.schedule, Math.max(now, job.nextRun + 1));
    this.sql.exec(
      `UPDATE _vultro_crons
       SET last_run = ?, last_error = ?, next_run = ?
       WHERE name = ? AND namespace = ?`,
      now,
      error ?? null,
      nextRun,
      job.name,
      this.namespace,
    );
    return nextRun;
  }

  nextRun(): number | null {
    const rows = this.sql.exec<{ next_run: number }>(
      `SELECT next_run FROM _vultro_crons WHERE namespace = ? ORDER BY next_run LIMIT 1`,
      this.namespace,
    );
    return rows[0] ? Number(rows[0].next_run) : null;
  }
}

/**
 * 计算下一次执行时间。
 *
 * 所有 named schedule 都按 UTC 计算，与 Convex 文档一致。
 */
export function computeNextRun(schedule: CronSchedule, from: number): number {
  // 由调用方传入「从什么时候开始算」；保持纯函数，测试可以自由指定时间。
  const base = from;

  if (schedule.type === "interval") {
    const seconds =
      schedule.seconds ??
      (schedule.minutes !== undefined
        ? schedule.minutes * 60
        : (schedule.hours ?? 0) * 3600);
    const intervalMs = Math.max(1, seconds) * 1000;
    return base + intervalMs;
  }

  if (schedule.type === "hourly") {
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const date = new Date(base);
    const candidate = Date.UTC(
      date.getUTCFullYear(),
      date.getUTCMonth(),
      date.getUTCDate(),
      date.getUTCHours(),
      minute,
    );
    return candidate > base ? candidate : candidate + 60 * 60 * 1000;
  }

  if (schedule.type === "daily") {
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const hour = clamp(schedule.hourUTC, 0, 23);
    return nextDaily(base, hour, minute);
  }

  if (schedule.type === "weekly") {
    const day = dayOfWeekNumber(schedule.dayOfWeek);
    if (day === null) throw new Error(`Invalid dayOfWeek: ${schedule.dayOfWeek}`);
    const minute = clamp(schedule.minuteUTC ?? 0, 0, 59);
    const hour = clamp(schedule.hourUTC, 0, 23);
    const date = new Date(base);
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
      if (candidate > base) return candidate;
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
    const date = new Date(base);
    for (let monthOffset = 0; monthOffset < 24; monthOffset += 1) {
      const year = date.getUTCFullYear();
      const month = date.getUTCMonth() + monthOffset;
      const candidate = Date.UTC(year, month, day, hour, minute);
      const candidateDate = new Date(candidate);
      // Date.UTC 会把 2 月 31 日滚到 3 月；只有日期完全匹配才是有效月份。
      if (candidateDate.getUTCDate() !== day) continue;
      if (candidate > base) return candidate;
    }
    throw new Error("Could not compute next monthly run");
  }

  return nextCronMatch(schedule.cron, base);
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
 * 支持星号、数字、`a-b`、步长（星号/n）、`a-b/n` 与逗号列表；周字段支持 0-7
 * （0 和 7 都表示周日）。不支持 `L` / `W` / `#` 等扩展语法。
 */
export function parseCron(expression: string): ParsedCron {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have 5 fields: ${expression}`);
  }
  const [minuteField, hourField, dayField, monthField, weekdayField] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];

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

/** 逐分钟查找下一个匹配的 cron 时间，最多扫描一年。 */
function nextCronMatch(expression: string, base: number): number {
  const cron = parseCron(expression);
  const start = Math.floor(base / 60_000) * 60_000 + 60_000;
  const limit = start + 366 * 24 * 60 * 60 * 1000;

  for (let timestamp = start; timestamp <= limit; timestamp += 60_000) {
    const date = new Date(timestamp);
    if (!cron.minutes.has(date.getUTCMinutes())) continue;
    if (!cron.hours.has(date.getUTCHours())) continue;
    if (cron.months && !cron.months.has(date.getUTCMonth() + 1)) continue;
    if (cron.days && !cron.days.has(date.getUTCDate())) continue;
    if (cron.weekdays && !cron.weekdays.has(date.getUTCDay())) continue;
    return timestamp;
  }
  throw new Error(`Cron expression never matches: ${expression}`);
}
