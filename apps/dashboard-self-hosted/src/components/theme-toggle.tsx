import { Moon, Sun } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useI18n } from "@/lib/i18n";
import { useTheme } from "@/lib/theme";

/**
 * 浅色 / 深色主题切换。
 *
 * `resolvedTheme` 已经把“跟随系统”解析成实际的 light / dark，所以按钮
 * 只负责在两者之间切换；切换后会写入 localStorage。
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
