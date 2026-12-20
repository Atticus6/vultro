import { Moon, Sun } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

/**
 * Light / dark theme toggle.
 *
 * `resolvedTheme` already turns "follow system" into the actual light / dark value, so the button
 * only switches between the two; the choice is written to localStorage afterwards.
 */
export function ThemeToggle() {
  const { resolvedTheme, toggleTheme } = useTheme();
  const { t } = useI18n();
  const dark = resolvedTheme === "dark";
  const label = dark ? "theme.switchToLight" : "theme.switchToDark";

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label={t(label)}
      title={t(label)}
      onClick={toggleTheme}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
