import { useCallback, useEffect, useState } from "react";
import { Badge } from "@vultro/ui/components/badge";
import { Button } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import type {
  CloudflareDomainConfig,
  CustomDomain,
  DashboardClient,
  ProjectSettings,
  ProjectUsageResponse,
  SessionInfo,
} from "../lib/api";
import { errorMessage } from "../lib/format";
import type { DashboardPageKey } from "../lib/embed";

interface SettingsPageProps {
  client: DashboardClient;
  session: SessionInfo | null;
  deploymentName: string;
  visiblePages: DashboardPageKey[] | undefined;
  embedded: boolean;
  onRefresh: () => void;
  onLock: () => void;
}

/** 宿主页面嵌入本应用时需要发送的凭据示例。 */
const EMBED_SNIPPET = `const iframe = document.querySelector("iframe");
const DASHBOARD_ORIGIN = "http://localhost:5174";

window.addEventListener("message", (event) => {
  if (event.origin !== DASHBOARD_ORIGIN) return;
  if (event.source !== iframe.contentWindow) return;
  if (event.data?.type !== "dashboard-credentials-request") return;
  iframe.contentWindow.postMessage(
    {
      type: "dashboard-credentials",
      adminKey: deployKey,
      deploymentUrl: "http://localhost:8787",
      deploymentName: "play",
      visiblePages: ["data", "functions", "logs"],
    },
    DASHBOARD_ORIGIN,
  );
});`;

/**
 * 「设置」页：展示连接信息与嵌入方式。
 *
 * 这里不提供修改 deployment 的能力，避免误连到其它环境；切换 deployment
 * 通过宿主页面重新 postMessage，或在登录页输入新的地址。
 */
export function SettingsPage({
  client,
  session,
  deploymentName,
  visiblePages,
  embedded,
  onRefresh,
  onLock,
}: SettingsPageProps) {
  const [project, setProject] = useState<ProjectSettings | null>(null);
  const [usage, setUsage] = useState<ProjectUsageResponse | null>(null);
  const [domains, setDomains] = useState<CustomDomain[]>([]);
  const [domainConfig, setDomainConfig] = useState<CloudflareDomainConfig | null>(null);
  const [cloudAccount, setCloudAccount] = useState<{
    configured: boolean;
    team: { name: string; source: string };
    project: { name: string; source: string };
    billing: unknown | null;
    required?: { billingUrlEnv: string; billingTokenEnv: string };
    error?: string;
  } | null>(null);
  const [cloudUsage, setCloudUsage] = useState<{
    configured: boolean;
    source: "cloudflare" | "unavailable";
    metrics?: { requests: number; errors: number; subrequests: number; periodDays: number };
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
  } | null>(null);
  const [projectName, setProjectName] = useState("");
  const [domainInput, setDomainInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [
        projectResponse,
        usageResponse,
        domainResponse,
        configResponse,
        cloud,
        account,
      ] = await Promise.all([
        client.project(),
        client.projectUsage(),
        client.domains(),
        client.domainConfig(),
        client.cloudUsage(),
        client.cloudAccount(),
      ]);
      setProject(projectResponse.project);
      setProjectName(projectResponse.project.name);
      setUsage(usageResponse);
      setDomains(domainResponse.domains);
      setDomainConfig(configResponse.config);
      setCloudUsage(cloud);
      setCloudAccount(account);
      setMessage(null);
    } catch (error) {
      setMessage(errorMessage(error));
    }
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="space-y-4">
      <Card size="sm">
        <CardHeader>
          <CardTitle>连接信息</CardTitle>
          <CardDescription>当前 dashboard 正在读取的 deployment</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-2">
          <InfoRow label="Deployment" value={deploymentName || "-"} />
          <InfoRow label="地址" value={client.deploymentUrl} mono />
          <InfoRow label="版本号" value={session?.version} />
          <InfoRow label="只读模式" value={session?.readOnly ? "是" : "否"} />
          <InfoRow label="需要 admin key" value={session?.authRequired ? "是" : "否"} />
          <InfoRow label="嵌入模式" value={embedded ? "是（iframe）" : "否（独立页面）"} />
        </CardContent>
        <CardContent className="flex flex-wrap items-center gap-2 pt-0">
          <Button variant="outline" size="sm" onClick={onRefresh}>
            重新连接
          </Button>
          <Button variant="destructive" size="sm" onClick={onLock}>
            清除 admin key
          </Button>
          <span className="text-xs text-muted-foreground">
            key 只保存在当前标签页的 sessionStorage，关闭标签页即清除。
          </span>
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>Project Settings</CardTitle>
          <CardDescription>自托管 project 元数据，保存在 deployment 的 D1 / SQLite</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-2">
          <InfoRow label="Project" value={project?.projectName} />
          <InfoRow
            label="Team"
            value={
              cloudAccount?.configured
                ? `${cloudAccount.team.name} (${cloudAccount.team.source})`
                : project?.teamName
            }
          />
          <InfoRow label="Deployment name" value={project?.name} />
          <InfoRow label="Deployment URL" value={project?.deploymentUrl ?? "-"} mono />
          <InfoRow
            label="Created"
            value={project ? new Date(project.createdAt).toLocaleString() : "-"}
          />
          <InfoRow
            label="Updated"
            value={project ? new Date(project.updatedAt).toLocaleString() : "-"}
          />
        </CardContent>
        <CardContent className="flex flex-wrap items-center gap-2 pt-0">
          <input
            className="h-8 w-64 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
            value={projectName}
            onChange={(event) => setProjectName(event.target.value)}
            placeholder="deployment name"
          />
          <Button
            variant="outline"
            size="sm"
            disabled={busy || projectName.trim() === ""}
            onClick={async () => {
              setBusy(true);
              try {
                const response = await client.updateProject({ name: projectName });
                setProject(response.project);
                setMessage("Project settings 已保存");
              } catch (error) {
                setMessage(errorMessage(error));
              } finally {
                setBusy(false);
              }
            }}
          >
            保存名称
          </Button>
          {message && <span className="text-xs text-muted-foreground">{message}</span>}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>Project Usage</CardTitle>
          <CardDescription>
            当前调用 / 读写 / 限额状态，数据来自执行日志与 usage limits
          </CardDescription>
        </CardHeader>
        <CardContent className="grid gap-3 text-sm sm:grid-cols-3">
          <InfoRow label="调用次数" value={usage?.usage.invocations ?? 0} />
          <InfoRow label="错误数" value={usage?.usage.errors ?? 0} />
          <InfoRow label="平均耗时" value={`${usage?.usage.averageDurationMs ?? 0}ms`} />
          <InfoRow label="日志行" value={usage?.usage.logLines ?? 0} />
          <InfoRow label="读文档" value={usage?.usage.databaseReadDocuments ?? 0} />
          <InfoRow label="写文档" value={usage?.usage.databaseWriteDocuments ?? 0} />
          <InfoRow
            label="Cloudflare requests"
            value={
              cloudUsage?.configured && cloudUsage.metrics
                ? `${cloudUsage.metrics.requests} / ${cloudUsage.metrics.periodDays}d`
                : "未配置"
            }
          />
          <InfoRow
            label="Cloudflare errors"
            value={cloudUsage?.metrics ? cloudUsage.metrics.errors : "–"}
          />
          <InfoRow
            label="Subrequests"
            value={cloudUsage?.metrics ? cloudUsage.metrics.subrequests : "–"}
          />
        </CardContent>
        {cloudAccount && (
          <CardContent className="pt-0 text-xs text-muted-foreground">
            Team/project source: {cloudAccount.team.source} / {cloudAccount.project.source}
            {cloudAccount.billing ? " · billing data loaded" : " · billing not configured"}
            {!cloudAccount.configured && cloudAccount.required
              ? ` · set ${cloudAccount.required.billingUrlEnv} and ${cloudAccount.required.billingTokenEnv}`
              : ""}
            {cloudAccount.error ? ` · ${cloudAccount.error}` : ""}
          </CardContent>
        )}
        {cloudUsage?.catalog && (
          <CardContent className="grid gap-2 pt-0 text-xs sm:grid-cols-3">
            {Object.entries(cloudUsage.catalog)
              .filter(([metric]) => metric !== "functionCalls")
              .map(([metric, entry]) => (
                <div key={metric} className="rounded border border-border/60 p-2">
                  <div className="font-mono">{metric}</div>
                  <div>
                    {entry.value === null
                      ? "unsupported"
                      : `${entry.value} ${entry.unit}`}{" "}
                    <span className="text-muted-foreground">({entry.source})</span>
                  </div>
                  {entry.note && (
                    <div className="text-muted-foreground">{entry.note}</div>
                  )}
                </div>
              ))}
          </CardContent>
        )}
        {cloudUsage?.unsupported && cloudUsage.unsupported.length > 0 && (
          <CardContent className="pt-0 text-xs text-muted-foreground">
            Unsupported as Cloudflare billing units:{" "}
            {cloudUsage.unsupported.map((entry) => entry.metric).join(", ")}
          </CardContent>
        )}
        {cloudUsage && !cloudUsage.configured && (
          <CardContent className="pt-0 text-xs text-muted-foreground">
            设置 {cloudUsage.required?.apiTokenEnv}、{cloudUsage.required?.accountIdEnv}、
            {cloudUsage.required?.workerNameEnv} 后可从 Cloudflare GraphQL Analytics
            拉取真实 Workers 请求量。
          </CardContent>
        )}
        <CardContent className="px-0">
          <div className="max-w-full overflow-x-auto border-y border-border/60">
            <table className="w-full min-w-[560px] border-collapse text-left text-xs">
              <thead className="bg-muted/40 text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 font-medium">Metric</th>
                  <th className="px-3 py-2 font-medium">Today</th>
                  <th className="px-3 py-2 font-medium">This month</th>
                  <th className="px-3 py-2 font-medium">Limits</th>
                </tr>
              </thead>
              <tbody>
                {Object.entries(usage?.current ?? {}).map(([metric, value]) => {
                  const metricLimits = (usage?.limits ?? []).filter(
                    (limit) => limit.metric === metric,
                  );
                  return (
                    <tr key={metric} className="border-t border-border/50">
                      <td className="px-3 py-2 font-mono">{metric}</td>
                      <td className="px-3 py-2 tabular-nums">
                        {value.usage.current_day}
                      </td>
                      <td className="px-3 py-2 tabular-nums">
                        {value.usage.current_month}
                      </td>
                      <td className="px-3 py-2">
                        {metricLimits.length === 0
                          ? "–"
                          : metricLimits
                              .map(
                                (limit) =>
                                  `${limit.limitType}:${limit.limit}/${limit.window}`,
                              )
                              .join(", ")}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>Custom Domains</CardTitle>
          <CardDescription>
            添加 TXT 校验记录；配置 Cloudflare token 后可自动验证并绑定 Workers
            Custom Domain。当前状态：{domainConfig?.configured ? "Cloudflare API 已配置" : "等待 Cloudflare API token"}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              className="h-8 w-72 rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
              value={domainInput}
              onChange={(event) => setDomainInput(event.target.value)}
              placeholder="app.example.com"
            />
            <Button
              variant="outline"
              size="sm"
              disabled={busy || domainInput.trim() === ""}
              onClick={async () => {
                setBusy(true);
                try {
                  await client.addDomain(domainInput);
                  setDomainInput("");
                  setDomains((await client.domains()).domains);
                } catch (error) {
                  setMessage(errorMessage(error));
                } finally {
                  setBusy(false);
                }
              }}
            >
              添加域名
            </Button>
          </div>
          {domains.length === 0 ? (
            <p className="text-xs text-muted-foreground">还没有自定义域名。</p>
          ) : (
            domains.map((domain) => (
              <div
                key={domain.domain}
                className="space-y-2 rounded-lg border border-border/60 px-3 py-2 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-mono">{domain.domain}</span>
                    <p className="text-xs text-muted-foreground">
                      {domain.status} · target {domain.target}
                      {domain.error ? ` · ${domain.error}` : ""}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={async () => {
                        try {
                          const response = await client.verifyDomain(domain.domain);
                          setMessage(
                            response.ok
                              ? `${domain.domain} 已验证并绑定`
                              : response.result.error ?? "验证未通过",
                          );
                          setDomains((await client.domains()).domains);
                          setDomainConfig((await client.domainConfig()).config);
                        } catch (error) {
                          setMessage(errorMessage(error));
                        }
                      }}
                    >
                      验证 / 绑定
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={async () => {
                        try {
                          await client.removeDomain(domain.domain);
                        } catch (error) {
                          setMessage(`删除域名失败：${errorMessage(error)}`);
                          return;
                        }
                        try {
                          setDomains((await client.domains()).domains);
                          setMessage("域名已删除");
                        } catch (error) {
                          setMessage(`域名已删除，但刷新列表失败：${errorMessage(error)}`);
                        }
                      }}
                    >
                      删除
                    </Button>
                  </div>
                </div>
                <div className="rounded-md bg-muted/30 px-2 py-1 font-mono text-[11px] text-muted-foreground">
                  TXT {`_vultro-verification.${domain.domain}`} ={" "}
                  {domain.verificationToken || "(missing)"}
                </div>
                {domainConfig && !domainConfig.configured && (
                  <p className="text-[11px] text-muted-foreground">
                    设置 {domainConfig.apiTokenEnv}、VULTRO_CLOUDFLARE_ACCOUNT_ID，
                    可选 VULTRO_CLOUDFLARE_ZONE_ID / VULTRO_CLOUDFLARE_WORKER_NAME 后点击验证。
                  </p>
                )}
              </div>
            ))
          )}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>页面可见性</CardTitle>
          <CardDescription>
            {visiblePages === undefined
              ? "宿主未限制页面，侧边栏展示全部入口。"
              : visiblePages.length === 0
                ? "宿主传入了空数组，侧边栏已隐藏。"
                : "宿主通过 visiblePages 限制了侧边栏入口。"}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-wrap gap-2">
          {visiblePages === undefined ? (
            <Badge variant="secondary">全部页面</Badge>
          ) : visiblePages.length === 0 ? (
            <Badge variant="outline">侧边栏隐藏</Badge>
          ) : (
            visiblePages.map((page) => (
              <Badge key={page} variant="outline">
                {page}
              </Badge>
            ))
          )}
        </CardContent>
      </Card>

      <Card size="sm">
        <CardHeader>
          <CardTitle>嵌入到宿主页面</CardTitle>
          <CardDescription>
            与 Convex 的 embedded dashboard 使用同一套 postMessage 协议：
            iframe 先发 <code className="font-mono">dashboard-credentials-request</code>，
            宿主再回复 <code className="font-mono">dashboard-credentials</code>。
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-2">
          <pre className="overflow-x-auto rounded-lg border border-border/60 bg-muted/30 p-3 font-mono text-xs">
            {EMBED_SNIPPET}
          </pre>
          <p className="text-xs text-muted-foreground">
            也可以直接用查询参数打开：
            <code className="ml-1 font-mono">
              /data?deploymentUrl={client.deploymentUrl}
            </code>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

function InfoRow({
  label,
  value,
  mono,
}: {
  label: string;
  value: string | number | undefined;
  mono?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-lg border border-border/50 px-3 py-2">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className={`truncate text-sm ${mono ? "font-mono" : ""}`}>{value ?? "-"}</span>
    </div>
  );
}
