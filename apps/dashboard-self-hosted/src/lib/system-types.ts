/**
 * `_system/frontend/*` 返回值的 TypeScript 形状。
 *
 * 这些类型只描述 dashboard 用到的字段，服务端可能还会返回额外字段；
 * 保持「最小必要」可以让页面在核心新增字段时不受影响。所有解析函数都
 * 对未知输入做防御，避免后端返回旧格式时整个页面白屏。
 */

/** 表 schema（`getSchemas.default` 里 `active` 字段解码后的内容）。 */
export interface SchemaTable {
  tableName: string;
  /** validator JSON（`validatorJson` 的输出）。 */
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

/** 解析 `_system/frontend/getSchemas:default` 返回的 JSON 字符串。 */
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

/** 从 validator JSON 里提取字段名，供表格列和筛选器使用。 */
export function fieldsOfValidator(validator: unknown): string[] {
  if (!validator || typeof validator !== "object") return [];
  const shape = validator as {
    type?: string;
    value?: unknown;
    fields?: unknown;
  };
  // `getSchemas` 使用 validatorJson 的小写形状：{ type: "object", value: { name: {...} } }。
  if (
    shape.type === "object" &&
    shape.value &&
    typeof shape.value === "object" &&
    !Array.isArray(shape.value)
  ) {
    return Object.keys(shape.value as Record<string, unknown>);
  }
  // `/api/shapes2` 使用官方 Shape：{ type: "Object", fields: [{ fieldName, ... }] }。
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

/** 一条文档（系统 UDF 返回的是 JSON 对象）。 */
export type DocumentValue = Record<string, unknown> & {
  _id: string;
  _creationTime: number;
};

/** `paginatedTableDocuments` 的一页。 */
export interface PaginatedDocs {
  page: DocumentValue[];
  isDone: boolean;
  continueCursor: string;
}

/** `modules:listForAllComponents` 里的单个函数。 */
export interface ModuleFunction {
  name: string;
  udfType: "Query" | "Mutation" | "Action" | string;
  visibility: { kind: "public" | "internal" | string };
}

/** `modules:listForAllComponents` 里的单个模块。 */
export interface ModuleInfo {
  functions: ModuleFunction[];
  sourcePackageId?: string;
  cronSpecs?: unknown[];
}

/** 一个组件（`null` 表示应用本身）拥有的模块。 */
export interface ComponentModules {
  /** 组件路径，例如 `counter`；`null` 表示 app。 */
  component: string | null;
  modules: Array<{ fileName: string; module: ModuleInfo }>;
}

/** 防御性解析 `listForAllComponents` 的元组数组。 */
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

/** 调度中的任务（`paginatedScheduledJobs`）。 */
export interface ScheduledJob {
  _id: string;
  _creationTime: number;
  udfPath: string;
  /** 纳秒。 */
  nextTs: bigint | number;
  state: { type?: string };
  component?: string | null;
  /** `JSON.stringify([args])` 的字节数组；用于在 dashboard 展开参数。 */
  udfArgs?: ArrayBuffer | Uint8Array | number[] | string | null;
}

export interface PaginatedScheduledJobs {
  page: ScheduledJob[];
  isDone: boolean;
  continueCursor: string;
}

/** 周期任务（`listCronJobs`）。 */
export interface CronJob {
  _id: string;
  name: string;
  udfPath: string;
  /** 纳秒；未运行过时为 null。 */
  prevTs: bigint | number | null;
  nextTs: bigint | number;
  lastRun?: { status?: { type?: string; error?: string } } | null;
  cronSpec?: { cronSchedule?: unknown };
  /** 定时任务的序列化参数（Convex 用 `[args]` 字节数组传输）。 */
  udfArgs?: ArrayBuffer | Uint8Array | null;
}

/** 部署事件（`paginatedDeploymentEvents`）。 */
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

/** 文件元数据（`fileStorageV2.fileMetadata`）。 */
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

/** 组件信息（`components.list`）。 */
export interface ComponentInfo {
  path: string;
  name?: string;
  functions?: number;
  [key: string]: unknown;
}

/** 项目设置（`projectSettings.default`）。 */
export interface ProjectSettings {
  name?: string;
  deploymentType?: string;
  deploymentUrl?: string;
  team?: { name?: string };
  project?: { name?: string };
  createdAt?: number;
  updatedAt?: number;
}

/** 把纳秒时间戳转成毫秒，兼容 BigInt / number / 字符串。 */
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
