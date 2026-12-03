import { useState, type ReactNode } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { CircleHelp, ExternalLink, MoreVertical, Plus, Webhook, X } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import { Checkbox } from "@vultro/ui/components/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { Input } from "@vultro/ui/components/input";
import { Label } from "@vultro/ui/components/label";
import { useMutation } from "convex/react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useSystemQuery } from "@/lib/deployment";
import { errorMessage } from "@/lib/format";

/**
 * Settings → Integrations。
 *
 * provider 列表与顺序来自官方 dashboard-common 的
 * `EXC_INTEGRATIONS` / `LOG_INTEGRATIONS` / `EXPORT_INTEGRATIONS` /
 * `IMPORT_INTEGRATIONS`。S3 Export 需要额外 entitlement，官方本地部署
 * 同样不显示，所以这里也不展示。
 *
 * 自托管 Vultro 没有外部日志/异常上报后端；表单仍按官方 provider
 * 字段落库到 `_vultro_project_settings`，保证 Configure 流程可保存、
 * 刷新后仍能看到已配置状态。
 */
export const Route = createFileRoute("/settings/integrations")({
  component: IntegrationsSettings,
});

/** 官方 LogTopicsSelector 的 topic 列表（顺序保持一致）。 */
const LOG_TOPICS = [
  "function_execution",
  "console",
  "audit_log",
  "scheduler_stats",
  "scheduled_job_lag",
  "concurrency_stats",
  "current_storage_usage",
  "storage_api_bandwidth",
  "ai_gateway_usage",
  "log_stream_egress",
  "s3_export_stats",
  "custom_audit",
] as const;

/** 官方 LogTopicsSelector 的 topic 说明（用于 ? 提示）。 */
const LOG_TOPIC_DESCRIPTIONS: Record<(typeof LOG_TOPICS)[number], string> = {
  function_execution: "Emitted whenever a function runs.",
  console: "Reports console.* logs produced by your functions.",
  audit_log: "Reports deployment changes such as deploys and env var edits.",
  scheduler_stats: "Periodic statistics from the scheduled function executor.",
  scheduled_job_lag: "Lag of the oldest overdue scheduled job.",
  concurrency_stats: "Per-minute function concurrency statistics.",
  current_storage_usage: "Periodic snapshots of storage usage.",
  storage_api_bandwidth: "Bytes served directly from the storage HTTP API.",
  ai_gateway_usage: "AI Gateway inference cost, token usage, and attribution.",
  log_stream_egress: "Bytes sent by any log stream to its destination.",
  s3_export_stats: "S3 export status and lag.",
  custom_audit: "Custom audit events emitted via log.audit().",
};

type Field = {
  key: string;
  label: string;
  type?: "text" | "password" | "select" | "topics" | "attributes";
  placeholder?: string;
  description?: ReactNode;
  required?: boolean;
  options?: Array<{ value: string; label: string }>;
};

type IntegrationSpec = {
  kind: string;
  name: string;
  category: string;
  description: string;
  logo?: string;
  fields: Field[];
  /** 官方 Log Stream 表单底部有 Cancel + Save；异常上报只有 Save。 */
  hasCancel?: boolean;
};

const INTEGRATIONS: IntegrationSpec[] = [
  {
    kind: "sentry",
    name: "Sentry",
    category: "Exception Reporting",
    description:
      "Configure your Convex deployment to route function execution exceptions to Sentry for visibility.",
    logo: "/integrations/sentry-dark.png",
    fields: [
      {
        key: "dsn",
        label: "Sentry Data Source Name (DSN)",
        placeholder: "https://xxxx@xxxx.ingest.sentry.io/xxxx",
        required: true,
        description: (
          <>
            Sentry Data Source Name (DSN) to route exceptions to.{" "}
            <a
              className="underline underline-offset-2"
              href="https://docs.sentry.io/product/sentry-basics/concepts/dsn-explainer/"
              target="_blank"
              rel="noreferrer"
            >
              Learn more
            </a>
          </>
        ),
      },
      {
        key: "tags",
        label: "Tags",
        placeholder: '{"key": "value"}',
        description: "Tags to add to all events routed to Sentry. Use JSON format.",
      },
    ],
  },
  {
    kind: "postHogErrorTracking",
    name: "PostHog Error Tracking",
    category: "Exception Reporting",
    description:
      "Configure your Convex deployment to route function execution exceptions to PostHog Error Tracking for visibility and analysis.",
    logo: "/integrations/posthog-icon.svg",
    fields: [
      {
        key: "apiKey",
        label: "Project Token",
        placeholder: "phc_...",
        required: true,
        description: (
          <>
            Your PostHog project token. Found in PostHog under{" "}
            <a
              className="underline underline-offset-2"
              href="https://app.posthog.com/settings/project-details#variables"
              target="_blank"
              rel="noreferrer"
            >
              Settings &gt; Project &gt; General
            </a>
            .
          </>
        ),
      },
      {
        key: "host",
        label: "Host (optional)",
        placeholder: "https://us.i.posthog.com",
        description:
          "PostHog host URL (the endpoint path is added automatically). Defaults to US Cloud. Use https://eu.i.posthog.com for EU Cloud, or your self-hosted URL.",
      },
    ],
  },
  {
    kind: "axiom",
    name: "Axiom",
    category: "Log Stream",
    description:
      "Configure your Convex deployment to route logs to Axiom to persist your logs and enable custom log queries and dashboards.",
    logo: "/integrations/axiom.png",
    hasCancel: true,
    fields: [
      {
        key: "ingestUrl",
        label: "Region",
        type: "select",
        options: [
          { value: "https://api.axiom.co", label: "Default" },
          {
            value: "https://us-east-1.aws.edge.axiom.co",
            label: "US East 1 (AWS)",
          },
          {
            value: "https://eu-central-1.aws.edge.axiom.co",
            label: "EU Central 1 (AWS)",
          },
        ],
        description:
          "Select the region where your Axiom organization is located. This will determine the URL used to send events to Axiom.",
      },
      {
        key: "datasetName",
        label: "Dataset Name",
        required: true,
        description:
          "Name of the dataset in your Axiom organization. This needs to be an existing dataset, or the configuration will fail.",
      },
      {
        key: "apiKey",
        label: "API Key",
        type: "password",
        required: true,
        placeholder: "xxxx-xxxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx",
        description: "API key is used to authenticate with Axiom.",
      },
      {
        key: "attributes",
        label: "Attributes",
        type: "attributes",
        description:
          "Optional list of attributes. These are extra fields and values sent to Axiom in each log event.",
      },
      {
        key: "topics",
        label: "Topics",
        type: "topics",
        description: "Choose which event topics are sent to this log stream.",
      },
    ],
  },
  {
    kind: "datadog",
    name: "Datadog",
    category: "Log Stream",
    description:
      "Configure your Convex deployment to route logs to Datadog to persist your logs and enable custom log queries and dashboards.",
    logo: "/integrations/dd_icon_rgb.png",
    hasCancel: true,
    fields: [
      {
        key: "siteLocation",
        label: "Site Location",
        type: "select",
        options: [
          { value: "US1", label: "US1" },
          { value: "US3", label: "US3" },
          { value: "US5", label: "US5" },
          { value: "EU", label: "EU1" },
          { value: "US1_FED", label: "US1-FED" },
          { value: "AP1", label: "AP1" },
        ],
        description:
          "Location of your Datadog deployment. This determines the intake URL used to send events.",
      },
      {
        key: "ddApiKey",
        label: "API Key",
        type: "password",
        required: true,
        placeholder: "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        description: "API key is used to authenticate with Datadog.",
      },
      {
        key: "service",
        label: "Service",
        description: "Service name used as a special tag in Datadog.",
      },
      {
        key: "ddTags",
        label: "Tags",
        description:
          "Optional comma-separated list of tags. These are sent to Datadog in each log event via the ddtags field.",
      },
      {
        key: "topics",
        label: "Topics",
        type: "topics",
        description: "Choose which event topics are sent to this log stream.",
      },
    ],
  },
  {
    kind: "webhook",
    name: "Webhook",
    category: "Log Stream",
    description: "Configure your Convex deployment to send JSON logs via POST requests.",
    hasCancel: true,
    fields: [
      {
        key: "url",
        label: "URL",
        required: true,
        placeholder: "Enter a URL to send logs to",
      },
      {
        key: "format",
        label: "Format",
        type: "select",
        options: [
          { value: "jsonl", label: "JSONL (one object per line of request)" },
          { value: "json", label: "JSON (one array per request)" },
        ],
      },
      {
        key: "topics",
        label: "Topics",
        type: "topics",
        description: "Choose which event topics are sent to this log stream.",
      },
    ],
  },
  {
    kind: "postHogLogs",
    name: "PostHog Logs",
    category: "Log Stream",
    description:
      "Configure your Convex deployment to stream function logs to PostHog for querying and analysis.",
    logo: "/integrations/posthog-icon.svg",
    hasCancel: true,
    fields: [
      {
        key: "apiKey",
        label: "Project Token",
        placeholder: "phc_...",
        required: true,
        description: (
          <>
            Your PostHog project token. Found in PostHog under{" "}
            <a
              className="underline underline-offset-2"
              href="https://app.posthog.com/settings/project-details#variables"
              target="_blank"
              rel="noreferrer"
            >
              Settings &gt; Project &gt; General
            </a>
            .
          </>
        ),
      },
      {
        key: "host",
        label: "Host (optional)",
        placeholder: "https://us.i.posthog.com",
        description:
          "PostHog host URL (the endpoint path is added automatically). Defaults to US Cloud. Use https://eu.i.posthog.com for EU Cloud, or your self-hosted URL.",
      },
      {
        key: "serviceName",
        label: "Service Name (optional)",
        placeholder: "my-app",
        description:
          "OTLP service name for log attribution. Defaults to your deployment name.",
      },
      {
        key: "topics",
        label: "Topics",
        type: "topics",
        description: "Choose which event topics are sent to this log stream.",
      },
    ],
  },
  {
    kind: "fivetran",
    name: "Fivetran",
    category: "Streaming Export",
    logo: "/integrations/fivetran-blue.svg",
    description: "",
    fields: [],
  },
  {
    kind: "airbyte",
    name: "Airbyte",
    category: "Streaming Import",
    logo: "/integrations/airbyte.svg",
    description: "",
    fields: [],
  },
];

interface IntegrationConfig {
  kind: string;
  name: string;
  endpoint: string;
  apiKey: string;
  config?: Record<string, string>;
  configuredAt: number;
}

type SaveIntegration = (args: {
  kind: string;
  name?: string;
  config?: Record<string, string>;
}) => Promise<unknown>;

type DeleteIntegration = (args: { kind: string }) => Promise<unknown>;

/** 官方 “Created 3 days ago” 的英文相对时间。 */
function relativeCreated(at: number): string {
  const minutes = Math.max(1, Math.round((Date.now() - at) / 60_000));
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

/** 已配置集成菜单里的 provider 控制台地址。 */
function providerUrl(integration: IntegrationConfig): string | null {
  switch (integration.kind) {
    case "sentry":
      return "https://sentry.io";
    case "datadog":
      return "https://app.datadoghq.com";
    case "axiom":
      return "https://app.axiom.co";
    case "postHogLogs":
    case "postHogErrorTracking":
      return "https://app.posthog.com";
    case "webhook":
      return integration.config?.url || null;
    default:
      return null;
  }
}

/** 新建集成时 Topics 默认全选（与官方 null = all topics 对齐）。 */
function defaultFieldValue(field: Field): string {
  if (field.type === "topics") {
    return LOG_TOPICS.filter((topic) => topic !== "custom_audit").join(",");
  }
  if (field.type === "select") return field.options?.[0]?.value ?? "";
  if (field.type === "attributes") return "[]";
  return "";
}

function initialValues(
  spec: IntegrationSpec,
  existing: IntegrationConfig | undefined,
): Record<string, string> {
  const values: Record<string, string> = {};
  for (const field of spec.fields) {
    values[field.key] = existing?.config?.[field.key] ?? defaultFieldValue(field);
  }
  return values;
}

function IntegrationsSettings() {
  const [selected, setSelected] = useState<IntegrationSpec | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [initial, setInitial] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [menuKind, setMenuKind] = useState<string | null>(null);
  const [deleteKind, setDeleteKind] = useState<string | null>(null);
  const configured = useSystemQuery<IntegrationConfig[]>(
    "_system/frontend/dashboardIntegrations:default",
  );
  const saveIntegration = useMutation(
    "_system/frontend/dashboardIntegrations:set" as never,
  ) as unknown as SaveIntegration;
  const deleteIntegration = useMutation(
    "_system/frontend/dashboardIntegrations:delete" as never,
  ) as unknown as DeleteIntegration;

  function openConfigure(spec: IntegrationSpec) {
    const existing = (configured ?? []).find((entry) => entry.kind === spec.kind);
    const next = initialValues(spec, existing);
    setSelected(spec);
    setValues(next);
    setInitial(next);
    setError(null);
  }

  function updateValue(key: string, value: string) {
    setValues((current) => ({ ...current, [key]: value }));
  }

  async function save() {
    if (!selected) return;
    setError(null);
    const missing = selected.fields.find(
      (field) => field.required && !values[field.key]?.trim(),
    );
    if (missing) {
      setError(`${missing.label} is required`);
      return;
    }
    if (values.tags?.trim()) {
      try {
        const parsed = JSON.parse(values.tags);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
      } catch {
        setError("Tags must be a valid JSON object");
        return;
      }
    }
    setSaving(true);
    try {
      await saveIntegration({
        kind: selected.kind,
        name: selected.name,
        config: values,
      });
      setSelected(null);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSaving(false);
    }
  }

  async function removeIntegration(kind: string) {
    setDeleting(true);
    try {
      await deleteIntegration({ kind });
      setDeleteKind(null);
    } finally {
      setDeleting(false);
    }
  }

  const dirty =
    selected !== null &&
    selected.fields.some((field) => values[field.key] !== initial[field.key]);

  return (
    <>
      <section className="w-full max-w-[38rem] rounded-xl border border-border bg-card p-6">
        <h3 className="text-lg font-semibold">Integrations</h3>
        <p className="mt-2 max-w-prose text-sm text-muted-foreground">
          Integrations allow you to send logs, report exceptions, and export Convex data
          to external services.{" "}
          <a
            className="text-primary underline-offset-4 hover:underline"
            href="https://docs.convex.dev/production/integrations/"
            target="_blank"
            rel="noreferrer"
          >
            Learn more
          </a>{" "}
          about integrations.
        </p>

        <div className="mt-4 flex flex-col gap-2">
          {INTEGRATIONS.map((integration) => {
            const existing = (configured ?? []).find(
              (entry) => entry.kind === integration.kind,
            );
            const isConfigured = existing !== undefined;
            return (
              <div
                key={integration.kind}
                className="flex items-center gap-3 rounded-sm border border-border px-4 py-3"
              >
                {integration.kind === "webhook" ? (
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-sm bg-zinc-900 text-white">
                    <Webhook className="size-5" />
                  </div>
                ) : (
                  <div
                    className={`size-10 shrink-0 overflow-hidden rounded-sm border border-border ${
                      integration.kind === "fivetran"
                        ? "bg-white dark:bg-black"
                        : "bg-background"
                    }`}
                  >
                    <img
                      src={integration.logo}
                      alt={`${integration.name} logo`}
                      className="size-full object-cover"
                    />
                  </div>
                )}
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
                  <span className="truncate text-sm font-medium">{integration.name}</span>
                  <Badge
                    variant="outline"
                    className="rounded-sm px-1.5 py-0 text-[11px] font-medium text-muted-foreground"
                  >
                    {integration.category}
                  </Badge>
                  {isConfigured ? (
                    <span className="flex flex-col items-end gap-0.5 text-[10px] text-muted-foreground">
                      <span
                        aria-label="Active"
                        title="Active"
                        className="size-1.5 rounded-full bg-emerald-500"
                      />
                      <span>Created {relativeCreated(existing.configuredAt)}</span>
                    </span>
                  ) : null}
                </div>
                {integration.kind === "fivetran" ? (
                  <a
                    className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
                    href="https://fivetran.com/integrations/convex"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Get Started
                    <ExternalLink className="size-3.5" />
                  </a>
                ) : integration.kind === "airbyte" ? (
                  <a
                    className="flex items-center gap-2 text-sm text-muted-foreground hover:text-foreground"
                    href="https://docs.airbyte.com/integrations/destinations/convex"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Get Started
                    <ExternalLink className="size-3.5" />
                  </a>
                ) : existing ? (
                  <div className="relative ml-auto">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="Open table settings"
                      title="Open table settings"
                      onClick={() =>
                        setMenuKind((current) =>
                          current === integration.kind ? null : integration.kind,
                        )
                      }
                    >
                      <MoreVertical />
                    </Button>
                    {menuKind === integration.kind ? (
                      <div className="absolute top-full right-0 z-30 mt-1 flex w-40 flex-col rounded-lg border border-border bg-popover p-1 text-xs shadow-md">
                        <button
                          type="button"
                          className="rounded px-2 py-1.5 text-left hover:bg-muted"
                          onClick={() => {
                            openConfigure(integration);
                            setMenuKind(null);
                          }}
                        >
                          Configure
                        </button>
                        {providerUrl(existing) ? (
                          <a
                            className="rounded px-2 py-1.5 text-left hover:bg-muted"
                            href={providerUrl(existing)!}
                            target="_blank"
                            rel="noreferrer"
                          >
                            Go to {integration.name}
                          </a>
                        ) : null}
                        <div className="my-1 h-px bg-border" />
                        <button
                          type="button"
                          className="rounded px-2 py-1.5 text-left text-destructive hover:bg-muted"
                          onClick={() => {
                            setDeleteKind(integration.kind);
                            setMenuKind(null);
                          }}
                        >
                          Delete
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label={`Configure ${integration.name}`}
                    title={`Configure ${integration.name}`}
                    onClick={() => openConfigure(integration)}
                  >
                    <Plus />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent
          className={
            selected?.hasCancel
              ? "!top-0 !right-0 !bottom-0 !left-auto !h-dvh !max-h-none !w-full !max-w-[42.5rem] !translate-x-0 !translate-y-0 flex-col gap-0 !rounded-none border-l border-border p-0"
              : "flex max-h-[min(42rem,calc(100vh-3rem))] w-[min(36rem,calc(100vw-2rem))] flex-col gap-0 p-0 sm:max-w-[36rem]"
          }
        >
          <DialogHeader className="border-b border-border px-6 py-4">
            <DialogTitle>Configure {selected?.name}</DialogTitle>
            <DialogDescription className="text-xs text-muted-foreground">
              {selected?.description}
            </DialogDescription>
          </DialogHeader>
          <div className="thin-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-6 py-4">
            {selected?.fields.map((field) => (
              <div key={field.key} className="flex flex-col gap-1.5">
                {field.type === "attributes" ? (
                  <>
                    <Label>{field.label}</Label>
                    {field.description ? (
                      <p className="text-xs text-muted-foreground">{field.description}</p>
                    ) : null}
                    <div className="flex flex-col gap-2">
                      {(() => {
                        let attributes: Array<{ key: string; value: string }> = [];
                        try {
                          const parsed = JSON.parse(values.attributes || "[]");
                          if (Array.isArray(parsed)) attributes = parsed;
                        } catch {
                          attributes = [];
                        }
                        return attributes.map((attribute, index) => (
                          <div key={index} className="flex items-center gap-2">
                            <Input
                              aria-label={`Attribute ${index + 1} name`}
                              placeholder="Name"
                              className="h-8"
                              value={attribute.key}
                              onChange={(event) => {
                                const next = [...attributes];
                                next[index] = {
                                  ...next[index]!,
                                  key: event.target.value,
                                };
                                updateValue("attributes", JSON.stringify(next));
                              }}
                            />
                            <Input
                              aria-label={`Attribute ${index + 1} value`}
                              placeholder="Value"
                              className="h-8"
                              value={attribute.value}
                              onChange={(event) => {
                                const next = [...attributes];
                                next[index] = {
                                  ...next[index]!,
                                  value: event.target.value,
                                };
                                updateValue("attributes", JSON.stringify(next));
                              }}
                            />
                            <Button
                              variant="ghost"
                              size="icon-sm"
                              aria-label="Remove attribute"
                              onClick={() => {
                                const next = attributes.filter(
                                  (_, itemIndex) => itemIndex !== index,
                                );
                                updateValue("attributes", JSON.stringify(next));
                              }}
                            >
                              <X />
                            </Button>
                          </div>
                        ));
                      })()}
                      <Button
                        variant="outline"
                        size="sm"
                        className="self-start"
                        onClick={() => {
                          let attributes: Array<{ key: string; value: string }> = [];
                          try {
                            const parsed = JSON.parse(values.attributes || "[]");
                            if (Array.isArray(parsed)) attributes = parsed;
                          } catch {
                            attributes = [];
                          }
                          updateValue(
                            "attributes",
                            JSON.stringify([...attributes, { key: "", value: "" }]),
                          );
                        }}
                      >
                        <Plus />
                        Add attribute
                      </Button>
                    </div>
                  </>
                ) : field.type === "topics" ? (
                  <>
                    <Label>{field.label}</Label>
                    {field.description ? (
                      <p className="text-xs text-muted-foreground">{field.description}</p>
                    ) : null}
                    <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                      {LOG_TOPICS.map((topic) => {
                        const checked = (values.topics ?? "").split(",").includes(topic);
                        return (
                          <label
                            key={topic}
                            className="flex cursor-pointer items-center gap-2 rounded-sm p-1 text-xs hover:bg-muted"
                          >
                            <Checkbox
                              checked={checked}
                              onCheckedChange={(next: boolean) => {
                                const current = (values.topics ?? "")
                                  .split(",")
                                  .filter(Boolean);
                                const updated = next
                                  ? [...current, topic]
                                  : current.filter((item) => item !== topic);
                                updateValue(
                                  "topics",
                                  LOG_TOPICS.filter((item) =>
                                    updated.includes(item),
                                  ).join(","),
                                );
                              }}
                            />
                            <span className="font-mono">{topic}</span>
                            <span
                              className="text-muted-foreground"
                              title={
                                LOG_TOPIC_DESCRIPTIONS[
                                  topic as keyof typeof LOG_TOPIC_DESCRIPTIONS
                                ]
                              }
                            >
                              <CircleHelp className="size-3" />
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <>
                    <Label htmlFor={`integration-${field.key}`}>{field.label}</Label>
                    {field.type === "select" ? (
                      <select
                        id={`integration-${field.key}`}
                        className="h-9 rounded-lg border border-input bg-transparent px-2 text-sm"
                        value={values[field.key] ?? ""}
                        onChange={(event) => updateValue(field.key, event.target.value)}
                      >
                        {field.options?.map((option) => (
                          <option key={option.value} value={option.value}>
                            {option.label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <Input
                        id={`integration-${field.key}`}
                        type={field.type === "password" ? "password" : "text"}
                        value={values[field.key] ?? ""}
                        placeholder={field.placeholder}
                        onChange={(event) => updateValue(field.key, event.target.value)}
                      />
                    )}
                    {field.description ? (
                      <p className="text-xs text-muted-foreground">{field.description}</p>
                    ) : null}
                  </>
                )}
              </div>
            ))}
            {error ? <p className="text-sm text-destructive">{error}</p> : null}
          </div>
          <DialogFooter className="border-t border-border px-6 py-4">
            {selected?.hasCancel ? (
              <Button variant="outline" onClick={() => setSelected(null)}>
                Cancel
              </Button>
            ) : null}
            <Button
              aria-label="save"
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? "Saving…" : "Save"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteKind !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteKind(null);
        }}
        title={`Delete ${
          INTEGRATIONS.find((entry) => entry.kind === deleteKind)?.name ?? ""
        } Integration`}
        description="Are you sure you want to delete this integration?"
        confirmLabel="Delete"
        cancelLabel="Cancel"
        destructive
        pending={deleting}
        onConfirm={() => {
          if (deleteKind) void removeIntegration(deleteKind);
        }}
      />
    </>
  );
}
