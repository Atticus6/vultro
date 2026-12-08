import * as React from "react"
import { cn } from "cn"

/**
 * Form label.
 *
 * Uses a native `<label>` instead of Base UI's Field.Label: forms in the
 * dashboard have no complex validation-state wiring, so a native element plus
 * `htmlFor` already gives complete click and screen-reader behavior, and it is
 * easier to reuse inside Markdown / tables.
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
