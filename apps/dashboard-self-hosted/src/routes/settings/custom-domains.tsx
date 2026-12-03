import { createFileRoute } from "@tanstack/react-router";
import { Globe } from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@vultro/ui/components/table";
import { EmptyState } from "@/components/app-shell";
import { useSystemQuery } from "@/lib/deployment";
import { formatTimestamp } from "@/lib/format";

/**
 * Settings → Custom Domains。
 *
 * 自托管部署的自定义域名由平台层（Cloudflare Custom Domain / 反向代理）
 * 管理；Vultro 只读取 project 里登记的域名与状态，不在 dashboard 里做 DNS
 * 变更，避免把部署凭据暴露给浏览器。
 */
export const Route = createFileRoute("/settings/custom-domains")({
  component: CustomDomains,
});

interface CustomDomain {
  domain: string;
  status: string;
  createdAt: number;
  target: string;
  verificationToken?: string;
}

function CustomDomains() {
  const domains = useSystemQuery<CustomDomain[]>("_system/frontend/customDomains:list");

  if (!domains) {
    return <div className="h-24 animate-pulse rounded-xl bg-muted" />;
  }

  if (domains.length === 0) {
    return (
      <EmptyState
        icon={Globe}
        title="没有自定义域名"
        description="在部署平台（例如 Cloudflare Custom Domains）绑定域名后，这里会显示登记记录。"
      />
    );
  }

  return (
    <div className="overflow-hidden rounded-xl border border-border">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Domain</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Target</TableHead>
            <TableHead>Created</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {domains.map((domain) => (
            <TableRow key={domain.domain}>
              <TableCell className="font-mono text-xs">{domain.domain}</TableCell>
              <TableCell>
                <Badge variant={domain.status === "active" ? "secondary" : "outline"}>
                  {domain.status}
                </Badge>
              </TableCell>
              <TableCell className="font-mono text-xs text-muted-foreground">
                {domain.target}
              </TableCell>
              <TableCell className="text-xs text-muted-foreground">
                {formatTimestamp(domain.createdAt)}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  );
}
