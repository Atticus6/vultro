import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import type { DashboardPageKey } from "../lib/embed";

/** 每个占位页对应的说明，明确告诉用户「是没实现」而不是「加载失败」。 */
const PLACEHOLDER_CONTENT: Partial<
  Record<DashboardPageKey, { title: string; description: string }>
> = {
  history: {
    title: "历史版本",
    description:
      "当前运行时按版本号提交事务，但还没有提供历史快照 / 回滚接口，所以这里暂时没有内容。",
  },
};

/**
 * 占位页：保持与 Convex dashboard 的页面 key 对齐。
 *
 * 这样宿主的 `visiblePages` 配置、书签和链接在切换到 Vultro 后仍然有效，
 * 只是暂时显示「核心尚未实现」的说明。
 */
export function PlaceholderPage({ page }: { page: DashboardPageKey }) {
  const content = PLACEHOLDER_CONTENT[page] ?? {
    title: page,
    description: "这个页面暂时没有内容。",
  };

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{content.title}</CardTitle>
        <CardDescription>{content.description}</CardDescription>
      </CardHeader>
      <CardContent>
        <p className="text-xs text-muted-foreground">
          Dashboard 的其它页面（数据、函数、日志、概览）可以正常使用。
        </p>
      </CardContent>
    </Card>
  );
}
