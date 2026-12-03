import * as React from "react"
import { cn } from "cn"

/**
 * 加载占位块。
 *
 * dashboard 的每个页面都依赖 WebSocket 订阅，首帧必然是 `undefined`。
 * 用骨架屏而不是转圈，能让侧边栏 / 表格的布局在数据到达时不跳动。
 */
function Skeleton({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="skeleton"
      className={cn("animate-pulse rounded-md bg-muted", className)}
      {...props}
    />
  )
}

export { Skeleton }
