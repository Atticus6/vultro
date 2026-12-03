import * as React from "react"
import { cn } from "cn"

/**
 * 表单标签。
 *
 * 使用原生 `<label>` 而不是 Base UI 的 Field.Label：dashboard 里的表单
 * 没有复杂的校验状态联动，原生元素配合 `htmlFor` 就能获得完整的点击与
 * 屏幕阅读器行为，也更方便在 Markdown / 表格里复用。
 */
function Label({ className, ...props }: React.ComponentProps<"label">) {
  return (
    <label
      data-slot="label"
      className={cn(
        "flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50",
        className,
      )}
      {...props}
    />
  )
}

export { Label }
