/**
 * Hosted dashboard deep link printed by the dev server.
 *
 * Why a link with a query string: `apps/dashboard-self-hosted` is a static SPA, so
 * the deployment address and the admin key are runtime inputs. It reads them from
 * the address (`?url=` / `?key=`), signs in while booting and immediately rewrites
 * the URL with `history.replaceState` (see `readQueryCredentials` in its
 * `src/lib/deployment.tsx`). One click therefore lands on a connected dashboard
 * instead of the login form — no address to type, no token to paste.
 */

/** Default hosted dashboard; an app can point the plugin at its own deployment. */
export const DEFAULT_DASHBOARD_URL = "https://dashboard-embedded.vultro.app/";

/**
 * Placeholder admin key used while local trust is on.
 *
 * In dev every runtime marks requests coming from this machine as `local: true`,
 * so the backend never compares the credential (see `isSystemRequest` in
 * `@vultro/core`). Sending a placeholder keeps a real `VULTRO_ADMIN_TOKEN` out of
 * the terminal scrollback and out of the browser history.
 */
export const LOCAL_ADMIN_KEY = "local";

/**
 * Builds the dashboard deep link.
 *
 * `deploymentUrl` keeps its path: a deployment mounted under a route prefix (for
 * example `/v1`) exposes its API at `<deploymentUrl>/api/*`, which is exactly what
 * the dashboard appends. An empty `adminKey` is omitted so the dashboard falls back
 * to its login page instead of reading a blank credential.
 */
export function buildDashboardUrl(
  base: string,
  deploymentUrl: string,
  adminKey: string,
): string {
  const root = base.endsWith("/") ? base : `${base}/`;
  const params = new URLSearchParams({ url: deploymentUrl });
  if (adminKey) params.set("key", adminKey);
  return `${root}?${params.toString()}`;
}

/**
 * Formats the line printed under Vite's own `Local:` line.
 *
 * `color` enables ANSI styling plus an OSC 8 hyperlink, which makes the address
 * clickable in terminals that support it (iTerm2, kitty, WezTerm, Ghostty, VS
 * Code, ...). Without a TTY (CI, redirected output) the bare URL is printed so log
 * files never contain control characters; terminals that auto-detect URLs still
 * link it.
 */
export function formatDashboardLine(url: string, color: boolean): string {
  if (!color) return `  ➜  Dashboard: ${url}`;
  // OSC 8: ESC ] 8 ; params ; URI ST  text  ESC ] 8 ; ; ST
  const link = `\u001b]8;;${url}\u001b\\\u001b[36m${url}\u001b[0m\u001b]8;;\u001b\\`;
  return `  \u001b[2m➜\u001b[0m  \u001b[1mDashboard\u001b[0m: ${link}`;
}

/** Prints the dashboard line; the writer is injectable so tests can capture it. */
export function printDashboardLine(
  url: string,
  write: (line: string) => void = console.log,
): void {
  const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  write(formatDashboardLine(url, color));
}
