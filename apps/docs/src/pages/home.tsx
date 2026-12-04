/**
 * 文档站首页。
 *
 * 首页是纯 React + Tailwind，不依赖 Markdown；代码示例来自构建期生成的
 * Shiki HTML（`docsData.snippets`），因此首屏不需要语法高亮器。
 */

import { useState } from "react";
import {
  ArrowRight,
  CalendarClock,
  Cloud,
  Database,
  Gauge,
  GitBranch,
  HardDrive,
  Layers,
  Puzzle,
  Radio,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from "lucide-react";
import { Badge } from "@vultro/ui/components/badge";
import { buttonVariants } from "@vultro/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@vultro/ui/components/card";
import { cn } from "@vultro/ui/lib/utils";
import { docsData, githubUrl, runtimeEntries, siteDescription } from "../lib/content";
import { useDocumentMeta } from "../lib/use-document-meta";
import { GithubIcon } from "../components/github-icon";
import { SiteHeader } from "../components/site-header";
import { SmartLink } from "../components/smart-link";

const runtimeIcons = {
  cloudflare: Cloud,
  bun: Zap,
  node: Terminal,
} as const;

const features = [
  {
    icon: Database,
    title: "事务、索引与查询",
    description:
      "schema 校验、索引维护、分页和回滚都在真实事务里完成；Cloudflare / Bun / Node 复用同一份查询引擎。",
  },
  {
    icon: Radio,
    title: "实时订阅",
    description:
      "实现 Convex 同步协议，官方 convex/react 的 useQuery 可以直接订阅；提交后按版本号推送变更。",
  },
  {
    icon: Gauge,
    title: "官方 Dashboard 兼容",
    description:
      "通过 _system/frontend/* 与 /api/shapes2 等兼容层，官方 embedded dashboard 可以直接浏览、编辑和运行函数。",
  },
  {
    icon: Puzzle,
    title: "Convex Components",
    description:
      "组件拥有独立的表、文件、调度任务命名空间，支持 parent.child 嵌套与 dashboard 按组件浏览。",
  },
  {
    icon: HardDrive,
    title: "文件存储",
    description:
      "ctx.storage 提供上传 URL、元数据与内容读取；Cloudflare 用 R2，Bun / Node 默认落本地磁盘，也可接 S3。",
  },
  {
    icon: CalendarClock,
    title: "调度与 Cron",
    description:
      "支持 runAfter / runAt / cancel 以及 convex/crons.ts 周期任务；Cloudflare 用 DO alarm，本地运行时用定时器。",
  },
  {
    icon: ShieldCheck,
    title: "JWT 身份",
    description:
      "HTTP 与 WebSocket 都校验 JWT，ctx.auth.getUserIdentity() 返回验签后的身份，系统接口另有 admin token。",
  },
  {
    icon: GitBranch,
    title: "快照与迁移",
    description:
      "DeploymentSnapshot 是运行时无关的 JSON，可在 Cloudflare、Bun、Node 之间导出 / 恢复同一份数据。",
  },
];

const quickStart = [
  {
    step: "01",
    title: "安装依赖",
    code: "bun install",
    note: "仓库根目录执行，所有 workspace 包会一起安装。",
  },
  {
    step: "02",
    title: "启动一个运行时",
    code: "cd plays/play-bun\nbun run dev",
    note: "也可以换成 play-cloudflare 或 play-node，端口分别是 8787 / 8788 / 8789。",
  },
  {
    step: "03",
    title: "用官方客户端连接",
    code: 'import { ConvexProvider } from "convex/react";\n\n<ConvexProvider client={client}>',
    note: "业务代码继续使用 convex/react、convex/values 与 convex/_generated/*。",
  },
];

export function HomePage() {
  const [snippetIndex, setSnippetIndex] = useState(0);
  const snippet = docsData.snippets[snippetIndex] ?? docsData.snippets[0];

  useDocumentMeta("Vultro — Convex 兼容后端运行时", siteDescription);

  return (
    <div className="min-h-screen bg-background">
      <SiteHeader />

      <main>
        <section className="relative overflow-hidden border-b">
          <div className="hero-grid absolute inset-0 -z-10" />
          <div className="hero-glow absolute inset-x-0 top-0 -z-10 h-[480px]" />
          <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6 lg:py-24">
            <Badge variant="outline" className="mb-5 gap-1.5 bg-background/70">
              <Sparkles className="size-3 text-primary" />
              Convex 兼容 · 多运行时
            </Badge>
            <h1 className="max-w-4xl text-4xl font-semibold tracking-tight text-foreground sm:text-6xl">
              {"一份后端函数，"}
              <span className="text-primary">三种运行时</span>
              {"。"}
            </h1>
            <p className="mt-5 max-w-2xl text-base leading-relaxed text-muted-foreground sm:text-lg">
              Vultro 把 Convex 的事务、查询、实时订阅与 Dashboard 兼容层抽成平台无关内核。
              同一份 <code className="rounded bg-muted px-1 py-0.5 text-sm">convex/</code>{" "}
              代码，可以跑在 Cloudflare Durable Objects、Bun 或 Node 上。
            </p>
            <div className="mt-8 flex flex-wrap items-center gap-3">
              <SmartLink href="/docs" className={buttonVariants({ size: "lg" })}>
                开始阅读
                <ArrowRight />
              </SmartLink>
              <SmartLink
                href={githubUrl}
                target="_blank"
                rel="noreferrer noopener"
                className={buttonVariants({ variant: "outline", size: "lg" })}
              >
                <GithubIcon className="size-4" />
                GitHub
              </SmartLink>
            </div>

            <div className="mt-12 grid gap-3 sm:grid-cols-3">
              {runtimeEntries.map((runtime) => {
                const Icon = runtimeIcons[runtime.id];
                return (
                  <SmartLink
                    key={runtime.id}
                    href={runtime.href}
                    className="group block rounded-xl border bg-background/70 p-4 backdrop-blur transition-colors hover:border-primary/40 hover:bg-background"
                  >
                    <div className="flex items-center gap-2 text-sm font-medium">
                      <span className="grid size-7 place-items-center rounded-md bg-primary/10 text-primary">
                        <Icon className="size-4" />
                      </span>
                      {runtime.title}
                      <ArrowRight className="ml-auto size-3.5 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
                    </div>
                    <p className="mt-2 text-[11px] text-muted-foreground">
                      {runtime.tagline}
                    </p>
                    <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">
                      {runtime.description}
                    </p>
                  </SmartLink>
                );
              })}
            </div>
          </div>
        </section>

        <section className="border-b">
          <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-16 sm:px-6 lg:grid-cols-[0.9fr_1.1fr] lg:items-start">
            <div>
              <Badge variant="secondary" className="mb-3">
                零改动
              </Badge>
              <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                业务代码还是 Convex 的写法
              </h2>
              <p className="mt-4 text-sm leading-relaxed text-muted-foreground">
                查询、mutation、action、schema、索引、组件、定时任务都沿用官方 API。
                切换运行时只改{" "}
                <code className="rounded bg-muted px-1">vultro.config.ts</code>，
                不需要重写函数，也不需要改客户端导入路径。
              </p>
              <ul className="mt-5 space-y-2 text-sm text-muted-foreground">
                {[
                  "convex/react 实时订阅",
                  "convex/values 参数校验",
                  "convex/_generated/* 类型",
                ].map((item) => (
                  <li key={item} className="flex items-center gap-2">
                    <span className="grid size-4 place-items-center rounded-full bg-primary/10 text-[10px] text-primary">
                      ✓
                    </span>
                    {item}
                  </li>
                ))}
              </ul>
            </div>

            <div className="overflow-hidden rounded-xl border bg-card shadow-sm">
              <div className="flex items-center gap-1 border-b bg-muted/40 p-2">
                {docsData.snippets.map((item, index) => (
                  <button
                    key={item.label}
                    type="button"
                    onClick={() => setSnippetIndex(index)}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-[11px] font-medium transition-colors",
                      index === snippetIndex
                        ? "bg-background text-foreground shadow-sm"
                        : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
              {snippet ? (
                <div
                  className="home-code max-h-[420px] overflow-auto text-[12px]"
                  dangerouslySetInnerHTML={{ __html: snippet.html }}
                />
              ) : null}
            </div>
          </div>
        </section>

        <section className="border-b bg-muted/20">
          <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
            <div className="mb-8 flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div>
                <Badge variant="secondary" className="mb-3">
                  运行时
                </Badge>
                <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                  按部署环境选择，能力保持一致
                </h2>
              </div>
              <p className="max-w-md text-sm text-muted-foreground">
                三个适配层共享 core 的事务、查询与同步协议，差异只在平台外壳。
              </p>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              {runtimeEntries.map((runtime) => {
                const Icon = runtimeIcons[runtime.id];
                return (
                  <SmartLink key={runtime.id} href={runtime.href} className="block">
                    <Card className="h-full transition-colors hover:border-primary/40 hover:ring-primary/20">
                      <CardHeader>
                        <div className="mb-2 grid size-9 place-items-center rounded-lg bg-primary/10 text-primary">
                          <Icon className="size-5" />
                        </div>
                        <CardTitle>{runtime.title}</CardTitle>
                        <CardDescription>{runtime.tagline}</CardDescription>
                      </CardHeader>
                      <CardContent>
                        <p className="text-sm leading-relaxed text-muted-foreground">
                          {runtime.description}
                        </p>
                        <span className="mt-4 inline-flex items-center gap-1 text-xs font-medium text-primary">
                          查看 {runtime.title} 文档
                          <ArrowRight className="size-3" />
                        </span>
                      </CardContent>
                    </Card>
                  </SmartLink>
                );
              })}
            </div>
          </div>
        </section>

        <section className="border-b">
          <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
            <Badge variant="secondary" className="mb-3">
              能力
            </Badge>
            <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
              一个运行时该有的，都已经在这里
            </h2>
            <p className="mt-3 max-w-2xl text-sm leading-relaxed text-muted-foreground">
              从数据库事务到官方 dashboard 兼容层，Vultro 的目标不是做一个最小 demo，
              而是可以承载真实应用的 Convex 兼容运行时。
            </p>

            <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              {features.map((feature) => {
                const Icon = feature.icon;
                return (
                  <Card key={feature.title} size="sm" className="h-full">
                    <CardHeader>
                      <span className="mb-2 grid size-8 place-items-center rounded-lg bg-muted text-foreground">
                        <Icon className="size-4" />
                      </span>
                      <CardTitle>{feature.title}</CardTitle>
                    </CardHeader>
                    <CardContent>
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {feature.description}
                      </p>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          </div>
        </section>

        <section className="border-b bg-muted/20">
          <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
            <div className="mb-8 flex items-end justify-between gap-4">
              <div>
                <Badge variant="secondary" className="mb-3">
                  快速开始
                </Badge>
                <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                  三步跑起来
                </h2>
              </div>
              <SmartLink
                href="/docs/bun"
                className="hidden items-center gap-1 text-sm text-primary hover:underline sm:inline-flex"
              >
                查看完整指南
                <ArrowRight className="size-3.5" />
              </SmartLink>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              {quickStart.map((item) => (
                <Card key={item.step} className="h-full">
                  <CardHeader>
                    <span className="font-mono text-xs text-primary">{item.step}</span>
                    <CardTitle>{item.title}</CardTitle>
                  </CardHeader>
                  <CardContent>
                    <pre className="overflow-x-auto rounded-lg border bg-muted/50 p-3 font-mono text-[11px] leading-relaxed">
                      <code>{item.code}</code>
                    </pre>
                    <p className="mt-3 text-xs leading-relaxed text-muted-foreground">
                      {item.note}
                    </p>
                  </CardContent>
                </Card>
              ))}
            </div>
          </div>
        </section>

        <section>
          <div className="mx-auto w-full max-w-6xl px-4 py-16 sm:px-6">
            <div className="relative overflow-hidden rounded-2xl border bg-gradient-to-br from-primary/10 via-background to-background p-8 sm:p-12">
              <div className="absolute -right-12 -top-12 size-48 rounded-full bg-primary/10 blur-3xl" />
              <div className="relative max-w-2xl">
                <Badge variant="outline" className="mb-3 bg-background/60">
                  <Layers className="size-3 text-primary" />
                  从文档开始
                </Badge>
                <h2 className="text-2xl font-semibold tracking-tight sm:text-3xl">
                  先看总览，再选一个运行时
                </h2>
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  总览会解释内核边界与兼容性；核心运行时章节覆盖函数、事务、实时订阅、
                  文件、调度与组件；工具章节介绍 CLI、测试、Dashboard 和迁移。
                </p>
                <div className="mt-6 flex flex-wrap gap-3">
                  <SmartLink href="/docs" className={buttonVariants()}>
                    阅读总览
                    <ArrowRight />
                  </SmartLink>
                  <SmartLink
                    href="/docs/compatibility"
                    className={buttonVariants({ variant: "outline" })}
                  >
                    查看兼容性
                  </SmartLink>
                </div>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t">
        <div className="mx-auto grid w-full max-w-6xl gap-8 px-4 py-10 sm:px-6 md:grid-cols-[1.4fr_1fr_1fr]">
          <div>
            <div className="flex items-center gap-2 font-semibold">
              <span className="grid size-6 place-items-center rounded-md bg-primary text-[11px] font-black text-primary-foreground">
                V
              </span>
              Vultro
            </div>
            <p className="mt-2 max-w-sm text-xs leading-relaxed text-muted-foreground">
              {siteDescription}
            </p>
          </div>
          <div>
            <p className="text-xs font-semibold text-foreground">文档</p>
            <div className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
              <SmartLink href="/docs" className="hover:text-foreground">
                总览
              </SmartLink>
              <SmartLink href="/docs/core" className="hover:text-foreground">
                核心运行时
              </SmartLink>
              <SmartLink href="/docs/compatibility" className="hover:text-foreground">
                兼容性
              </SmartLink>
            </div>
          </div>
          <div>
            <p className="text-xs font-semibold text-foreground">链接</p>
            <div className="mt-2 flex flex-col gap-1.5 text-xs text-muted-foreground">
              <a
                href={githubUrl}
                target="_blank"
                rel="noreferrer noopener"
                className="hover:text-foreground"
              >
                GitHub
              </a>
              <SmartLink href="/docs/tooling/dashboard" className="hover:text-foreground">
                自托管 Dashboard
              </SmartLink>
              <SmartLink href="/docs/tooling/migration" className="hover:text-foreground">
                数据迁移
              </SmartLink>
            </div>
          </div>
        </div>
      </footer>
    </div>
  );
}
