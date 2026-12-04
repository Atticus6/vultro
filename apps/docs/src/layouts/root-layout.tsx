/** 根布局：主题与搜索上下文，所有页面共用。 */
import { Outlet } from "@tanstack/react-router";
import { SearchProvider } from "../components/search-provider";
import { ThemeProvider } from "../components/theme-provider";

export function RootLayout() {
  return (
    <ThemeProvider>
      <SearchProvider>
        <Outlet />
      </SearchProvider>
    </ThemeProvider>
  );
}
