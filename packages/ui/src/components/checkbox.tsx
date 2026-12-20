import { RiCheckLine } from "@remixicon/react";
import {
  Checkbox as CheckboxPrimitive,
  CheckboxIndicator,
} from "@ui-sdk/react/checkbox";
import { cn } from "cn";
import * as React from "react";

/**
 * 与 shadcn 的 Checkbox 保持一致：回调只拿 boolean（ui-sdk 的原始事件还会
 * 带 `"mixed"` 与 details，组件层归一化掉，业务代码不需要区分）。
 */
type CheckboxProps = Omit<
  React.ComponentProps<typeof CheckboxPrimitive>,
  "onCheckedChange"
> & {
  onCheckedChange?: (checked: boolean) => void;
};

function Checkbox({ className, onCheckedChange, ...props }: CheckboxProps) {
  return (
    <CheckboxPrimitive
      className={cn(
        "peer border-input group-has-[:focus-visible]/field-label:not-data-checked:border-input focus-visible:border-ring focus-visible:ring-ring/50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 aria-invalid:aria-checked:border-primary dark:bg-input/30 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 data-checked:border-primary data-checked:bg-primary data-checked:text-primary-foreground group-has-[:focus-visible]/field-label:data-checked:border-primary dark:data-checked:bg-primary relative flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors outline-none group-has-disabled/field:opacity-50 group-has-[:focus-visible]/field-label:ring-0 after:absolute after:-inset-x-3 after:-inset-y-2 focus-visible:ring-3 disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:ring-3",
        className,
      )}
      {...props}
      onCheckedChange={
        onCheckedChange
          ? (checked) => onCheckedChange(checked === true)
          : undefined
      }
    >
      <CheckboxIndicator className="grid place-content-center text-current transition-none [&>svg]:size-3.5">
        <RiCheckLine />
      </CheckboxIndicator>
    </CheckboxPrimitive>
  );
}

export { Checkbox };
