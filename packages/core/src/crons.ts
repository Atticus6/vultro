import type { SqlExecutor } from "./sql.ts";

/**
 * ============================================================================
 * Cron jobs (convex/crons.ts)
 * ============================================================================
 *
 * Convex uses `cronJobs()` in `convex/crons.ts` to declare periodic jobs. Here we sync
 * the declarations in the `Crons` object to the `_vultro_crons` table, and the platform's
 * `SchedulerDriver` (Cloudflare: DO alarm, Bun / Node: setTimeout) executes them when
 * due.
 *
 * Supported schedules match the official ones:
 * - `interval`: every N seconds / minutes / hours;
 * - `hourly` / `daily` / `weekly` / `monthly` (UTC);
 * - 5-field cron expression (minute hour day month weekday).
 *
 * Implementation trade-offs:
 * - Next execution time is computed and persisted on write; alarm only does 'run when due
 *   + recompute';
 * - Redeploying after code changes upserts same-named cron entries and deletes removed
 *   entries;
 * - cron expressions use minute-by-minute scanning (up to one year), enough to cover
 *   common expressions, avoiding a third-party cron parser.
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
    // Corrupted data keeps empty parameters, so the dashboard can still display the task
    // itself.
  }
  try {
    schedule = JSON.parse(row.schedule_json) as CronSchedule;
  } catch {
    // Same as above.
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

/** Cron task persistence and next execution time calculation. */
export interface CronStore {
  /**
   * Sync `crons.ts` declarations.
   *
   * `now` is only passed explicitly in tests / migrations; production uses current time.
   */
  sync(specs: CronSpec[], now?: number): void;
  list(): CronJob[];
  listDue(now: number, limit?: number): CronJob[];
  finish(job: CronJob, now?: number, error?: string): number;
  nextRun(): number | null;
  /** Async backend (D1) restores records from the DB; sync backends lack this method. */
  load?(): Promise<void>;
  /** Async backend flushes queued writes to the DB; sync backends lack this method. */
  flush?(): Promise<void>;
}

/** SQLite-backed `CronStore` implementation (DO SQLite / local SQLite). */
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
   * Sync the declarations in `crons.ts`.
   *
   * Recompute `next_run` when the schedule / function / args change for the same name;
   * crons removed from the code are deleted from the table, so old jobs don't keep
   * executing.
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

  /** Records the execution result and computes the next execution time. */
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
 * Calculate the next execution time.
 *
 * All named schedules are computed in UTC, consistent with the Convex documentation.
 */
export function computeNextRun(schedule: CronSchedule, from: number): number {
  // Caller supplies 'when to start counting'; stays pure so tests can set time freely.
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
      // Date.UTC rolls Feb 31 over into March; only an exact date match means a valid
      // month.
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
 * Parse a 5-field cron expression.
 *
 * Supports asterisk, numbers, `a-b`, steps (asterisk/n), `a-b/n` and comma lists; weekday
 * field supports 0-7 (both 0 and 7 mean Sunday); extended syntax such as `L` / `W` / `#`
 * is not supported.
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

/** Find the next matching cron time minute by minute, scanning at most one year. */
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
