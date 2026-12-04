/** 主题切换按钮。 */
import { Moon, Sun } from "lucide-react";
import { Button } from "@vultro/ui/components/button";
import { useTheme } from "./theme-provider";

export function ThemeToggle() {
  const { resolvedTheme, toggleTheme } = useTheme();
  const dark = resolvedTheme === "dark";

  return (
    <Button
      variant="ghost"
      size="icon-sm"
      onClick={toggleTheme}
      aria-label={dark ? "切换到浅色模式" : "切换到深色模式"}
      title={dark ? "切换到浅色模式" : "切换到深色模式"}
    >
      {dark ? <Sun /> : <Moon />}
    </Button>
  );
}
