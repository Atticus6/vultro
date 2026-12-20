import { Link } from "@tanstack/react-router";
import { Button } from "@vultro/ui/components/button";
import {
  Check,
  ChevronDown,
  Copy,
  ExternalLink,
  FileText,
  type LucideIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";

/** Copy text to the clipboard; returns false when the browser denies access. */
async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    return false;
  }
}
import { cn } from "@vultro/ui/lib/utils";

/* -------------------------------------------------------------------------- */
/* 基础展示                                                                    */
/* -------------------------------------------------------------------------- */

export function Kbd({
  children,
  className,
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <kbd
      className={cn(
        "border-border bg-card text-muted-foreground inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-xs border px-1 font-mono text-[11px]",
        className,
      )}
    >
      {children}
    </kbd>
  );
}

export function StatusDot({
  tone = "success",
  label,
  className,
}: {
  tone?: "success" | "warning" | "danger" | "stone";
  label?: string;
  className?: string;
}) {
  const color =
    tone === "success"
      ? "var(--success)"
      : tone === "warning"
        ? "var(--warning)"
        : tone === "danger"
          ? "var(--danger)"
          : "var(--stone)";
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <span
        aria-hidden
        className="size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: color }}
      />
      {label ? (
        <span className="text-caption-md text-muted-foreground">{label}</span>
      ) : null}
    </span>
  );
}

export function ProBadge({ className }: { className?: string }) {
  return (
    <span
      className={cn(
        "border-border text-muted-foreground inline-flex h-4 items-center rounded-xs border px-1 text-[10px] font-medium tracking-wide",
        className,
      )}
    >
      PRO
    </span>
  );
}

export function Avatar({
  initials,
  imageUrl,
  className,
}: {
  initials: string;
  /** Clerk 用户 / 组织头像；有值时替代首字母。 */
  imageUrl?: string | null;
  className?: string;
}) {
  if (imageUrl) {
    return (
      <img
        src={imageUrl}
        alt=""
        className={cn(
          "ring-border size-6 shrink-0 rounded-full object-cover ring-1",
          className,
        )}
      />
    );
  }
  return (
    <span
      className={cn(
        "bg-surface-soft text-ink ring-border grid size-6 shrink-0 place-items-center rounded-full text-[10px] font-semibold ring-1",
        className,
      )}
    >
      {initials}
    </span>
  );
}

export function ProductMark({ className }: { className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "bg-ink text-primary-foreground grid size-6 shrink-0 place-items-center rounded-[5px] text-[11px] font-semibold",
        className,
      )}
    >
      V
    </span>
  );
}

export function ExternalLinkText({
  children,
  href,
}: {
  children: ReactNode;
  href: string;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="text-info hover:text-info-hover inline-flex items-center gap-1 hover:underline"
    >
      {children}
      <ExternalLink className="size-3" />
    </a>
  );
}

/** 表单里的一个小标签 + 控件；和 Convex 设置页的“标题 / 说明 / 控件”节奏一致。 */
export function FormField({
  label,
  hint,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <label className={cn("flex flex-col gap-1.5", className)}>
      <span className="text-label-md text-ink">{label}</span>
      {children}
      {hint ? (
        <span className="text-caption-md text-muted-foreground">{hint}</span>
      ) : null}
    </label>
  );
}

/* -------------------------------------------------------------------------- */
/* 页面结构                                                                    */
/* -------------------------------------------------------------------------- */

export function PageHeader({
  title,
  description,
  actions,
  tabs,
  accessory,
  bordered = true,
  padded = true,
  dense = false,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  tabs?: ReactNode;
  /** Control shown next to the title (component selector, status, etc.). */
  accessory?: ReactNode;
  /** Optional icon kept for the self-hosted dashboard's page headers. */
  icon?: LucideIcon;
  bordered?: boolean;
  /** Data pages can control their own outer padding. */
  padded?: boolean;
  /** Tighter vertical padding for toolbars under the title. */
  dense?: boolean;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-2",
        padded && "px-4 sm:px-6",
        bordered ? "border-border border-b" : "",
        dense ? "py-3" : tabs ? "pt-4" : "py-4",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <div className="flex min-w-0 flex-col gap-0.5">
            <h2 className="text-page-title truncate">{title}</h2>
            {description ? (
              <p className="text-caption-md text-muted-foreground max-w-[70ch]">
                {description}
              </p>
            ) : null}
          </div>
          {accessory ? (
            <div className="mt-0.5 flex shrink-0 items-center gap-2">
              {accessory}
            </div>
          ) : null}
        </div>
        {actions ? (
          <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
            {actions}
          </div>
        ) : null}
      </div>
      {tabs ? <div className="mt-2 -mb-px">{tabs}</div> : null}
    </div>
  );
}

export function PageBody({
  children,
  className,
  wide = false,
}: {
  children: ReactNode;
  className?: string;
  /** 团队首页 / 数据页使用更宽的内容区；设置页默认 62rem。 */
  wide?: boolean;
}) {
  return (
    <div
      className={cn(
        "flex flex-col gap-4 p-4 sm:p-6",
        wide ? "w-full" : "w-full max-w-[62rem]",
        className,
      )}
    >
      {children}
    </div>
  );
}

export function SectionTitle({
  children,
  action,
  className,
}: {
  children: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("flex items-center justify-between gap-3", className)}>
      <h3 className="text-section-title">{children}</h3>
      {action}
    </div>
  );
}

/** 设置页的卡片。整页最多一个 primary 按钮，其余操作使用 outline / ghost。 */
export function SettingsCard({
  title,
  description,
  action,
  children,
  footer,
  danger = false,
  className,
}: {
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  danger?: boolean;
  className?: string;
}) {
  return (
    <section
      className={cn(
        "bg-card rounded-lg border p-4",
        danger ? "border-destructive/30" : "border-border",
        className,
      )}
    >
      {title || description || action ? (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 flex-col gap-1">
            {title ? <h3 className="text-section-title">{title}</h3> : null}
            {description ? (
              <div className="text-caption-md text-muted-foreground max-w-[62ch]">
                {description}
              </div>
            ) : null}
          </div>
          {action ? <div className="shrink-0">{action}</div> : null}
        </div>
      ) : null}
      {children ? <div className="mt-3">{children}</div> : null}
      {footer ? <div className="mt-3">{footer}</div> : null}
    </section>
  );
}

/** 空状态：40px 图标框 + 标题 + 一句说明 + 最多两个文字链接。 */
export function EmptyBlock({
  icon: Icon,
  title,
  description,
  actions,
  className,
}: {
  icon: LucideIcon;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "border-border bg-card flex flex-col items-center justify-center gap-2 rounded-lg border px-6 py-12 text-center",
        className,
      )}
    >
      <span className="bg-surface-soft text-muted-foreground mb-1 grid size-10 place-items-center rounded-lg">
        <Icon className="size-5" strokeWidth={1.75} />
      </span>
      <h3 className="text-section-title">{title}</h3>
      {description ? (
        <p className="text-caption-md text-muted-foreground max-w-[52ch]">
          {description}
        </p>
      ) : null}
      {actions ? (
        <div className="mt-2 flex items-center gap-4 text-[13px]">
          {actions}
        </div>
      ) : null}
    </div>
  );
}

/** 自托管 Dashboard 的 EmptyState 兼容入口。 */
export function EmptyState({
  title,
  description,
  icon: Icon = FileText,
  action,
  className,
}: {
  title: string;
  description?: ReactNode;
  icon?: LucideIcon;
  action?: ReactNode;
  className?: string;
}) {
  return (
    <EmptyBlock
      icon={Icon}
      title={title}
      description={description}
      actions={action}
      className={cn("border-dashed", className)}
    />
  );
}

/** 空状态里的文字链接，不用按钮。 */
export function TextLink({
  children,
  onClick,
  href,
  className,
}: {
  children: ReactNode;
  onClick?: () => void;
  href?: string;
  className?: string;
}) {
  const classes = cn(
    "text-info hover:text-info-hover inline-flex items-center gap-1 hover:underline",
    className,
  );
  if (href) {
    return (
      <a href={href} target="_blank" rel="noreferrer" className={classes}>
        {children}
        <ExternalLink className="size-3" />
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} className={classes}>
      {children}
    </button>
  );
}

/* -------------------------------------------------------------------------- */
/* 表格与工具栏                                                                */
/* -------------------------------------------------------------------------- */

export const TABLE_WRAP_CLASS =
  "w-full overflow-auto rounded-lg border border-border bg-card";
export const TABLE_CLASS = "w-full caption-bottom text-[13px]";
export const THEAD_CLASS = "bg-canvas text-label-md text-muted-foreground";
export const TH_CLASS =
  "h-9 border-b border-border px-3 text-left align-middle font-medium whitespace-nowrap";
export const TR_CLASS =
  "border-b border-border last:border-0 hover:bg-surface-soft/60 transition-colors";
export const TD_CLASS = "px-3 py-2 align-middle";

export function IconButton({
  icon: Icon,
  label,
  onClick,
  className,
  disabled,
}: {
  icon: LucideIcon;
  label: string;
  onClick?: () => void;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
      className={cn("text-muted-foreground", className)}
    >
      <Icon />
    </Button>
  );
}

/** 复制按钮：成功时短暂显示对勾，不弹 toast。 */
export function CopyButton({
  value,
  label = "Copy",
  withText = false,
  className,
}: {
  value: string;
  label?: string;
  withText?: boolean;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1200);
    return () => window.clearTimeout(timer);
  }, [copied]);
  if (withText) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className={className}
        onClick={() => {
          void copyText(value).then((ok) => ok && setCopied(true));
        }}
      >
        {copied ? <Check /> : <Copy />}
        {copied ? "Copied" : label}
      </Button>
    );
  }
  return (
    <span className={cn("inline-flex", className)}>
      <IconButton
        icon={copied ? Check : Copy}
        label={copied ? "Copied" : label}
        onClick={() => {
          void copyText(value).then((ok) => ok && setCopied(true));
        }}
        className={cn("size-6", copied && "text-success")}
      />
    </span>
  );
}

/* -------------------------------------------------------------------------- */
/* 下拉菜单                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * 轻量下拉菜单：不引入额外 primitive，点击外部 / Escape 关闭。
 *
 * `children` 拿到 close，用于菜单项点击后收起。面板固定 4px 偏移、10px 圆角、
 * 1px hairline，和 DESIGN.md 的 popover 规范一致。
 */
export function Dropdown({
  trigger,
  children,
  align = "left",
  className,
  panelClassName,
}: {
  trigger: (props: {
    onClick: () => void;
    "aria-expanded": boolean;
    "aria-haspopup": "menu";
  }) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  className?: string;
  panelClassName?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (root.current && !root.current.contains(event.target as Node))
        setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={root} className={cn("relative", className)}>
      {trigger({
        onClick: () => setOpen((value) => !value),
        "aria-expanded": open,
        "aria-haspopup": "menu",
      })}
      {open ? (
        <div
          role="menu"
          className={cn(
            "border-border bg-popover text-popover-foreground absolute top-[calc(100%+4px)] z-50 min-w-52 rounded-lg border p-1",
            align === "right" ? "right-0" : "left-0",
            panelClassName,
          )}
        >
          {children(() => setOpen(false))}
        </div>
      ) : null}
    </div>
  );
}

export function MenuItem({
  children,
  onClick,
  active,
  className,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  active?: boolean;
  className?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "text-ink hover:bg-surface-soft flex h-7 w-full items-center gap-2 rounded-sm px-2 text-left text-[13px] disabled:pointer-events-none disabled:opacity-50",
        active && "bg-surface-soft",
        className,
      )}
    >
      {children}
    </button>
  );
}

/** 自定义 select：h-8、hairline、右侧 chevron；不使用原生 select。 */
export function SelectMenu<T extends string>({
  value,
  options,
  onChange,
  label,
  icon: Icon,
  className,
  align = "left",
  panelClassName,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (value: T) => void;
  label?: string;
  icon?: LucideIcon;
  className?: string;
  align?: "left" | "right";
  panelClassName?: string;
}) {
  const current = options.find((option) => option.value === value);
  return (
    <Dropdown
      align={align}
      panelClassName={cn("min-w-56", panelClassName)}
      trigger={(props) => (
        <button
          type="button"
          {...props}
          className={cn(
            "border-border bg-card text-ink hover:bg-surface-soft inline-flex h-8 max-w-full items-center gap-1.5 rounded-sm border px-2 text-left text-[13px]",
            className,
          )}
        >
          {Icon ? (
            <Icon className="text-muted-foreground size-3.5 shrink-0" />
          ) : null}
          {label ? (
            <span className="text-muted-foreground shrink-0">{label}</span>
          ) : null}
          <span className="truncate">{current?.label ?? value}</span>
          <ChevronDown className="text-muted-foreground ml-auto size-3.5 shrink-0" />
        </button>
      )}
    >
      {(close) => (
        <div className="flex flex-col">
          {options.map((option) => (
            <MenuItem
              key={option.value}
              active={option.value === value}
              onClick={() => {
                onChange(option.value);
                close();
              }}
            >
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate">{option.label}</span>
                {option.hint ? (
                  <span className="text-muted-foreground truncate text-[11px]">
                    {option.hint}
                  </span>
                ) : null}
              </span>
              {option.value === value ? <Check className="size-3.5" /> : null}
            </MenuItem>
          ))}
        </div>
      )}
    </Dropdown>
  );
}

/** 分段控件：Projects / Deployments、Monthly / Daily 等。 */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className,
}: {
  value: T;
  options: Array<{ value: T; label: string }>;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "bg-surface-soft inline-flex h-8 items-center rounded-sm p-0.5",
        className,
      )}
      role="tablist"
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="tab"
            aria-selected={active}
            onClick={() => onChange(option.value)}
            className={cn(
              "inline-flex h-7 items-center rounded-[5px] px-2.5 text-[13px] transition-colors",
              active
                ? "bg-card text-ink ring-border ring-1"
                : "text-muted-foreground hover:text-ink",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}

/** 页面内导航 tab：下划线、和顶栏 Home / Team Settings 一致。 */
export function TabLink({
  active,
  children,
  onClick,
  href,
}: {
  active: boolean;
  children: ReactNode;
  onClick?: () => void;
  href?: string;
}) {
  const className = cn(
    "-mb-px inline-flex h-9 items-center border-b-2 px-1 text-[13px] transition-colors",
    active
      ? "border-ink text-ink font-medium"
      : "text-muted-foreground hover:text-ink border-transparent",
  );
  if (href) {
    return (
      <Link to={href as never} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <button type="button" className={className} onClick={onClick}>
      {children}
    </button>
  );
}

/** 设置页右侧的“Saved”反馈，避免为了一个字段引入 toast。 */
export function SavedHint({ visible }: { visible: boolean }) {
  if (!visible) return null;
  return <span className="text-caption-md text-muted-foreground">Saved</span>;
}

/** 单选组：Convex 设置页里的 Default / Enabled / Disabled。 */
export function RadioGroup<T extends string>({
  value,
  options,
  onChange,
  name,
}: {
  value: T;
  options: Array<{ value: T; label: string; hint?: string }>;
  onChange: (value: T) => void;
  name: string;
}) {
  return (
    <div role="radiogroup" aria-label={name} className="flex flex-col gap-1">
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(option.value)}
            className="text-ink flex w-fit items-center gap-2 rounded-sm py-1 text-left text-[13px]"
          >
            <span
              aria-hidden
              className={cn(
                "grid size-4 shrink-0 place-items-center rounded-full border",
                active ? "border-info" : "border-hairline-strong",
              )}
            >
              {active ? <span className="bg-info size-2 rounded-full" /> : null}
            </span>
            {option.label}
            {option.hint ? (
              <span className="text-muted-foreground text-[11px]">
                {option.hint}
              </span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

/** 短时反馈：保存 / 复制后显示 1.4 秒，不用 toast。 */
export function useTransientFlag(duration = 1400): [boolean, () => void] {
  const [active, setActive] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => {
    return () => {
      if (timer.current !== undefined) window.clearTimeout(timer.current);
    };
  }, []);
  const trigger = () => {
    setActive(true);
    if (timer.current !== undefined) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setActive(false), duration);
  };
  return [active, trigger];
}

/* -------------------------------------------------------------------------- */
/* 链接按钮                                                                    */
/* -------------------------------------------------------------------------- */

export function OutlineLink({
  to,
  params,
  children,
  className,
}: {
  to: string;
  params?: Record<string, string>;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Button
      variant="outline"
      size="sm"
      className={className}
      render={<Link to={to as never} params={params as never} />}
    >
      {children}
    </Button>
  );
}

export * from "./schema-graph";

export * from "./function-runner";

export * from "./document-editor";
export * from "./document-form";

export { useRememberedTable } from "./use-remembered-table";
