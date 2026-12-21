/** 生成项目级 AGENTS.md 和 Vultro 技能，保留用户自定义规则。 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CliOptions } from "./args.ts";
import { localize } from "./i18n.ts";
import { findProjectDir } from "./project.ts";

const start = "<!-- vultro:agents:start -->";
const end = "<!-- vultro:agents:end -->";
const skillMarker = "<!-- vultro:generated-skill -->";

const projectRules = [
  start,
  "## Vultro 后端",
  "",
  "- Convex schema、函数与组件位于 `convex/`。修改后运行 `vultro codegen`，不要手改 `convex/_generated/`。",
  "- 先查看 `package.json` 和 `nitro.config.*`。已有 Nitro 模块的项目使用原有开发和构建命令；独立后端使用 `dev:vultro`、`build:vultro` 脚本（如已配置）。",
  "- 从 `.vultro/agent/status.json` 获取已就绪后端的 `backendUrl`，保留路径前缀。修改后验证 `/health`，再验证实际受影响的读写或页面流程。",
  "- `vultro mcp` 默认只读；需要测试写操作时使用隔离的本地数据，并显式启用写工具。不要提交管理 token 或本地数据库。",
  "",
  "### 项目技能",
  "",
  "- [vultro-dev](.agents/skills/vultro-dev/SKILL.md)：启动和验证本地后端、读取服务状态、连接 MCP。",
  "- [vultro-functions](.agents/skills/vultro-functions/SKILL.md)：修改 Convex 函数、schema 和生成类型。",
  end,
].join("\n");

const skills = {
  "vultro-dev": `---
name: vultro-dev
description: 启动和验证 Vultro 本地后端、排查 Nitro 或独立服务、连接 Vultro MCP 时使用。
---

${skillMarker}

# Vultro 本地开发

1. 查看 \`package.json\`。有 \`dev:vultro\` 时先运行该脚本，前端仍用项目自己的命令；有 Nitro 模块时使用项目原有开发命令。
2. 独立启动时可用 \`vultro dev --bun\`、\`vultro dev --node\` 或 \`vultro dev --cloudflare\`，与目标项目选择一致。Cloudflare 在 Miniflare 中运行，使用单独的 DO 和 R2 数据。
3. 读取 \`.vultro/agent/status.json\`，确认 \`ready: true\`、\`stopped: false\`，并使用其中的 \`backendUrl\`。它可能包含 \`/convex\` 前缀；不要重复拼接。用 \`<backendUrl>/health\` 验证服务。
4. 使用 \`vultro mcp\` 自动发现本地服务，先查 \`status\`，再按需用 \`function_spec\`、\`run_query\` 或 \`logs\` 定位问题。必要时通过 \`--url\` 指定后端完整地址。有意验证本地写操作时才启用 \`--writes\`。
5. 若改动影响构建，运行项目已有的构建脚本。独立后端优先使用 \`build:vultro\`；Bun 和 Node 产物可用 \`vultro start\`，Cloudflare 构建生成 Worker 和 Wrangler 配置。
`,
  "vultro-functions": `---
name: vultro-functions
description: 修改 Vultro 项目的 Convex query、mutation、action、schema 或组件，重新生成并验证 API 时使用。
---

${skillMarker}

# Convex 函数与 schema

1. 查看 \`convex/schema.ts\`、对应函数模块和邻近测试，沿用现有的函数构建器、参数校验和可见性约定。
2. 确认前端调用与函数声明匹配；修改 schema 或必填参数时，考虑已有文档和调用方。不要用类型断言掩盖运行时校验错误。
3. 运行项目的 \`codegen\` 脚本，或在项目根目录运行 \`vultro codegen\`。\`convex/_generated/\` 由 CLI 写入，不要手工修改。
4. 运行项目已有的类型检查和相关测试，再用本地后端验证实际调用。只读问题可使用 MCP 的 \`function_spec\`、\`schema\` 和 \`run_query\`。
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
      localize(
        `Keeping existing ${file}; merge the Vultro rules manually if needed.`,
        `保留现有 ${file}，如有需要请手动合并 Vultro 规则。`,
      ),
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
        console.log(
          localize("Vultro agent rules are up to date.", "Vultro Agent 规则已是最新。"),
        );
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
