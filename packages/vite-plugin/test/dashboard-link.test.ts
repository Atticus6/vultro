import { describe, expect, test } from "bun:test";
import {
  DEFAULT_DASHBOARD_URL,
  LOCAL_ADMIN_KEY,
  buildDashboardUrl,
  formatDashboardLine,
  printDashboardLine,
} from "../src/dashboard-link.ts";

/**
 * Tests for the dashboard deep link the dev server prints.
 *
 * The link is a contract with `apps/dashboard-self-hosted`, which reads `?url=` /
 * `?key=` while booting (`readQueryCredentials` in `src/lib/deployment.tsx`), so the
 * parameter names and the encoded values matter: a typo here silently drops the
 * user back on the login page.
 */
describe("buildDashboardUrl", () => {
  test("carries the deployment address and the admin key", () => {
    expect(
      buildDashboardUrl(DEFAULT_DASHBOARD_URL, "http://localhost:8788", LOCAL_ADMIN_KEY),
    ).toBe(
      "https://dashboard-embedded.vultro.app/?url=http%3A%2F%2Flocalhost%3A8788&key=local",
    );
  });

  test("keeps the route prefix in the deployment address", () => {
    // The prefix matters: the API lives at `<url>/api/*`, so `/v1` has to survive.
    const url = buildDashboardUrl(
      DEFAULT_DASHBOARD_URL,
      "http://localhost:8787/v1",
      LOCAL_ADMIN_KEY,
    );
    expect(url).toContain("url=http%3A%2F%2Flocalhost%3A8787%2Fv1");
  });

  test("adds the base trailing slash only once", () => {
    const withSlash = buildDashboardUrl(
      "https://dashboard.example",
      "http://localhost:8788",
      LOCAL_ADMIN_KEY,
    );
    expect(withSlash.startsWith("https://dashboard.example/?url=")).toBe(true);
  });

  test("omits an empty admin key", () => {
    // Without local trust and without VULTRO_ADMIN_TOKEN the link must not send a
    // blank credential; the dashboard then shows its login form.
    const url = buildDashboardUrl(DEFAULT_DASHBOARD_URL, "http://localhost:8788", "");
    expect(url).toBe(
      "https://dashboard-embedded.vultro.app/?url=http%3A%2F%2Flocalhost%3A8788",
    );
  });
});

describe("formatDashboardLine", () => {
  const url = "https://dashboard-embedded.vultro.app/?url=x&key=local";

  test("prints plain text outside a TTY", () => {
    // No control characters: CI logs and redirected output must stay readable.
    expect(formatDashboardLine(url, false)).toBe(`  ➜  Dashboard: ${url}`);
  });

  test("wraps the address in an OSC 8 hyperlink when colored", () => {
    const line = formatDashboardLine(url, true);
    // Opening and closing the link must bracket the visible address.
    expect(line).toContain(`\u001b]8;;${url}\u001b\\`);
    expect(line).toContain(`\u001b]8;;\u001b\\`);
    expect(line).toContain(url);
  });

  test("printDashboardLine writes exactly one line", () => {
    const lines: string[] = [];
    printDashboardLine(url, (line) => lines.push(line));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(url);
  });
});
