/**
 * TypeScript shapes for `_system/frontend/*` return values.
 *
 * These types describe only the fields the dashboard uses; the server may return
 * more. Keeping them minimal means new core fields do not break pages. Every parser
 * is defensive about unknown input so an old backend format cannot blank the page.
 */

/** Table schema (the decoded `active` field of `getSchemas.default`). */
export interface SchemaTable {
  tableName: string;
  /** Validator JSON (output of `validatorJson`). */
  documentType: unknown;
  indexes: Array<{
    indexDescriptor: string;
    fields: string[];
  }>;
  searchIndexes?: unknown[];
  vectorIndexes?: unknown[];
}

export interface ActiveSchema {
  schemaValidation: boolean;
  tables: SchemaTable[];
}

/** Parse the JSON string returned by `_system/frontend/getSchemas:default`. */
export function parseActiveSchema(raw: unknown): ActiveSchema | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveSchema>;
    if (!parsed || !Array.isArray(parsed.tables)) return null;
    return {
      schemaValidation: parsed.schemaValidation !== false,
      tables: parsed.tables.filter(
        (table): table is SchemaTable =>
          typeof table?.tableName === "string" && Array.isArray(table.indexes),
      ),
    };
  } catch {
    return null;
  }
}

/** Extract field names from validator JSON for table columns and filters. */
export function fieldsOfValidator(validator: unknown): string[] {
  if (!validator || typeof validator !== "object") return [];
  const shape = validator as {
    type?: string;
    value?: unknown;
    fields?: unknown;
  };
  // `getSchemas` uses the lowercase validatorJson shape: { type: "object", value: { name: {...} } }.
  if (
    shape.type === "object" &&
    shape.value &&
    typeof shape.value === "object" &&
    !Array.isArray(shape.value)
  ) {
    return Object.keys(shape.value as Record<string, unknown>);
  }
  // `/api/shapes2` uses the official Shape: { type: "Object", fields: [{ fieldName, ... }] }.
  const fields = Array.isArray(shape.fields)
    ? shape.fields
    : shape.value &&
        typeof shape.value === "object" &&
        Array.isArray((shape.value as { fields?: unknown }).fields)
      ? ((shape.value as { fields: unknown[] }).fields ?? [])
      : [];
  return fields
    .map((field) => {
      if (!field || typeof field !== "object") return null;
      const entry = field as { fieldName?: unknown; name?: unknown };
      return typeof entry.fieldName === "string"
        ? entry.fieldName
        : typeof entry.name === "string"
          ? entry.name
          : null;
    })
    .filter((name): name is string => name !== null);
}

/** One document (system UDFs return a JSON object). */
export type DocumentValue = Record<string, unknown> & {
  _id: string;
  _creationTime: number;
};

/** One page of `paginatedTableDocuments`. */
export interface PaginatedDocs {
  page: DocumentValue[];
  isDone: boolean;
  continueCursor: string;
}

/** One function inside `modules:listForAllComponents`. */
export interface ModuleFunction {
  name: string;
  udfType: "Query" | "Mutation" | "Action" | string;
  visibility: { kind: "public" | "internal" | string };
}

/** One module inside `modules:listForAllComponents`. */
export interface ModuleInfo {
  functions: ModuleFunction[];
  sourcePackageId?: string;
  cronSpecs?: unknown[];
}

/** Modules owned by one component (`null` means the app itself). */
export interface ComponentModules {
  /** Component path such as `counter`; `null` means the app. */
  component: string | null;
  modules: Array<{ fileName: string; module: ModuleInfo }>;
}

/** Defensively parse the tuple array from `listForAllComponents`. */
export function parseComponentModules(raw: unknown): ComponentModules[] {
  if (!Array.isArray(raw)) return [];
  const result: ComponentModules[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [component, modules] = entry as [unknown, unknown];
    if (typeof component !== "string" && component !== null) continue;
    if (!Array.isArray(modules)) continue;
    const parsedModules: ComponentModules["modules"] = [];
    for (const moduleEntry of modules) {
      if (!Array.isArray(moduleEntry) || moduleEntry.length < 2) continue;
      const [fileName, info] = moduleEntry as [unknown, unknown];
      if (typeof fileName !== "string" || !info || typeof info !== "object") {
        continue;
      }
      const candidate = info as Partial<ModuleInfo>;
      if (!Array.isArray(candidate.functions)) continue;
      parsedModules.push({
        fileName,
        module: {
          functions: candidate.functions.filter(
            (fn): fn is ModuleFunction =>
              typeof fn?.name === "string" && typeof fn?.udfType === "string",
          ),
          sourcePackageId: candidate.sourcePackageId,
          cronSpecs: candidate.cronSpecs,
        },
      });
    }
    result.push({ component, modules: parsedModules });
  }
  return result;
}

/** A scheduled job (`paginatedScheduledJobs`). */
export interface ScheduledJob {
  _id: string;
  _creationTime: number;
  udfPath: string;
  /** Nanoseconds. */
  nextTs: bigint | number;
  state: { type?: string };
  component?: string | null;
  /** Byte array of `JSON.stringify([args])`; used to expand args in the dashboard. */
  udfArgs?: ArrayBuffer | Uint8Array | number[] | string | null;
}

export interface PaginatedScheduledJobs {
  page: ScheduledJob[];
  isDone: boolean;
  continueCursor: string;
}

/** A cron job (`listCronJobs`). */
export interface CronJob {
  _id: string;
  name: string;
  udfPath: string;
  /** Nanoseconds; null if it has never run. */
  prevTs: bigint | number | null;
  nextTs: bigint | number;
  lastRun?: { status?: { type?: string; error?: string } } | null;
  cronSpec?: { cronSchedule?: unknown };
  /** Serialised args of the scheduled job (Convex transports them as a `[args]` byte array). */
  udfArgs?: ArrayBuffer | Uint8Array | null;
}

/** A deployment event (`paginatedDeploymentEvents`). */
export interface DeploymentEvent {
  _id: string;
  _creationTime: number;
  action: string;
  metadata: {
    table?: string | null;
    component?: string | null;
    document_ids?: string[];
  };
}

export interface PaginatedDeploymentEvents {
  page: DeploymentEvent[];
  isDone: boolean;
  continueCursor: string;
}

/** File metadata (`fileStorageV2.fileMetadata`). */
export interface StorageFile {
  _id: string;
  _creationTime: number;
  contentType?: string;
  sha256: string;
  size: number;
  url: string;
}

export interface PaginatedFiles {
  page: StorageFile[];
  isDone: boolean;
  continueCursor: string;
}

/** Component info (`components.list`). */
export interface ComponentInfo {
  path: string;
  name?: string;
  functions?: number;
  [key: string]: unknown;
}

/** Project settings (`projectSettings.default`). */
export interface ProjectSettings {
  name?: string;
  deploymentType?: string;
  deploymentUrl?: string;
  team?: { name?: string };
  project?: { name?: string };
  createdAt?: number;
  updatedAt?: number;
}

/** Convert a nanosecond timestamp to milliseconds, accepting BigInt / number / string. */
export function nanosToMillis(
  value: bigint | number | string | null | undefined,
): number {
  if (value === null || value === undefined) return 0;
  if (typeof value === "bigint") return Number(value / 1_000_000n);
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed / 1_000_000 : 0;
  }
  return value / 1_000_000;
}
