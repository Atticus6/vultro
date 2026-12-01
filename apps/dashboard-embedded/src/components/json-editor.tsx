import { cn } from "@vultro/ui/lib/utils";
import type { ReactNode } from "react";

/**
 * 轻量 JSON 编辑器。
 *
 * dashboard 只需要写文档 / 函数参数这类临时 JSON，引入 Monaco 体积太大，
 * 因此用原生 textarea + 等宽字体，配合 `spellCheck={false}` 保证体验。
 * 校验交给调用方（`JSON.parse` 后提示具体错误），这里只负责输入。
 */
export function JsonEditor({
  value,
  onChange,
  rows = 10,
  placeholder,
  className,
  readOnly,
}: {
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  className?: string;
  readOnly?: boolean;
}) {
  return (
    <textarea
      value={value}
      rows={rows}
      spellCheck={false}
      readOnly={readOnly}
      placeholder={placeholder}
      onChange={(event) => onChange(event.target.value)}
      className={cn(
        "w-full resize-y rounded-lg border border-input bg-transparent px-2.5 py-2 font-mono text-xs leading-relaxed outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 dark:bg-input/30",
        readOnly && "cursor-not-allowed opacity-60",
        className,
      )}
    />
  );
}

/** 表单里的小标题，统一 label 的视觉。 */
export function FieldLabel({ children }: { children: ReactNode }) {
  return (
    <span className="text-xs font-medium text-muted-foreground">{children}</span>
  );
}
