import { SettingsCard } from "@vultro/dashboard-ui";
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
import { errorMessage, formatRelativeTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/i18n/messages";

type TFunction = (
  key: TranslationKey,
  params?: Record<string, string | number>,
) => string;

/**
 * Settings → Integrations。
 *
 * The provider list and order come from the official dashboard-common's
 * `EXC_INTEGRATIONS` / `LOG_INTEGRATIONS` / `EXPORT_INTEGRATIONS` /
 * `IMPORT_INTEGRATIONS`. S3 Export needs an extra entitlement and is hidden for local
 * deployments in the official UI, so it is not shown here either.
 *
 * Self-hosted Vultro has no external logging / error reporting backend; the form still stores the
 * official provider fields into `_vultro_project_settings`, so Configure can save and the
 * configured state survives a refresh.
 */
export const Route = createFileRoute("/settings/integrations")({
  component: IntegrationsSettings,
});

/** Topic list of the official LogTopicsSelector (same order). */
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

/** Topic descriptions of the official LogTopicsSelector (used for the ? hint). */
const LOG_TOPIC_DESCRIPTIONS: Record<(typeof LOG_TOPICS)[number], TranslationKey> = {
  function_execution: "settings.integrations.topic.function_execution",
  console: "settings.integrations.topic.console",
  audit_log: "settings.integrations.topic.audit_log",
  scheduler_stats: "settings.integrations.topic.scheduler_stats",
  scheduled_job_lag: "settings.integrations.topic.scheduled_job_lag",
  concurrency_stats: "settings.integrations.topic.concurrency_stats",
  current_storage_usage: "settings.integrations.topic.current_storage_usage",
  storage_api_bandwidth: "settings.integrations.topic.storage_api_bandwidth",
  ai_gateway_usage: "settings.integrations.topic.ai_gateway_usage",
  log_stream_egress: "settings.integrations.topic.log_stream_egress",
  s3_export_stats: "settings.integrations.topic.s3_export_stats",
  custom_audit: "settings.integrations.topic.custom_audit",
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
  /** The official Log Stream form has Cancel + Save at the bottom; error reporting only has Save. */
  hasCancel?: boolean;
};

/** Build the integration form for the current language (brand names unchanged). */
function integrationSpecs(t: TFunction): IntegrationSpec[] {
  return [
    {
      kind: "sentry",
      name: "Sentry",
      category: t("settings.integrations.category.exception"),
      description: t("settings.integrations.sentry.description"),
      logo: "/integrations/sentry-dark.png",
      fields: [
        {
          key: "dsn",
          label: t("settings.integrations.sentry.dsn.label"),
          placeholder: t("settings.integrations.sentry.dsn.placeholder"),
          required: true,
          description: (
            <>
              {t("settings.integrations.sentry.dsn.description")}{" "}
              <a
                className="underline underline-offset-2"
                href="https://docs.sentry.io/product/sentry-basics/concepts/dsn-explainer/"
                target="_blank"
                rel="noreferrer"
              >
                {t("settings.integrations.learnMore")}
              </a>
            </>
          ),
        },
        {
          key: "tags",
          label: t("settings.integrations.tags.label"),
          placeholder: t("settings.integrations.tags.placeholder"),
          description: t("settings.integrations.tags.description"),
        },
      ],
    },
    {
      kind: "postHogErrorTracking",
      name: "PostHog Error Tracking",
      category: t("settings.integrations.category.exception"),
      description: t("settings.integrations.posthogErrors.description"),
      logo: "/integrations/posthog-icon.svg",
      fields: [
        {
          key: "apiKey",
          label: t("settings.integrations.projectToken.label"),
          placeholder: t("settings.integrations.projectToken.placeholder"),
          required: true,
          description: (
            <>
              {t("settings.integrations.projectToken.descriptionBefore")}{" "}
              <a
                className="underline underline-offset-2"
                href="https://app.posthog.com/settings/project-details#variables"
                target="_blank"
                rel="noreferrer"
              >
                {t("settings.integrations.projectSettingsLink")}
              </a>
              {t("settings.integrations.projectToken.descriptionAfter")}
            </>
          ),
        },
        {
          key: "host",
          label: t("settings.integrations.host.label"),
          placeholder: t("settings.integrations.host.placeholder"),
          description: t("settings.integrations.host.description"),
        },
      ],
    },
    {
      kind: "axiom",
      name: "Axiom",
      category: t("settings.integrations.category.logStream"),
      description: t("settings.integrations.axiom.description"),
      logo: "/integrations/axiom.png",
      hasCancel: true,
      fields: [
        {
          key: "ingestUrl",
          label: t("settings.integrations.region.label"),
          type: "select",
          options: [
            {
              value: "https://api.axiom.co",
              label: t("settings.integrations.region.default"),
            },
            {
              value: "https://us-east-1.aws.edge.axiom.co",
              label: t("settings.integrations.region.usEast"),
            },
            {
              value: "https://eu-central-1.aws.edge.axiom.co",
              label: t("settings.integrations.region.euCentral"),
            },
          ],
          description: t("settings.integrations.region.description"),
        },
        {
          key: "datasetName",
          label: t("settings.integrations.dataset.label"),
          required: true,
          description: t("settings.integrations.dataset.description"),
        },
        {
          key: "apiKey",
          label: t("settings.integrations.apiKey.label"),
          type: "password",
          required: true,
          placeholder: t("settings.integrations.apiKey.placeholder"),
          description: t("settings.integrations.apiKey.axiomDescription"),
        },
        {
          key: "attributes",
          label: t("settings.integrations.attributes.label"),
          type: "attributes",
          description: t("settings.integrations.attributes.description"),
        },
        {
          key: "topics",
          label: t("settings.integrations.topics.label"),
          type: "topics",
          description: t("settings.integrations.topics.description"),
        },
      ],
    },
    {
      kind: "datadog",
      name: "Datadog",
      category: t("settings.integrations.category.logStream"),
      description: t("settings.integrations.datadog.description"),
      logo: "/integrations/dd_icon_rgb.png",
      hasCancel: true,
      fields: [
        {
          key: "siteLocation",
          label: t("settings.integrations.site.label"),
          type: "select",
          options: [
            { value: "US1", label: "US1" },
            { value: "US3", label: "US3" },
            { value: "US5", label: "US5" },
            { value: "EU", label: "EU1" },
            { value: "US1_FED", label: "US1-FED" },
            { value: "AP1", label: "AP1" },
          ],
          description: t("settings.integrations.site.description"),
        },
        {
          key: "ddApiKey",
          label: t("settings.integrations.apiKey.label"),
          type: "password",
          required: true,
          placeholder: t("settings.integrations.datadogApiKey.placeholder"),
          description: t("settings.integrations.apiKey.datadogDescription"),
        },
        {
          key: "service",
          label: t("settings.integrations.service.label"),
          description: t("settings.integrations.service.description"),
        },
        {
          key: "ddTags",
          label: t("settings.integrations.ddTags.label"),
          description: t("settings.integrations.ddTags.description"),
        },
        {
          key: "topics",
          label: t("settings.integrations.topics.label"),
          type: "topics",
          description: t("settings.integrations.topics.description"),
        },
      ],
    },
    {
      kind: "webhook",
      name: "Webhook",
      category: t("settings.integrations.category.logStream"),
      description: t("settings.integrations.webhook.description"),
      hasCancel: true,
      fields: [
        {
          key: "url",
          label: t("settings.integrations.webhook.url.label"),
          required: true,
          placeholder: t("settings.integrations.webhook.url.placeholder"),
        },
        {
          key: "format",
          label: t("settings.integrations.webhook.format.label"),
          type: "select",
          options: [
            {
              value: "jsonl",
              label: t("settings.integrations.webhook.format.jsonl"),
            },
            { value: "json", label: t("settings.integrations.webhook.format.json") },
          ],
        },
        {
          key: "topics",
          label: t("settings.integrations.topics.label"),
          type: "topics",
          description: t("settings.integrations.topics.description"),
        },
      ],
    },
    {
      kind: "postHogLogs",
      name: "PostHog Logs",
      category: t("settings.integrations.category.logStream"),
      description: t("settings.integrations.posthogLogs.description"),
      logo: "/integrations/posthog-icon.svg",
      hasCancel: true,
      fields: [
        {
          key: "apiKey",
          label: t("settings.integrations.projectToken.label"),
          placeholder: t("settings.integrations.projectToken.placeholder"),
          required: true,
          description: (
            <>
              {t("settings.integrations.projectToken.descriptionBefore")}{" "}
              <a
                className="underline underline-offset-2"
                href="https://app.posthog.com/settings/project-details#variables"
                target="_blank"
                rel="noreferrer"
              >
                {t("settings.integrations.projectSettingsLink")}
              </a>
              {t("settings.integrations.projectToken.descriptionAfter")}
            </>
          ),
        },
        {
          key: "host",
          label: t("settings.integrations.host.label"),
          placeholder: t("settings.integrations.host.placeholder"),
          description: t("settings.integrations.host.description"),
        },
        {
          key: "serviceName",
          label: t("settings.integrations.serviceName.label"),
          placeholder: t("settings.integrations.serviceName.placeholder"),
          description: t("settings.integrations.serviceName.description"),
        },
        {
          key: "topics",
          label: t("settings.integrations.topics.label"),
          type: "topics",
          description: t("settings.integrations.topics.description"),
        },
      ],
    },
    {
      kind: "fivetran",
      name: "Fivetran",
      category: t("settings.integrations.category.export"),
      logo: "/integrations/fivetran-blue.svg",
      description: "",
      fields: [],
    },
    {
      kind: "airbyte",
      name: "Airbyte",
      category: t("settings.integrations.category.import"),
      logo: "/integrations/airbyte.svg",
      description: "",
      fields: [],
    },
  ];
}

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

/** Provider console URL in the configured integrations menu. */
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

/** Topics are all selected when creating an integration (matching the official null = all topics). */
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
  const { t, locale } = useI18n();
  const integrations = integrationSpecs(t);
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
      setError(t("settings.integrations.required", { label: missing.label }));
      return;
    }
    if (values.tags?.trim()) {
      try {
        const parsed = JSON.parse(values.tags);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          throw new Error("not an object");
        }
      } catch {
        setError(t("settings.integrations.tagsInvalid"));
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
      <SettingsCard className="w-full max-w-[38rem]">
        <h3 className="text-section-title">{t("settings.integrations.title")}</h3>
        <p className="text-muted-foreground mt-2 max-w-prose text-sm">
          {t("settings.integrations.descriptionBefore")}{" "}
          <a
            className="text-primary underline-offset-4 hover:underline"
            href="https://docs.convex.dev/production/integrations/"
            target="_blank"
            rel="noreferrer"
          >
            {t("settings.integrations.learnMore")}
          </a>{" "}
          {t("settings.integrations.descriptionAfter")}
        </p>

        <div className="mt-4 flex flex-col gap-2">
          {integrations.map((integration) => {
            const existing = (configured ?? []).find(
              (entry) => entry.kind === integration.kind,
            );
            const isConfigured = existing !== undefined;
            return (
              <div
                key={integration.kind}
                className="border-border flex items-center gap-3 rounded-sm border px-4 py-3"
              >
                {integration.kind === "webhook" ? (
                  <div className="flex size-10 shrink-0 items-center justify-center rounded-sm bg-zinc-900 text-white">
                    <Webhook className="size-5" />
                  </div>
                ) : (
                  <div
                    className={`border-border size-10 shrink-0 overflow-hidden rounded-sm border ${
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
                    className="text-muted-foreground rounded-sm px-1.5 py-0 text-[11px] font-medium"
                  >
                    {integration.category}
                  </Badge>
                  {isConfigured ? (
                    <span className="text-muted-foreground flex flex-col items-end gap-0.5 text-[10px]">
                      <span
                        aria-label={t("settings.integrations.active")}
                        title={t("settings.integrations.active")}
                        className="size-1.5 rounded-full bg-emerald-500"
                      />
                      <span>
                        {t("settings.integrations.created", {
                          relative: formatRelativeTime(existing.configuredAt, locale),
                        })}
                      </span>
                    </span>
                  ) : null}
                </div>
                {integration.kind === "fivetran" ? (
                  <a
                    className="text-muted-foreground hover:text-foreground flex items-center gap-2 text-sm"
                    href="https://fivetran.com/integrations/convex"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("settings.integrations.getStarted")}
                    <ExternalLink className="size-3.5" />
                  </a>
                ) : integration.kind === "airbyte" ? (
                  <a
                    className="text-muted-foreground hover:text-foreground flex items-center gap-2 text-sm"
                    href="https://docs.airbyte.com/integrations/destinations/convex"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {t("settings.integrations.getStarted")}
                    <ExternalLink className="size-3.5" />
                  </a>
                ) : existing ? (
                  <div className="relative ml-auto">
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("settings.integrations.configureAria", {
                        name: integration.name,
                      })}
                      title={t("settings.integrations.configureAria", {
                        name: integration.name,
                      })}
                      onClick={() =>
                        setMenuKind((current) =>
                          current === integration.kind ? null : integration.kind,
                        )
                      }
                    >
                      <MoreVertical />
                    </Button>
                    {menuKind === integration.kind ? (
                      <div className="border-border bg-popover absolute top-full right-0 z-30 mt-1 flex w-40 flex-col rounded-lg border p-1 text-xs">
                        <button
                          type="button"
                          className="hover:bg-muted rounded px-2 py-1.5 text-left"
                          onClick={() => {
                            openConfigure(integration);
                            setMenuKind(null);
                          }}
                        >
                          {t("settings.integrations.configure")}
                        </button>
                        {providerUrl(existing) ? (
                          <a
                            className="hover:bg-muted rounded px-2 py-1.5 text-left"
                            href={providerUrl(existing)!}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t("settings.integrations.goTo", {
                              name: integration.name,
                            })}
                          </a>
                        ) : null}
                        <div className="bg-border my-1 h-px" />
                        <button
                          type="button"
                          className="text-destructive hover:bg-muted rounded px-2 py-1.5 text-left"
                          onClick={() => {
                            setDeleteKind(integration.kind);
                            setMenuKind(null);
                          }}
                        >
                          {t("settings.integrations.delete")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <Button
                    variant="outline"
                    size="icon-sm"
                    aria-label={t("settings.integrations.configureAria", {
                      name: integration.name,
                    })}
                    title={t("settings.integrations.configureAria", {
                      name: integration.name,
                    })}
                    onClick={() => openConfigure(integration)}
                  >
                    <Plus />
                  </Button>
                )}
              </div>
            );
          })}
        </div>
      </SettingsCard>

      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <DialogContent
          className={
            selected?.hasCancel
              ? "border-border !top-0 !right-0 !bottom-0 !left-auto !h-dvh !max-h-none !w-full !max-w-[42.5rem] !translate-x-0 !translate-y-0 flex-col gap-0 !rounded-none border-l p-0"
              : "flex max-h-[min(42rem,calc(100vh-3rem))] w-[min(36rem,calc(100vw-2rem))] flex-col gap-0 p-0 sm:max-w-[36rem]"
          }
        >
          <DialogHeader className="border-border border-b px-6 py-4">
            <DialogTitle>
              {t("settings.integrations.configureTitle", {
                name: selected?.name ?? "",
              })}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground text-xs">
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
                      <p className="text-muted-foreground text-xs">{field.description}</p>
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
                              aria-label={t("settings.integrations.attributeNameAria", {
                                index: index + 1,
                              })}
                              placeholder={t("settings.integrations.attributeName")}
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
                              aria-label={t("settings.integrations.attributeValueAria", {
                                index: index + 1,
                              })}
                              placeholder={t("settings.integrations.attributeValue")}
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
                              aria-label={t("settings.integrations.removeAttribute")}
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
                        {t("settings.integrations.addAttribute")}
                      </Button>
                    </div>
                  </>
                ) : field.type === "topics" ? (
                  <>
                    <Label>{field.label}</Label>
                    {field.description ? (
                      <p className="text-muted-foreground text-xs">{field.description}</p>
                    ) : null}
                    <div className="grid grid-cols-1 gap-x-4 gap-y-1 sm:grid-cols-2">
                      {LOG_TOPICS.map((topic) => {
                        const checked = (values.topics ?? "").split(",").includes(topic);
                        return (
                          <label
                            key={topic}
                            className="hover:bg-muted flex cursor-pointer items-center gap-2 rounded-sm p-1 text-xs"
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
                              title={t(
                                LOG_TOPIC_DESCRIPTIONS[
                                  topic as keyof typeof LOG_TOPIC_DESCRIPTIONS
                                ],
                              )}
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
                        className="border-input bg-muted h-9 rounded-sm border px-2 text-sm"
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
                      <p className="text-muted-foreground text-xs">{field.description}</p>
                    ) : null}
                  </>
                )}
              </div>
            ))}
            {error ? <p className="text-destructive text-sm">{error}</p> : null}
          </div>
          <DialogFooter className="border-border border-t px-6 py-4">
            {selected?.hasCancel ? (
              <Button variant="outline" onClick={() => setSelected(null)}>
                {t("common.cancel")}
              </Button>
            ) : null}
            <Button
              aria-label={t("common.save")}
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? t("settings.integrations.saving") : t("common.save")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={deleteKind !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteKind(null);
        }}
        title={t("settings.integrations.deleteTitle", {
          name: integrations.find((entry) => entry.kind === deleteKind)?.name ?? "",
        })}
        description={t("settings.integrations.deleteDescription")}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        agentConfirm={t("agent.confirm.deleteIntegration", {
          name: integrations.find((entry) => entry.kind === deleteKind)?.name ?? "",
        })}
        destructive
        pending={deleting}
        onConfirm={() => {
          if (deleteKind) void removeIntegration(deleteKind);
        }}
      />
    </>
  );
}
