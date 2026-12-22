/** 生成项目级 AGENTS.md 和 Vultro 技能，保留用户自定义规则。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliOptions } from "./args.ts";
import { findProjectDir } from "./project.ts";

const start = "<!-- vultro:agents:start -->";
const end = "<!-- vultro:agents:end -->";
const skillMarker = "<!-- vultro:generated-skill -->";

const projectRules = [
  start,
  "## Vultro backend",
  "",
  "- Convex schemas, functions, and components live in `convex/`. Run `vultro codegen` after changing them. Do not edit `convex/_generated/` by hand.",
  "- Check `package.json` and `nitro.config.*` first. For a Nitro app, use its existing development and build commands. For a standalone backend, use `dev:vultro` and `build:vultro` if configured.",
  "- Read the ready backend's `backendUrl` from `.vultro/agent/status.json` and keep its path prefix. After a change, check `/health`, then verify the affected reads, writes, or UI flow.",
  "- `vultro mcp` is read-only by default. Test writes with isolated local data and explicitly enable write tools. Do not commit admin tokens or local databases.",
  "",
  "### Project skills",
  "",
  "- [vultro-dev](.agents/skills/vultro-dev/SKILL.md): Start and verify the local backend, check service status, and connect to MCP.",
  "- [vultro-functions](.agents/skills/vultro-functions/SKILL.md): Update Convex functions, schemas, and generated types.",
  end,
].join("\n");

const skills = {
  "vultro-dev": `---
name: vultro-dev
description: Start and verify a local Vultro backend, troubleshoot Nitro or standalone deployments, and connect to Vultro MCP.
---

${skillMarker}

# Local Vultro development

1. Check \`package.json\`. If it has a \`dev:vultro\` script, run it and use the frontend's own development command separately. For an app with the Nitro module, use its existing development command.
2. For a standalone backend, use \`vultro dev --bun\`, \`vultro dev --node\`, or \`vultro dev --cloudflare\` to match the project. The Cloudflare target uses Miniflare with separate Durable Object and R2 data.
3. Read \`.vultro/agent/status.json\`. Check for \`ready: true\` and \`stopped: false\`, then use its \`backendUrl\` without adding a second mount prefix. Check \`<backendUrl>/health\` before testing changes.
4. Run \`vultro mcp\` to discover the backend. Start with \`status\`, then use \`function_spec\`, \`run_query\`, or \`logs\` as needed. Pass the full backend URL via \`--url\` if discovery fails. Enable \`--writes\` only when intentionally testing local writes.
5. If the change affects the build, run the project's build script. For a standalone backend, prefer \`build:vultro\`. Run Bun or Node builds with \`vultro start\`; the Cloudflare build produces a Worker and Wrangler configuration.
`,
  "vultro-functions": `---
name: vultro-functions
description: Update Convex queries, mutations, actions, schemas, or components and regenerate and verify the API in a Vultro project.
---

${skillMarker}

# Convex functions and schemas

1. Read \`convex/schema.ts\`, the relevant function modules, and nearby tests. Follow the existing function builders, validators, and visibility conventions.
2. Make sure frontend calls match the function declarations. When changing schemas or required arguments, account for existing documents and callers. Do not hide runtime validation errors with type assertions.
3. Run the project's \`codegen\` script, or run \`vultro codegen\` from the project root. The CLI writes \`convex/_generated/\`; do not edit it by hand.
4. Run the project's type checks and relevant tests, then verify the affected calls against the local backend. For read-only debugging, use MCP's \`function_spec\`, \`schema\`, and \`run_query\`.
`,
};

/** 记录本次写入的相对路径和需要手动合并的文件。 */
export interface AgentRulesResult {
  files: string[];
  warnings: string[];
}

/** 写入或刷新受管内容；已有技能若无生成标记则保留。 */
export function writeAgentRules(rootDir: string): AgentRulesResult {
  const result: AgentRulesResult = { files: [], warnings: [] };
  const write = (file: string, content: string, existing?: string) => {
    if (content === existing) return;
    const path = join(rootDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
    result.files.push(file);
  };
  const preserve = (file: string) =>
    result.warnings.push(
      `Keeping existing ${file}; merge the Vultro rules manually if needed.`,
    );

  const agents = readExisting(rootDir, "AGENTS.md");
  const newline = agents?.includes("\r\n") ? "\r\n" : "\n";
  const block = projectRules.replaceAll("\n", newline);
  const from = agents?.indexOf(start) ?? -1;
  const to = agents?.indexOf(end) ?? -1;
  if (agents === undefined) {
    write("AGENTS.md", `# AGENTS.md\n\n${block}\n`);
  } else if (from < 0 && to < 0) {
    // 追加时保留已有文件的内容和换行风格。
    const separator = !agents
      ? ""
      : agents.endsWith(newline)
        ? newline
        : newline.repeat(2);
    write("AGENTS.md", agents + separator + block + newline, agents);
  } else if (
    from >= 0 &&
    to > from &&
    agents.lastIndexOf(start) === from &&
    agents.lastIndexOf(end) === to
  ) {
    write(
      "AGENTS.md",
      agents.slice(0, from) + block + agents.slice(to + end.length),
      agents,
    );
  } else {
    preserve("AGENTS.md");
  }

  for (const [name, content] of Object.entries(skills)) {
    const file = `.agents/skills/${name}/SKILL.md`;
    const existing = readExisting(rootDir, file);
    if (existing !== undefined && !existing.split(/\r?\n/).includes(skillMarker))
      preserve(file);
    else write(file, content, existing);
  }
  return result;
}

/** 文件不存在时返回 undefined；真实读取错误由命令报告。 */
function readExisting(rootDir: string, file: string): string | undefined {
  const path = join(rootDir, file);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/** `vultro rules [directory]` 单独刷新已初始化项目的 Agent 文件。 */
export function runRulesCommand(options: CliOptions): number {
  try {
    const rootDir = findProjectDir(options.dir);
    const result = writeAgentRules(rootDir);
    if (options.json) {
      console.log(JSON.stringify({ ok: true, rootDir, ...result }, null, 2));
    } else {
      for (const file of result.files) console.log(`✓ ${file}`);
      for (const warning of result.warnings) console.warn(`! ${warning}`);
      if (result.files.length === 0 && result.warnings.length === 0) {
        console.log("Vultro agent rules are up to date.");
      }
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json)
      console.log(JSON.stringify({ ok: false, error: message }, null, 2));
    else console.error(`✗ ${message}`);
    return 1;
  }
}
