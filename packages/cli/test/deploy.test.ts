import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudflarePluginMajor } from "@vultro/core/config";
import { deployCommand } from "../src/deploy.ts";

/** Creates a temp project that resolves a fake @cloudflare/vite-plugin install. */
function projectWithPlugin(version: string | null): string {
  const root = mkdtempSync(join(tmpdir(), "vultro-deploy-"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "app" }));
  if (!version) return root;
  const dir = join(root, "node_modules", "@cloudflare", "vite-plugin");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "@cloudflare/vite-plugin", version, main: "index.js" }),
  );
  writeFileSync(join(dir, "index.js"), "export default {};\n");
  return root;
}

describe("deployCommand", () => {
  test("uses cf for plugin v2 and wrangler for v1 or unknown installs", () => {
    expect(deployCommand(2)).toEqual({ command: "cf", args: ["deploy"] });
    expect(deployCommand(1)).toEqual({ command: "wrangler", args: ["deploy"] });
    // An undetectable install keeps the historical path so old projects keep working.
    expect(deployCommand(undefined)).toEqual({
      command: "wrangler",
      args: ["deploy"],
    });
  });
});

describe("cloudflarePluginMajor", () => {
  const roots: string[] = [];
  const track = (root: string) => {
    roots.push(root);
    return root;
  };

  test("detects the installed major from the resolved manifest", () => {
    const v2 = track(projectWithPlugin("2.0.0-rc.10"));
    const v1 = track(projectWithPlugin("1.70.2"));
    try {
      expect(cloudflarePluginMajor(v2)).toBe(2);
      expect(cloudflarePluginMajor(v1)).toBe(1);
    } finally {
      for (const root of roots.splice(0))
        rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns undefined when the plugin is not installed", () => {
    const root = track(projectWithPlugin(null));
    try {
      expect(cloudflarePluginMajor(root)).toBeUndefined();
    } finally {
      for (const item of roots.splice(0))
        rmSync(item, { recursive: true, force: true });
    }
  });
});
