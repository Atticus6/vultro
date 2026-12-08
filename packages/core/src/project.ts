/**
 * ============================================================================
 * Self-hosted project metadata / custom domains
 * ============================================================================
 *
 * Convex Cloud's Project Settings / Custom Domains rely on a cloud account system. For
 * self-hosting, Vultro stores equivalent capabilities in the deployment's own D1 /
 * SQLite:
 *
 * - `_vultro_project_settings`: project name, creation time, and other metadata;
 * - `_vultro_custom_domains`: custom domains, status, and creation time;
 *
 * Domain verification still requires the user to point the domain at the current Worker
 * in DNS; this layer stores the configuration and exposes readable status. It does not
 * fake Cloudflare account permissions.
 */

import type { D1DatabaseLike } from "./d1.ts";
import type { SqlExecutor } from "./sql.ts";

export interface ProjectSettings {
  name: string;
  projectName: string;
  teamName: string;
  deploymentUrl: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Deployment environment variables managed by the Dashboard (name/value). */
export interface EnvironmentVariable {
  name: string;
  value: string;
}

/** External integrations configured in the Dashboard (kind + name / endpoint / api key). */
export interface IntegrationConfig {
  kind: string;
  name: string;
  endpoint: string;
  apiKey: string;
  /** Provider-specific fields (DSN / dataset / region / topics, etc.). */
  config?: Record<string, string>;
  configuredAt: number;
}

export interface CustomDomain {
  domain: string;
  status: "pending" | "active" | "error";
  createdAt: number;
  verifiedAt?: number;
  /** Target the user must add in DNS; self-hosted uses the Worker host. */
  target: string;
  /** Random token used for TXT verification. */
  verificationToken: string;
  lastCheckedAt?: number;
  error?: string;
}

export interface CloudAccountConfig {
  teamName?: string;
  projectName?: string;
  billingUrl?: string;
  apiToken?: string;
  fetchImpl?: typeof fetch;
}

export interface CloudflareDomainConfig {
  /** Cloudflare API token; needs Zone.DNS Read and Workers Custom Domains Edit. */
  apiToken?: string;
  accountId?: string;
  zoneId?: string;
  workerName?: string;
  /** D1 database ID, used for D1 I/O metrics. */
  databaseId?: string;
  /** AI Gateway ID, used for AI Gateway metrics. */
  aiGatewayId?: string;
  /** Cloudflare API base; overridable in test / proxy environments. */
  apiBase?: string;
  /** Test injection; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

export interface DomainVerificationResult {
  ok: boolean;
  domain: CustomDomain;
  /** Without a Cloudflare token, returns the setup steps the user still has to do. */
  required?: {
    apiTokenEnv: string;
    dns: { type: "TXT"; name: string; value: string };
    target: string;
  };
  error?: string;
}

const SETTINGS_TABLE = "_vultro_project_settings";
const DOMAINS_TABLE = "_vultro_custom_domains";

export class ProjectService {
  private settings: ProjectSettings;
  private readonly domains = new Map<string, CustomDomain>();
  private environmentVariables: EnvironmentVariable[] = [];
  private integrations: IntegrationConfig[] = [];
  private pending: Promise<void> = Promise.resolve();

  constructor(
    private readonly sql: SqlExecutor,
    private readonly deploymentUrl: string | undefined,
    private readonly d1?: D1DatabaseLike,
    private readonly cloudflare: CloudflareDomainConfig = {},
    private readonly cloudAccount: CloudAccountConfig = {},
  ) {
    const now = Date.now();
    const host = deploymentUrl
      ? (() => {
          try {
            return new URL(deploymentUrl).host;
          } catch {
            return deploymentUrl;
          }
        })()
      : "self-hosted";
    this.settings = {
      name: host,
      projectName: "vultro",
      teamName: "self-hosted",
      deploymentUrl: deploymentUrl ?? null,
      createdAt: now,
      updatedAt: now,
    };
    if (!d1) this.initializeSqlite();
  }

  private settingsDdl(): string {
    return `CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`;
  }

  private domainsDdl(): string {
    return `CREATE TABLE IF NOT EXISTS ${DOMAINS_TABLE} (
      domain TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      created_at REAL NOT NULL,
      verified_at REAL,
      target TEXT NOT NULL,
      verification_token TEXT NOT NULL DEFAULT '',
      last_checked_at REAL,
      error TEXT
    )`;
  }

  private initializeSqlite(): void {
    this.sql.exec(this.settingsDdl());
    this.sql.exec(this.domainsDdl());
    const columns = this.sql.exec<{ name: string }>(
      `PRAGMA table_info(${DOMAINS_TABLE})`,
    );
    const names = new Set(columns.map((column) => column.name));
    if (!names.has("verification_token")) {
      this.sql.exec(
        `ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN verification_token TEXT NOT NULL DEFAULT ''`,
      );
    }
    if (!names.has("last_checked_at")) {
      this.sql.exec(`ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN last_checked_at REAL`);
    }
    if (!names.has("error")) {
      this.sql.exec(`ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN error TEXT`);
    }
  }

  async load(): Promise<void> {
    if (this.d1) {
      await this.d1.prepare(this.settingsDdl()).run();
      await this.d1.prepare(this.domainsDdl()).run();
      const columns = await this.d1
        .prepare(`PRAGMA table_info(${DOMAINS_TABLE})`)
        .all<{ name: string }>();
      const names = new Set((columns.results ?? []).map((column) => column.name));
      if (!names.has("verification_token")) {
        await this.d1
          .prepare(
            `ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN verification_token TEXT NOT NULL DEFAULT ''`,
          )
          .run();
      }
      if (!names.has("last_checked_at")) {
        await this.d1
          .prepare(`ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN last_checked_at REAL`)
          .run();
      }
      if (!names.has("error")) {
        await this.d1.prepare(`ALTER TABLE ${DOMAINS_TABLE} ADD COLUMN error TEXT`).run();
      }
    } else {
      this.initializeSqlite();
    }
    const settingsRows = this.d1
      ? ((
          await this.d1
            .prepare(`SELECT key, value FROM ${SETTINGS_TABLE}`)
            .all<{ key: string; value: string }>()
        ).results ?? [])
      : this.sql.exec<{ key: string; value: string }>(
          `SELECT key, value FROM ${SETTINGS_TABLE}`,
        );
    const values = new Map(settingsRows.map((row) => [row.key, row.value]));
    this.settings = {
      ...this.settings,
      name: values.get("name") ?? this.settings.name,
      projectName: values.get("projectName") ?? this.settings.projectName,
      teamName: values.get("teamName") ?? this.settings.teamName,
      createdAt: Number(values.get("createdAt") ?? this.settings.createdAt),
      updatedAt: Number(values.get("updatedAt") ?? this.settings.updatedAt),
    };
    try {
      const raw = values.get("environmentVariables");
      if (raw) {
        const parsed = JSON.parse(raw) as EnvironmentVariable[];
        if (Array.isArray(parsed)) {
          this.environmentVariables = parsed.filter(
            (entry) =>
              entry && typeof entry.name === "string" && typeof entry.value === "string",
          );
        }
      }
    } catch {
      this.environmentVariables = [];
    }
    try {
      const rawIntegrations = values.get("integrations");
      if (rawIntegrations) {
        const parsed = JSON.parse(rawIntegrations) as IntegrationConfig[];
        if (Array.isArray(parsed)) {
          this.integrations = parsed.filter(
            (entry) => entry && typeof entry.kind === "string",
          );
        }
      }
    } catch {
      this.integrations = [];
    }

    const domainRows = this.d1
      ? ((
          await this.d1.prepare(`SELECT * FROM ${DOMAINS_TABLE}`).all<{
            domain: string;
            status: string;
            created_at: number;
            verified_at: number | null;
            target: string;
            verification_token: string | null;
            last_checked_at: number | null;
            error: string | null;
          }>()
        ).results ?? [])
      : this.sql.exec<{
          domain: string;
          status: string;
          created_at: number;
          verified_at: number | null;
          target: string;
          verification_token: string | null;
          last_checked_at: number | null;
          error: string | null;
        }>(`SELECT * FROM ${DOMAINS_TABLE}`);
    this.domains.clear();
    if (settingsRows.length === 0) {
      // Persist default metadata on first startup too, so Project Settings has a real
      // record.
      await this.updateSettings({});
    }
    let backfilled = false;
    for (const row of domainRows) {
      // Domains created by older versions lack verification_token; add one at startup so
      // the TXT guidance remains usable.
      const token =
        row.verification_token && row.verification_token !== ""
          ? row.verification_token
          : crypto.randomUUID().replaceAll("-", "");
      if (token !== row.verification_token) {
        backfilled = true;
        this.enqueue([
          {
            sql: `UPDATE ${DOMAINS_TABLE} SET verification_token = ? WHERE domain = ?`,
            params: [token, row.domain],
          },
        ]);
      }
      this.domains.set(row.domain, {
        domain: row.domain,
        status:
          row.status === "active" || row.status === "error" ? row.status : "pending",
        createdAt: Number(row.created_at),
        ...(row.verified_at !== null ? { verifiedAt: Number(row.verified_at) } : {}),
        target: row.target,
        verificationToken: token,
        ...(row.last_checked_at !== null
          ? { lastCheckedAt: Number(row.last_checked_at) }
          : {}),
        ...(row.error ? { error: row.error } : {}),
      });
    }
    if (backfilled) await this.flush();
  }

  private enqueue(statements: Array<{ sql: string; params: unknown[] }>): void {
    if (this.d1) {
      this.pending = this.pending.then(async () => {
        const prepared = statements.map((statement) =>
          this.d1!.prepare(statement.sql).bind(...statement.params),
        );
        if (this.d1!.batch) await this.d1!.batch(prepared);
        else for (const statement of prepared) await statement.run();
      });
    } else {
      for (const statement of statements) {
        this.sql.exec(statement.sql, ...(statement.params as never[]));
      }
    }
  }

  async flush(): Promise<void> {
    try {
      await this.pending;
    } finally {
      this.pending = Promise.resolve();
    }
  }

  getSettings(): ProjectSettings {
    return { ...this.settings };
  }

  /** Dashboard environment variable list (sorted by name). */
  listEnvironmentVariables(): EnvironmentVariable[] {
    return [...this.environmentVariables].sort((a, b) => a.name.localeCompare(b.name));
  }

  /**
   * Save Dashboard environment variables.
   *
   * Variables are stored under the `environmentVariables` key in
   * `_vultro_project_settings`; actual runtime injection is still handled by the
   * deployment platform (wrangler vars / .dev.vars / host env).
   */
  /** Dashboard external integration configuration list. */
  listIntegrations(): IntegrationConfig[] {
    return [...this.integrations];
  }

  /** Save / overwrite a provider's configuration. */
  async setIntegration(input: {
    kind: string;
    name?: string;
    endpoint?: string;
    apiKey?: string;
    config?: Record<string, unknown>;
  }): Promise<IntegrationConfig[]> {
    const kind = String(input.kind ?? "").trim();
    if (!kind) return this.listIntegrations();
    // Persist only string fields to avoid hard-to-migrate arbitrary structured data in
    // the settings table.
    const config: Record<string, string> = {};
    for (const [key, value] of Object.entries(input.config ?? {})) {
      if (value === undefined || value === null) continue;
      config[key] = typeof value === "string" ? value : JSON.stringify(value);
    }
    const next: IntegrationConfig = {
      kind,
      name: String(input.name ?? kind),
      endpoint: String(input.endpoint ?? config.dsn ?? config.url ?? ""),
      apiKey: String(input.apiKey ?? config.apiKey ?? ""),
      config,
      configuredAt: Date.now(),
    };
    this.integrations = [
      ...this.integrations.filter((entry) => entry.kind !== kind),
      next,
    ];
    this.enqueue([
      {
        sql: `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        params: ["integrations", JSON.stringify(this.integrations)],
      },
    ]);
    await this.flush();
    return this.listIntegrations();
  }

  /** Delete a configured provider. */
  async removeIntegration(kind: string): Promise<IntegrationConfig[]> {
    const normalized = String(kind ?? "").trim();
    if (!normalized) return this.listIntegrations();
    this.integrations = this.integrations.filter((entry) => entry.kind !== normalized);
    this.enqueue([
      {
        sql: `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        params: ["integrations", JSON.stringify(this.integrations)],
      },
    ]);
    await this.flush();
    return this.listIntegrations();
  }

  async setEnvironmentVariables(
    input: EnvironmentVariable[],
  ): Promise<EnvironmentVariable[]> {
    const seen = new Set<string>();
    const next: EnvironmentVariable[] = [];
    for (const entry of input ?? []) {
      const name = String(entry?.name ?? "").trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      next.push({ name, value: String(entry?.value ?? "") });
    }
    this.environmentVariables = next;
    const now = Date.now();
    this.settings = { ...this.settings, updatedAt: now };
    this.enqueue([
      {
        sql: `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        params: ["environmentVariables", JSON.stringify(next)],
      },
    ]);
    await this.flush();
    return this.listEnvironmentVariables();
  }

  async updateSettings(input: {
    name?: string;
    projectName?: string;
    teamName?: string;
  }): Promise<ProjectSettings> {
    const now = Date.now();
    this.settings = {
      ...this.settings,
      ...(input.name?.trim() ? { name: input.name.trim() } : {}),
      ...(input.projectName?.trim() ? { projectName: input.projectName.trim() } : {}),
      ...(input.teamName?.trim() ? { teamName: input.teamName.trim() } : {}),
      updatedAt: now,
    };
    const statements = ["name", "projectName", "teamName", "createdAt", "updatedAt"].map(
      (key) => ({
        sql: `INSERT INTO ${SETTINGS_TABLE} (key, value) VALUES (?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        params: [key, String(this.settings[key as keyof ProjectSettings] ?? "")],
      }),
    );
    this.enqueue(statements);
    await this.flush();
    return this.getSettings();
  }

  listDomains(): CustomDomain[] {
    return [...this.domains.values()].sort((a, b) => b.createdAt - a.createdAt);
  }

  async addDomain(domain: string): Promise<CustomDomain> {
    const normalized = domain
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/\/.*$/, "");
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(normalized)) {
      throw new Error(`Invalid custom domain "${domain}"`);
    }
    if (this.domains.has(normalized)) return this.domains.get(normalized)!;
    const record: CustomDomain = {
      domain: normalized,
      status: "pending",
      createdAt: Date.now(),
      target: this.deploymentUrl ?? "your-worker.workers.dev",
      verificationToken: crypto.randomUUID().replaceAll("-", ""),
    };
    this.domains.set(normalized, record);
    this.enqueue([
      {
        sql: `INSERT INTO ${DOMAINS_TABLE}
              (domain, status, created_at, verified_at, target, verification_token)
              VALUES (?, ?, ?, ?, ?, ?)`,
        params: [
          record.domain,
          record.status,
          record.createdAt,
          null,
          record.target,
          record.verificationToken,
        ],
      },
    ]);
    await this.flush();
    return record;
  }

  /** Fetch real Workers request metrics via Cloudflare GraphQL Analytics. */
  async fetchCloudUsage(): Promise<{
    configured: boolean;
    source: "cloudflare" | "unavailable";
    metrics?: {
      requests: number;
      errors: number;
      subrequests: number;
      periodDays: number;
    };
    catalog?: Record<
      string,
      {
        value: number | null;
        unit: string;
        source: "cloudflare" | "unsupported";
        reason?: string;
        note?: string;
      }
    >;
    unsupported?: Array<{ metric: string; reason: string }>;
    required?: { apiTokenEnv: string; accountIdEnv: string; workerNameEnv: string };
    error?: string;
  }> {
    const required = {
      apiTokenEnv: "VULTRO_CLOUDFLARE_API_TOKEN",
      accountIdEnv: "VULTRO_CLOUDFLARE_ACCOUNT_ID",
      workerNameEnv: "VULTRO_CLOUDFLARE_WORKER_NAME",
    };
    const baseUnsupported = [
      {
        metric: "queryMutationComputeGbHours",
        reason:
          "No Cloudflare billing unit; local execution estimate is shown in the usage table",
      },
      {
        metric: "actionComputeConvexGbHours",
        reason:
          "No Cloudflare billing unit; local action estimate is shown in the usage table",
      },
      {
        metric: "actionComputeNodeJsGbHours",
        reason:
          "Node.js/Convex action split is not observable in Workers; total action estimate is local",
      },
      {
        metric: "actionComputeCpuGbHours",
        reason:
          "CPU time is not exposed per deployment; action duration estimate is used locally",
      },
      {
        metric: "databaseIoGb",
        reason: "D1 database id is not configured",
      },
      {
        metric: "searchQueryGb",
        reason:
          "Search query bytes are metered locally (searchQueryGb); Cloudflare has no search billing unit",
      },
      {
        metric: "dataEgressGb",
        reason: "Cloudflare zone id is not configured",
      },
      {
        metric: "aiGatewayCostDollars",
        reason: "AI Gateway id is not configured",
      },
    ];
    const unsupported = baseUnsupported;
    if (!this.cloudflare.apiToken || !this.cloudflare.accountId) {
      return { configured: false, source: "unavailable", required, unsupported };
    }
    const workerName = this.cloudflare.workerName ?? "vultro";
    const end = new Date();
    const start = new Date(end.getTime() - 30 * 24 * 60 * 60 * 1000);
    const fetchImpl = this.cloudflare.fetchImpl ?? fetch;
    const apiBase = (
      this.cloudflare.apiBase ?? "https://api.cloudflare.com/client/v4"
    ).replace(/\/+$/, "");
    const graphql = async (query: string, variables: Record<string, unknown>) => {
      const response = await fetchImpl(`${apiBase}/graphql`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cloudflare.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ query, variables }),
      });
      const json = (await response.json()) as {
        data?: any;
        errors?: Array<{ message?: string }>;
      };
      if (!response.ok || json.errors?.length) {
        throw new Error(
          json.errors?.[0]?.message ?? `Cloudflare GraphQL failed (${response.status})`,
        );
      }
      return json;
    };
    try {
      const response = await fetchImpl(`${apiBase}/graphql`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cloudflare.apiToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          query: `query($accountTag: String!, $scriptName: String!, $start: Time!, $end: Time!) {
              viewer {
                accounts(filter: { accountTag: $accountTag }) {
                  workersInvocationsAdaptive(
                    limit: 1000
                    filter: { scriptName: $scriptName, datetime_geq: $start, datetime_leq: $end }
                  ) {
                    sum { requests errors subrequests }
                  }
                }
              }
            }`,
          variables: {
            accountTag: this.cloudflare.accountId,
            scriptName: workerName,
            start: start.toISOString(),
            end: end.toISOString(),
          },
        }),
      });
      const body = (await response.json()) as {
        data?: {
          viewer?: {
            accounts?: Array<{
              workersInvocationsAdaptive?: Array<{
                sum?: { requests?: number; errors?: number; subrequests?: number };
              }>;
            }>;
          };
        };
        errors?: Array<{ message?: string }>;
      };
      if (!response.ok || body.errors?.length) {
        throw new Error(
          body.errors?.[0]?.message ?? `Cloudflare GraphQL failed (${response.status})`,
        );
      }
      const totals = (
        body.data?.viewer?.accounts?.[0]?.workersInvocationsAdaptive ?? []
      ).reduce(
        (acc, row) => ({
          requests: acc.requests + Number(row.sum?.requests ?? 0),
          errors: acc.errors + Number(row.sum?.errors ?? 0),
          subrequests: acc.subrequests + Number(row.sum?.subrequests ?? 0),
        }),
        { requests: 0, errors: 0, subrequests: 0 },
      );

      // D1 / egress / AI Gateway require their own account resource IDs; when
      // unconfigured, mark them unsupported rather than passing estimates off as real
      // billing.
      const extraErrors: Array<{ metric: string; reason: string }> = [];
      let d1Rows: number | null = null;
      if (this.cloudflare.databaseId) {
        try {
          const d1Body = await graphql(
            `
              query (
                $accountTag: String!
                $databaseId: String!
                $start: Date!
                $end: Date!
              ) {
                viewer {
                  accounts(filter: { accountTag: $accountTag }) {
                    d1AnalyticsAdaptiveGroups(
                      limit: 1000
                      filter: {
                        databaseId: $databaseId
                        date_geq: $start
                        date_leq: $end
                      }
                    ) {
                      sum {
                        rowsRead
                        rowsWritten
                      }
                    }
                  }
                }
              }
            `,
            {
              accountTag: this.cloudflare.accountId,
              databaseId: this.cloudflare.databaseId,
              start: start.toISOString().slice(0, 10),
              end: end.toISOString().slice(0, 10),
            },
          );
          const groups =
            d1Body.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups ?? [];
          d1Rows = (groups as any[]).reduce(
            (sum: number, row: any) =>
              sum + Number(row.sum?.rowsRead ?? 0) + Number(row.sum?.rowsWritten ?? 0),
            0,
          );
        } catch (error) {
          extraErrors.push({
            metric: "databaseIoGb",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      let egressBytes: number | null = null;
      if (this.cloudflare.zoneId) {
        try {
          const egressBody = await graphql(
            `
              query ($zoneTag: String!, $start: Time!, $end: Time!) {
                viewer {
                  zones(filter: { zoneTag: $zoneTag }) {
                    httpRequestsAdaptiveGroups(
                      limit: 1000
                      filter: { datetime_geq: $start, datetime_leq: $end }
                    ) {
                      sum {
                        edgeResponseBytes
                      }
                    }
                  }
                }
              }
            `,
            {
              zoneTag: this.cloudflare.zoneId,
              start: start.toISOString(),
              end: end.toISOString(),
            },
          );
          const groups =
            egressBody.data?.viewer?.zones?.[0]?.httpRequestsAdaptiveGroups ?? [];
          egressBytes = (groups as any[]).reduce(
            (sum: number, row: any) => sum + Number(row.sum?.edgeResponseBytes ?? 0),
            0,
          );
        } catch (error) {
          extraErrors.push({
            metric: "dataEgressGb",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
      let aiGatewayRequests: number | null = null;
      let aiGatewayCostDollars: number | null = null;
      if (this.cloudflare.aiGatewayId) {
        try {
          const aiBody = await graphql(
            `
              query (
                $accountTag: String!
                $gateway: String!
                $start: Time!
                $end: Time!
              ) {
                viewer {
                  accounts(filter: { accountTag: $accountTag }) {
                    aiGatewayRequestsAdaptiveGroups(
                      limit: 1000
                      filter: {
                        gateway: $gateway
                        datetime_geq: $start
                        datetime_leq: $end
                      }
                    ) {
                      count
                      sum {
                        cost
                      }
                    }
                  }
                }
              }
            `,
            {
              accountTag: this.cloudflare.accountId,
              gateway: this.cloudflare.aiGatewayId,
              start: start.toISOString(),
              end: end.toISOString(),
            },
          );
          const groups =
            aiBody.data?.viewer?.accounts?.[0]?.aiGatewayRequestsAdaptiveGroups ?? [];
          // AI Gateway request counts use `count`, not `sum.requests`; in the real
          // GraphQL schema, sum only has a cost field.
          aiGatewayRequests = (groups as any[]).reduce(
            (sum: number, row: any) => sum + Number(row.count ?? 0),
            0,
          );
          // Cloudflare's cost is a token-based estimate, but it is the real billing
          // basis returned by Cloudflare's official GraphQL, not invented by Vultro.
          aiGatewayCostDollars = (groups as any[]).reduce(
            (sum: number, row: any) => sum + Number(row.sum?.cost ?? 0),
            0,
          );
        } catch (error) {
          extraErrors.push({
            metric: "aiGatewayCostDollars",
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }

      // Remove configured, successfully fetched metrics from the unsupported list; for
      // failed metrics, include the real error reason so users can debug the token /
      // resource ID.
      const resolvedUnsupported = baseUnsupported
        .filter((entry) => {
          if (entry.metric === "databaseIoGb" && d1Rows !== null) return false;
          if (entry.metric === "dataEgressGb" && egressBytes !== null) return false;
          if (entry.metric === "aiGatewayCostDollars" && aiGatewayCostDollars !== null) {
            return false;
          }
          return true;
        })
        .map((entry) => ({
          ...entry,
          reason:
            extraErrors.find((item) => item.metric === entry.metric)?.reason ??
            entry.reason,
        }));
      return {
        configured: true,
        source: "cloudflare",
        metrics: { ...totals, periodDays: 30 },
        catalog: {
          functionCalls: {
            value: totals.requests,
            unit: "requests",
            source: "cloudflare",
          },
          queryMutationComputeGbHours: {
            value: null,
            unit: "GB-hours",
            source: "unsupported",
          },
          actionComputeConvexGbHours: {
            value: null,
            unit: "GB-hours",
            source: "unsupported",
          },
          actionComputeNodeJsGbHours: {
            value: null,
            unit: "GB-hours",
            source: "unsupported",
          },
          actionComputeCpuGbHours: {
            value: null,
            unit: "GB-hours",
            source: "unsupported",
          },
          databaseIoGb:
            d1Rows === null
              ? { value: null, unit: "rows", source: "unsupported" }
              : { value: d1Rows, unit: "rows", source: "cloudflare" },
          searchQueryGb: { value: null, unit: "GB", source: "unsupported" },
          dataEgressGb:
            egressBytes === null
              ? { value: null, unit: "GB", source: "unsupported" }
              : { value: egressBytes / 1024 ** 3, unit: "GB", source: "cloudflare" },
          aiGatewayCostDollars:
            aiGatewayCostDollars === null
              ? {
                  value: null,
                  unit: "USD",
                  source: "unsupported",
                  reason: "AI Gateway id is not configured or the cost query failed",
                }
              : {
                  value: aiGatewayCostDollars,
                  unit: "USD",
                  source: "cloudflare",
                  note: "Estimated by Cloudflare from token usage",
                },
          ...(aiGatewayRequests === null
            ? {}
            : {
                aiGatewayRequests: {
                  value: aiGatewayRequests,
                  unit: "requests",
                  source: "cloudflare" as const,
                },
              }),
        },
        unsupported: resolvedUnsupported,
      };
    } catch (error) {
      return {
        configured: true,
        source: "unavailable",
        required,
        unsupported: baseUnsupported,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Cloud team / billing data.
   *
   * Convex Cloud's teams and billing belong to an account system and cannot be faked when
   * self-hosting. This supports:
   * - team/project names supplied via environment variables;
   * - after configuring `VULTRO_CLOUD_BILLING_URL` + `VULTRO_CLOUD_BILLING_TOKEN`,
   *   reading JSON from the user's own cloud billing service;
   * - when unconfigured, returning clear required guidance and local project info.
   */
  async fetchCloudAccount(): Promise<{
    configured: boolean;
    team: { name: string; source: "local" | "cloud" };
    project: { name: string; source: "local" | "cloud" };
    billing: unknown | null;
    required?: {
      billingUrlEnv: string;
      billingTokenEnv: string;
    };
    error?: string;
  }> {
    const required = {
      billingUrlEnv: "VULTRO_CLOUD_BILLING_URL",
      billingTokenEnv: "VULTRO_CLOUD_BILLING_TOKEN",
    };
    const teamName = this.cloudAccount.teamName ?? this.settings.teamName;
    const projectName = this.cloudAccount.projectName ?? this.settings.projectName;
    if (!this.cloudAccount.billingUrl) {
      return {
        configured: false,
        team: { name: teamName, source: "local" },
        project: { name: projectName, source: "local" },
        billing: null,
        required,
      };
    }
    try {
      const fetchImpl = this.cloudAccount.fetchImpl ?? fetch;
      const response = await fetchImpl(this.cloudAccount.billingUrl, {
        headers: this.cloudAccount.apiToken
          ? { authorization: `Bearer ${this.cloudAccount.apiToken}` }
          : {},
      });
      const body = (await response.json()) as unknown;
      if (!response.ok) {
        throw new Error(`Billing endpoint failed (${response.status})`);
      }
      return {
        configured: true,
        team: { name: teamName, source: "cloud" },
        project: { name: projectName, source: "cloud" },
        billing: body,
      };
    } catch (error) {
      return {
        configured: true,
        team: { name: teamName, source: "cloud" },
        project: { name: projectName, source: "cloud" },
        billing: null,
        required,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  getCloudflareConfig(): Record<string, unknown> {
    return {
      configured: Boolean(this.cloudflare.apiToken),
      accountId: this.cloudflare.accountId ?? null,
      zoneId: this.cloudflare.zoneId ?? null,
      workerName: this.cloudflare.workerName ?? null,
      apiTokenEnv: "VULTRO_CLOUDFLARE_API_TOKEN",
    };
  }

  /** TXT verification name; the user must add this TXT record in DNS. */
  verificationName(domain: string): string {
    return `_vultro-verification.${domain}`;
  }

  /**
   * Verify and bind a custom domain.
   *
   * With a Cloudflare token:
   * 1. Check whether the `_vultro-verification.<domain>` TXT record matches;
   * 2. Call the Workers Custom Domains API to bind the domain;
   * 3. On success, set status to active.
   *
   * Without a token, return pending + full setup steps; never fake active.
   */
  async verifyDomain(domain: string): Promise<DomainVerificationResult> {
    const normalized = domain.trim().toLowerCase();
    const record = this.domains.get(normalized);
    if (!record) throw new Error(`Custom domain "${domain}" was not found`);
    const required = {
      apiTokenEnv: "VULTRO_CLOUDFLARE_API_TOKEN",
      dns: {
        type: "TXT" as const,
        name: this.verificationName(normalized),
        value: record.verificationToken,
      },
      target: record.target,
    };
    if (!this.cloudflare.apiToken || !this.cloudflare.accountId) {
      return {
        ok: false,
        domain: record,
        required,
        error:
          "Cloudflare API token/account id is not configured; add VULTRO_CLOUDFLARE_API_TOKEN and VULTRO_CLOUDFLARE_ACCOUNT_ID",
      };
    }

    const fetchImpl = this.cloudflare.fetchImpl ?? fetch;
    const apiBase = (
      this.cloudflare.apiBase ?? "https://api.cloudflare.com/client/v4"
    ).replace(/\/+$/, "");
    const headers = {
      authorization: `Bearer ${this.cloudflare.apiToken}`,
      "content-type": "application/json",
    };
    try {
      let zoneId = this.cloudflare.zoneId;
      if (!zoneId) {
        const root = normalized.split(".").slice(-2).join(".");
        const zones = await fetchImpl(
          `${apiBase}/zones?name=${encodeURIComponent(root)}`,
          { headers },
        );
        const zoneBody = (await zones.json()) as {
          success?: boolean;
          result?: Array<{ id: string }>;
        };
        zoneId = zoneBody.result?.[0]?.id;
      }
      if (!zoneId) throw new Error("Could not resolve Cloudflare zone id");

      const txt = await fetchImpl(
        `${apiBase}/zones/${zoneId}/dns_records?type=TXT&name=${encodeURIComponent(this.verificationName(normalized))}`,
        { headers },
      );
      const txtBody = (await txt.json()) as {
        success?: boolean;
        result?: Array<{ content: string }>;
      };
      const verified = (txtBody.result ?? []).some(
        (entry) => entry.content === record.verificationToken,
      );
      if (!verified) {
        const next: CustomDomain = {
          ...record,
          status: "pending",
          lastCheckedAt: Date.now(),
          error: "TXT record not found or token mismatch",
        };
        this.domains.set(normalized, next);
        await this.persistDomain(next);
        return { ok: false, domain: next, required, error: next.error };
      }

      const workerName = this.cloudflare.workerName ?? "vultro";
      const bind = await fetchImpl(
        `${apiBase}/accounts/${this.cloudflare.accountId}/workers/domains`,
        {
          method: "PUT",
          headers,
          body: JSON.stringify({
            hostname: normalized,
            zone_id: zoneId,
            service: workerName,
            environment: "production",
          }),
        },
      );
      const bindBody = (await bind.json()) as {
        success?: boolean;
        errors?: Array<{ message?: string }>;
      };
      if (!bind.ok || bindBody.success === false) {
        throw new Error(
          bindBody.errors?.[0]?.message ??
            `Workers custom domain binding failed (${bind.status})`,
        );
      }

      const active: CustomDomain = {
        ...record,
        status: "active",
        verifiedAt: Date.now(),
        lastCheckedAt: Date.now(),
        error: undefined,
      };
      this.domains.set(normalized, active);
      await this.persistDomain(active);
      return { ok: true, domain: active };
    } catch (error) {
      const next: CustomDomain = {
        ...record,
        status: "error",
        lastCheckedAt: Date.now(),
        error: error instanceof Error ? error.message : String(error),
      };
      this.domains.set(normalized, next);
      await this.persistDomain(next);
      return { ok: false, domain: next, required, error: next.error };
    }
  }

  private async persistDomain(record: CustomDomain): Promise<void> {
    this.enqueue([
      {
        sql: `UPDATE ${DOMAINS_TABLE}
              SET status = ?, verified_at = ?, last_checked_at = ?, error = ?
              WHERE domain = ?`,
        params: [
          record.status,
          record.verifiedAt ?? null,
          record.lastCheckedAt ?? null,
          record.error ?? null,
          record.domain,
        ],
      },
    ]);
    await this.flush();
  }

  async removeDomain(domain: string): Promise<boolean> {
    const normalized = domain.trim().toLowerCase();
    if (!this.domains.delete(normalized)) return false;
    this.enqueue([
      {
        sql: `DELETE FROM ${DOMAINS_TABLE} WHERE domain = ?`,
        params: [normalized],
      },
    ]);
    await this.flush();
    return true;
  }
}
