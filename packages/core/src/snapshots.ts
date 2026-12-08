import type { SqlExecutor } from "./sql.ts";
import type { Runtime } from "./runtime.ts";
import type { StorageSnapshotFile } from "./storage/index.ts";

/**
 * ============================================================================
 * Deployment snapshot / restore
 * ============================================================================
 *
 * A snapshot is JSON containing all current data for the entire deployment:
 *
 * - all tables in the app (including each document's original `_id` / `_creationTime`);
 * - each component's own tables;
 * - `ctx.storage` file contents (base64).
 *
 * Restore goes through real transactions + schema validation:
 * - first validates the snapshot's table names and document structure;
 * - clears the tables and restores using original IDs in a single write transaction;
 * - rolls back if any document fails validation, never leaving a half-restored state;
 * - file storage is replaced wholesale in a separate SQLite transaction.
 *
 * Snapshots themselves are stored in `_vultro_snapshots`, with the latest 20 available on
 * the History page for download / restore / delete.
 */

export interface SnapshotTable {
  name: string;
  docs: unknown[];
}

export interface DeploymentSnapshot {
  format: "vultro-snapshot";
  version: 1;
  createdAt: number;
  label?: string;
  deploymentVersion: number;
  app: { tables: SnapshotTable[] };
  components?: Record<
    string,
    { tables: SnapshotTable[]; storage?: StorageSnapshotFile[] }
  >;
  storage?: StorageSnapshotFile[];
}

export interface SnapshotSummary {
  id: string;
  label: string;
  createdAt: number;
  deploymentVersion: number;
  documentCount: number;
  fileCount: number;
  size: number;
}

export interface SnapshotRestoreResult {
  tables: number;
  documents: number;
  components: number;
  files: number;
  version: number;
}

interface SnapshotRow {
  id: string;
  label: string;
  created_at: number;
  deployment_version: number;
  document_count: number;
  file_count: number;
  size: number;
  data: string;
}

const MAX_SNAPSHOTS = 20;

function rowToSummary(row: Omit<SnapshotRow, "data">): SnapshotSummary {
  return {
    id: row.id,
    label: row.label,
    createdAt: Number(row.created_at),
    deploymentVersion: Number(row.deployment_version),
    documentCount: Number(row.document_count),
    fileCount: Number(row.file_count),
    size: Number(row.size),
  };
}

/**
 * Snapshot persistence backend.
 *
 * SQLite executes SQL directly; D1 direct mode uses an in-memory list + async writes.
 */
export interface SnapshotPersistence {
  initialize(): void;
  load?(): Promise<void>;
  flush?(): Promise<void>;
  insert(summary: SnapshotSummary, data: string): void;
  list(): SnapshotSummary[];
  getData(id: string): string | null;
  remove(id: string): boolean;
  prune(max: number): void;
}

/** Default SQLite snapshot persistence. */
export class SqlSnapshotPersistence implements SnapshotPersistence {
  constructor(private readonly sql: SqlExecutor) {}

  initialize(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS _vultro_snapshots (
        id TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at REAL NOT NULL,
        deployment_version REAL NOT NULL,
        document_count INTEGER NOT NULL,
        file_count INTEGER NOT NULL,
        size INTEGER NOT NULL,
        data TEXT NOT NULL
      )
    `);
  }

  insert(summary: SnapshotSummary, data: string): void {
    this.sql.exec(
      `INSERT INTO _vultro_snapshots
         (id, label, created_at, deployment_version, document_count, file_count, size, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      summary.id,
      summary.label,
      summary.createdAt,
      summary.deploymentVersion,
      summary.documentCount,
      summary.fileCount,
      summary.size,
      data,
    );
  }

  list(): SnapshotSummary[] {
    const rows = this.sql.exec<Omit<SnapshotRow, "data">>(
      `SELECT id, label, created_at, deployment_version, document_count, file_count, size
       FROM _vultro_snapshots ORDER BY created_at DESC, id DESC`,
    );
    return rows.map(rowToSummary);
  }

  getData(id: string): string | null {
    const rows = this.sql.exec<{ data: string }>(
      `SELECT data FROM _vultro_snapshots WHERE id = ?`,
      id,
    );
    return rows[0]?.data ?? null;
  }

  remove(id: string): boolean {
    const existing = this.sql.exec<{ id: string }>(
      `SELECT id FROM _vultro_snapshots WHERE id = ?`,
      id,
    );
    if (!existing[0]) return false;
    this.sql.exec(`DELETE FROM _vultro_snapshots WHERE id = ?`, id);
    return true;
  }

  prune(max: number): void {
    const rows = this.sql.exec<{ id: string }>(
      `SELECT id FROM _vultro_snapshots ORDER BY created_at DESC, id DESC`,
    );
    for (const row of rows.slice(max)) {
      this.sql.exec(`DELETE FROM _vultro_snapshots WHERE id = ?`, row.id);
    }
  }
}

/** Snapshot service; Runtime holds a single instance. */
export class SnapshotService {
  private readonly persistence: SnapshotPersistence;

  constructor(
    private readonly runtime: Runtime,
    sql: SqlExecutor,
    persistence?: SnapshotPersistence,
  ) {
    this.persistence = persistence ?? new SqlSnapshotPersistence(sql);
    this.persistence.initialize();
  }

  /** Loads the snapshot in D1 direct mode; no-op in SQLite mode. */
  async load(): Promise<void> {
    await this.persistence.load?.();
  }

  /** Waits for async persistence to complete. */
  async flush(): Promise<void> {
    await this.persistence.flush?.();
  }

  /** Export a snapshot of the current deployment (without persisting it). */
  async export(label = ""): Promise<DeploymentSnapshot> {
    const appTables = await this.runtime.exportTables();
    const components: Record<
      string,
      { tables: SnapshotTable[]; storage?: StorageSnapshotFile[] }
    > = {};
    const walk = async (owner: Runtime, prefix: string): Promise<void> => {
      for (const [name, component] of owner.components) {
        const path = prefix ? `${prefix}.${name}` : name;
        components[path] = {
          tables: await component.exportTables(),
          storage: component.storage.exportAll(),
        };
        await walk(component, path);
      }
    };
    await walk(this.runtime, "");
    return {
      format: "vultro-snapshot",
      version: 1,
      createdAt: Date.now(),
      ...(label ? { label } : {}),
      deploymentVersion: this.runtime.version,
      app: { tables: appTables },
      ...(Object.keys(components).length > 0 ? { components } : {}),
      storage: this.runtime.storage.exportAll(),
    };
  }

  /** Creates and persists a snapshot. */
  async create(label = ""): Promise<SnapshotSummary> {
    const snapshot = { ...(await this.export(label)), label };
    const data = JSON.stringify(snapshot);
    const id = crypto.randomUUID();
    const summary: SnapshotSummary = {
      id,
      label,
      createdAt: snapshot.createdAt,
      deploymentVersion: snapshot.deploymentVersion,
      documentCount: countDocuments(snapshot),
      fileCount: countFiles(snapshot),
      size: new TextEncoder().encode(data).byteLength,
    };
    this.persistence.insert(summary, data);
    this.persistence.prune(MAX_SNAPSHOTS);
    return summary;
  }

  list(): SnapshotSummary[] {
    return this.persistence.list();
  }

  get(id: string): DeploymentSnapshot | null {
    const data = this.persistence.getData(id);
    return data === null ? null : parseSnapshot(data);
  }

  remove(id: string): boolean {
    return this.persistence.remove(id);
  }

  /**
   * Restore a snapshot.
   *
   * When an id is passed, read from `_vultro_snapshots`; alternatively, pass a JSON
   * string or object directly, for uploading snapshots on the History page.
   */
  async restore(input: string | DeploymentSnapshot): Promise<SnapshotRestoreResult> {
    const snapshot =
      typeof input === "string"
        ? input.trim().startsWith("{")
          ? parseSnapshot(input)
          : this.requireSnapshot(input)
        : input;
    validateSnapshot(snapshot);

    // Run all preflight checks up front, so a missing component doesn't surface halfway
    // through a restore.
    for (const name of Object.keys(snapshot.components ?? {})) {
      if (!this.runtime.component(name)) {
        throw new Error(`Snapshot references unmounted component "${name}"`);
      }
    }
    for (const entry of snapshot.app.tables) {
      if (!this.runtime.schema.tables.has(entry.name)) {
        throw new Error(`Snapshot references unknown table "${entry.name}"`);
      }
    }

    const appResult = await this.runtime.restoreTables(snapshot.app.tables);
    let components = 0;
    for (const [name, componentSnapshot] of Object.entries(snapshot.components ?? {})) {
      const component = this.runtime.component(name);
      if (!component) throw new Error(`Component "${name}" is not mounted`);
      await component.restoreTables(componentSnapshot.tables);
      await component.storage.replaceAll(componentSnapshot.storage ?? []);
      components += 1;
    }

    const files = snapshot.storage ?? [];
    await this.runtime.storage.replaceAll(files);

    return {
      tables: appResult.tables,
      documents: appResult.documents,
      components,
      files: files.length,
      version: appResult.version,
    };
  }

  private requireSnapshot(id: string): DeploymentSnapshot {
    const snapshot = this.get(id);
    if (!snapshot) throw new Error(`Snapshot "${id}" not found`);
    return snapshot;
  }

  /** Raw JSON (for download). */
  raw(id: string): string | null {
    return this.persistence.getData(id);
  }
}

function countFiles(snapshot: DeploymentSnapshot): number {
  let total = snapshot.storage?.length ?? 0;
  for (const component of Object.values(snapshot.components ?? {})) {
    total += component.storage?.length ?? 0;
  }
  return total;
}

function countDocuments(snapshot: DeploymentSnapshot): number {
  let total = snapshot.app.tables.reduce((sum, table) => sum + table.docs.length, 0);
  for (const component of Object.values(snapshot.components ?? {})) {
    total += component.tables.reduce((sum, table) => sum + table.docs.length, 0);
  }
  return total;
}

function parseSnapshot(raw: string): DeploymentSnapshot {
  const parsed = JSON.parse(raw) as DeploymentSnapshot;
  validateSnapshot(parsed);
  return parsed;
}

/** Structural validation; schema-level validation is handled by `restoreTables`. */
export function validateSnapshot(value: unknown): asserts value is DeploymentSnapshot {
  if (!value || typeof value !== "object") {
    throw new Error("Snapshot must be a JSON object");
  }
  const snapshot = value as Partial<DeploymentSnapshot>;
  if (snapshot.format !== "vultro-snapshot" || snapshot.version !== 1) {
    throw new Error("Unsupported snapshot format or version");
  }
  if (!snapshot.app || !Array.isArray(snapshot.app.tables)) {
    throw new Error("Snapshot is missing app.tables");
  }
  for (const table of snapshot.app.tables) {
    if (!table || typeof table.name !== "string" || !Array.isArray(table.docs)) {
      throw new Error("Snapshot app tables must contain { name, docs }");
    }
  }
  if (snapshot.components !== undefined) {
    if (!snapshot.components || typeof snapshot.components !== "object") {
      throw new Error("Snapshot components must be an object");
    }
    for (const component of Object.values(snapshot.components)) {
      if (!component || !Array.isArray(component.tables)) {
        throw new Error("Snapshot component tables must be an array");
      }
      if (component.storage !== undefined && !Array.isArray(component.storage)) {
        throw new Error("Snapshot component storage must be an array");
      }
    }
  }
  if (snapshot.storage !== undefined && !Array.isArray(snapshot.storage)) {
    throw new Error("Snapshot storage must be an array");
  }
}
