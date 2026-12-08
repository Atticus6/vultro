import * as React from "react"
import { cn } from "cn"

/**
 * Loading placeholder block.
 *
 * Every dashboard page depends on a WebSocket subscription, so the first frame
 * is always `undefined`. A skeleton instead of a spinner keeps the sidebar /
 * table layout from jumping when data arrives.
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
