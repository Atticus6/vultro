import { Languages } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useI18n } from "@/lib/i18n";

/**
 * Language toggle button.
 *
 * Shows the language the next click switches to rather than the current one; clicks toggle en / zh
 * and the choice is written to localStorage so it survives the next dashboard visit.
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
