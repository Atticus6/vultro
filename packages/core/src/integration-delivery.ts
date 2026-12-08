import type { IntegrationConfig } from "./project.ts";

/**
 * The real delivery layer for Dashboard external integrations.
 *
 * Previously, Integrations only wrote config into `_vultro_project_settings` with no
 * external requests. This turns each function execution into an official log stream-style
 * event and, per provider, sends it to the matching HTTP endpoint:
 *
 * - webhook: JSON / JSONL
 * - Axiom: `/v1/datasets/{dataset}/ingest`
 * - Datadog: `http-intake.logs.*`
 * - Sentry: DSN store endpoint (errors only)
 * - PostHog Error Tracking: capture `$exception` (errors only)
 * - PostHog Logs: OTLP `/i/v1/logs`
 */

export interface IntegrationLogEvent {
  id: number;
  at: number;
  path: string;
  kind: string;
  status: string;
  durationMs: number;
  error?: string;
  args?: unknown;
  logLines: string[];
}

export type IntegrationFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const TIMEOUT_MS = 3_000;

/** Deliver execution logs to all configured providers. A single provider failure doesn't affect the others. */
export async function deliverIntegrationBatch(
  integrations: IntegrationConfig[],
  events: IntegrationLogEvent[],
  fetchImpl: IntegrationFetch,
  deploymentUrl?: string,
): Promise<void> {
  if (events.length === 0 || integrations.length === 0) return;
  const failureEvents = events.filter((event) => event.status === "error");
  const tasks: Array<Promise<void>> = [];
  for (const integration of integrations) {
    const config = integration.config ?? {};
    switch (integration.kind) {
      case "webhook": {
        const url = config.url || integration.endpoint;
        if (!url || !/^https?:\/\//.test(url)) break;
        const jsonl = config.format === "jsonl";
        tasks.push(
          postJson(
            fetchImpl,
            url,
            jsonl
              ? events
                  .map((event) => JSON.stringify(eventPayload(event, deploymentUrl)))
                  .join("\n")
              : JSON.stringify(events.map((event) => eventPayload(event, deploymentUrl))),
            jsonl ? "application/x-ndjson" : "application/json",
          ),
        );
        break;
      }
      case "axiom": {
        const apiKey = config.apiKey || integration.apiKey;
        const dataset = config.datasetName;
        if (!apiKey || !dataset) break;
        const base = (config.ingestUrl || "https://api.axiom.co").replace(/\/$/, "");
        tasks.push(
          postJson(
            fetchImpl,
            `${base}/v1/datasets/${encodeURIComponent(dataset)}/ingest`,
            JSON.stringify(
              events.map((event) => ({
                _time: new Date(event.at).toISOString(),
                ...eventPayload(event, deploymentUrl),
              })),
            ),
            "application/json",
            { Authorization: `Bearer ${apiKey}` },
          ),
        );
        break;
      }
      case "datadog": {
        const apiKey = config.ddApiKey || integration.apiKey;
        if (!apiKey) break;
        const domain =
          {
            US1: "datadoghq.com",
            US3: "us3.datadoghq.com",
            US5: "us5.datadoghq.com",
            EU: "datadoghq.eu",
            US1_FED: "ddog-gov.com",
            AP1: "ap1.datadoghq.com",
          }[config.siteLocation ?? "US1"] ?? "datadoghq.com";
        const service = config.service || "convex";
        const url = new URL(`https://http-intake.logs.${domain}/api/v2/logs`);
        url.searchParams.set("dd-api-key", apiKey);
        url.searchParams.set("service", service);
        url.searchParams.set("ddsource", "convex");
        if (config.ddTags) url.searchParams.set("ddtags", config.ddTags);
        tasks.push(
          postJson(
            fetchImpl,
            url.toString(),
            JSON.stringify(
              events.map((event) => ({
                ddsource: "convex",
                service,
                ddtags: config.ddTags || undefined,
                message: JSON.stringify(eventPayload(event, deploymentUrl)),
              })),
            ),
            "application/json",
          ),
        );
        break;
      }
      case "sentry": {
        const dsn = config.dsn || integration.endpoint;
        if (!dsn || failureEvents.length === 0) break;
        const storeUrl = sentryStoreUrl(dsn);
        if (!storeUrl) break;
        const tags = parseTags(config.tags);
        for (const event of failureEvents) {
          tasks.push(
            postJson(
              fetchImpl,
              storeUrl,
              JSON.stringify({
                event_id: crypto.randomUUID().replace(/-/g, ""),
                timestamp: new Date(event.at).toISOString(),
                platform: "javascript",
                level: "error",
                message: event.error ?? `Function ${event.path} failed`,
                tags: { ...tags, function: event.path, status: event.status },
                extra: eventPayload(event, deploymentUrl),
              }),
              "application/json",
            ),
          );
        }
        break;
      }
      case "postHogErrorTracking": {
        const token = config.apiKey || integration.apiKey;
        if (!token || failureEvents.length === 0) break;
        const host = (config.host || "https://us.i.posthog.com").replace(/\/$/, "");
        for (const event of failureEvents) {
          tasks.push(
            postJson(
              fetchImpl,
              `${host}/capture/`,
              JSON.stringify({
                api_key: token,
                event: "$exception",
                properties: {
                  distinct_id: `convex:${event.path}`,
                  $exception_message: event.error ?? "Function failed",
                  $exception_type: "ConvexError",
                  function: event.path,
                  runtime: event.kind,
                },
              }),
              "application/json",
            ),
          );
        }
        break;
      }
      case "postHogLogs": {
        const token = config.apiKey || integration.apiKey;
        if (!token) break;
        const host = (config.host || "https://us.i.posthog.com").replace(/\/$/, "");
        tasks.push(
          postJson(
            fetchImpl,
            `${host}/i/v1/logs`,
            JSON.stringify({
              resourceLogs: [
                {
                  resource: {
                    attributes: [
                      {
                        key: "service.name",
                        value: { stringValue: config.serviceName || "convex" },
                      },
                    ],
                  },
                  scopeLogs: [
                    {
                      logRecords: events.map((event) => ({
                        timeUnixNano: String(event.at * 1_000_000),
                        severityText: event.status === "error" ? "ERROR" : "INFO",
                        body: {
                          stringValue: JSON.stringify(eventPayload(event, deploymentUrl)),
                        },
                      })),
                    },
                  ],
                },
              ],
            }),
            "application/json",
            { Authorization: `Bearer ${token}` },
          ),
        );
        break;
      }
      default:
        break;
    }
  }
  await Promise.allSettled(tasks);
}

function eventPayload(event: IntegrationLogEvent, deploymentUrl?: string) {
  return {
    topic: "function_execution",
    timestamp: new Date(event.at).toISOString(),
    deployment: deploymentUrl,
    function: { path: event.path, type: event.kind },
    status: event.status,
    execution_time_ms: event.durationMs,
    error: event.error,
    arguments: event.args,
    logs: event.logLines,
  };
}

function parseTags(value: string | undefined): Record<string, string> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).map(([key, item]) => [key, String(item)]),
    );
  } catch {
    return {};
  }
}

function sentryStoreUrl(dsn: string): string | null {
  try {
    const url = new URL(dsn);
    const projectId = url.pathname.replace(/^\//, "");
    if (!url.username || !projectId) return null;
    return `${url.protocol}//${url.host}/api/${projectId}/store/?sentry_key=${encodeURIComponent(url.username)}`;
  } catch {
    return null;
  }
}

async function postJson(
  fetchImpl: IntegrationFetch,
  url: string,
  body: string,
  contentType: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": contentType, ...headers },
      body,
      signal: controller.signal,
    });
  } catch {
    // External service failures must not affect the function call itself.
  } finally {
    clearTimeout(timer);
  }
}
