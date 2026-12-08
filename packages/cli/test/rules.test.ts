import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliOptions } from "../src/args.ts";
import { mergeMcpConfig, runRules } from "../src/rules.ts";

/** Minimal options object; only the fields `runRules` reads are meaningful. */
function options(dir: string, extra: Partial<CliOptions> = {}): CliOptions {
  return { command: "rules", dir, ...extra } as CliOptions;
}

function tempProject(): string {
  return mkdtempSync(join(tmpdir(), "vultro-rules-"));
}

describe("vultro rules", () => {
  test("claude harness writes AGENTS.md, .mcp.json and the skill", () => {
    const root = tempProject();
    try {
      runRules(options(root, { harness: "claude" }));
      const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
      expect(agents).toContain("<!-- vultro:rules:start -->");
      expect(agents).toContain("vultro codegen");
      const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8")) as {
        mcpServers: { vultro: { command: string; args: string[] } };
      };
      expect(mcp.mcpServers.vultro).toEqual({
        command: "bunx",
        args: ["vultro", "mcp"],
      });
      const skill = readFileSync(join(root, ".claude/skills/vultro/SKILL.md"), "utf8");
      expect(skill).toContain("name: vultro");
      expect(skill).toContain("vultro mcp");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("existing MCP servers and existing AGENTS.md content survive", () => {
    const root = tempProject();
    try {
      writeFileSync(join(root, "AGENTS.md"), "# My rules\n\nKeep this line.\n");
      writeFileSync(
        join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { other: { command: "node", args: ["x.js"] } } }),
      );
      runRules(options(root));
      expect(readFileSync(join(root, "AGENTS.md"), "utf8")).toContain(
        "Keep this line.",
      );
      const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8")) as {
        mcpServers: Record<string, unknown>;
      };
      expect(Object.keys(mcp.mcpServers).sort()).toEqual(["other", "vultro"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("re-running replaces the generated block instead of duplicating it", () => {
    const root = tempProject();
    try {
      runRules(options(root));
      runRules(options(root));
      const agents = readFileSync(join(root, "AGENTS.md"), "utf8");
      expect(agents.match(/vultro:rules:start/g)).toHaveLength(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("cursor and generic harnesses write only their own files", () => {
    const root = tempProject();
    try {
      runRules(options(root, { harness: "cursor" }));
      expect(existsSync(join(root, ".cursor/rules/vultro.mdc"))).toBe(true);
      expect(existsSync(join(root, ".claude"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    const root2 = tempProject();
    try {
      runRules(options(root2, { harness: "generic" }));
      expect(existsSync(join(root2, "AGENTS.md"))).toBe(true);
      expect(existsSync(join(root2, ".mcp.json"))).toBe(false);
      expect(existsSync(join(root2, ".cursor"))).toBe(false);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  });

  test("an edited skill is kept and a .new copy is written unless --force", () => {
    const root = tempProject();
    try {
      const skillDir = join(root, ".claude/skills/vultro");
      mkdirSync(skillDir, { recursive: true });
      const skillPath = join(skillDir, "SKILL.md");
      writeFileSync(skillPath, "# hand-written skill\n");

      runRules(options(root));
      expect(readFileSync(skillPath, "utf8")).toBe("# hand-written skill\n");
      expect(existsSync(`${skillPath}.new`)).toBe(true);

      runRules(options(root, { force: true }));
      expect(readFileSync(skillPath, "utf8")).toContain("name: vultro");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("mergeMcpConfig rejects a hand-edited invalid .mcp.json", () => {
    expect(() => mergeMcpConfig("{ // comment\n}")).toThrow();
  });
});
