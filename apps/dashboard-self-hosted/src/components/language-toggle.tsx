import { Languages } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useI18n } from "@/lib/i18n";

/**
 * 语言切换按钮。
 *
 * 显示「下一次会切换到的语言」而不是当前语言，点击后在 en / zh 之间切换；
 * 选择会写入 localStorage，下次打开 dashboard 时保持。
 */
export function LanguageToggle({ className }: { className?: string }) {
  const { locale, toggleLocale, t } = useI18n();
  const target = locale === "en" ? "中文" : "EN";

  return (
    <Button
      variant="ghost"
      size="sm"
      className={`gap-1 px-1.5 ${className ?? ""}`}
      aria-label={t("language.toggle")}
      title={t("language.toggle")}
      onClick={toggleLocale}
    >
      <Languages />
      <span className="text-[11px] font-semibold">{target}</span>
    </Button>
  );
}
