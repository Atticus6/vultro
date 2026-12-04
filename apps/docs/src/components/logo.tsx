/** Vultro 文档站 logo / 字标。 */
import { SmartLink } from "./smart-link";

export function Logo({ withBadge = true }: { withBadge?: boolean }) {
  return (
    <SmartLink
      href="/"
      aria-label="Vultro 首页"
      className="inline-flex items-center gap-2 text-foreground no-underline"
    >
      <span className="grid size-7 place-items-center rounded-lg bg-gradient-to-br from-primary to-primary/60 text-[13px] font-black text-primary-foreground shadow-sm">
        V
      </span>
      <span className="text-[15px] font-semibold tracking-tight">Vultro</span>
      {withBadge ? (
        <span className="hidden rounded-full border px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground sm:inline">
          docs
        </span>
      ) : null}
    </SmartLink>
  );
}
