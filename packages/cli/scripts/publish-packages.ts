/** 在 Release Action 中按依赖顺序发布，处理 npm 首次创建包时的短暂冲突。 */
import { resolve } from "node:path";

const packages = ["core", "cli", "nitro", "test", "devtools", "vultro"];
const retryDelays = [5_000, 10_000, 20_000, 40_000, 60_000, 0];

/** 用精确版本判断是否已发布；首次创建时出现的 0.0.0-stage 占位版本不算成功。 */
async function isPublished(url: string): Promise<boolean> {
  const response = await fetch(url, { headers: { "Cache-Control": "no-cache" } });
  if (response.ok) return true;
  if (response.status === 404) return false;
  throw new Error(`查询 ${url} 失败：HTTP ${response.status}`);
}

for (const name of packages) {
  const directory = resolve(import.meta.dir, "../..", name);
  const pkg: { name: string; version: string } = await Bun.file(
    resolve(directory, "package.json"),
  ).json();
  const versionUrl = `https://registry.npmjs.org/${encodeURIComponent(pkg.name)}/${pkg.version}`;
  const label = `${pkg.name}@${pkg.version}`;
  let submitted = false;

  for (const delay of retryDelays) {
    if (await isPublished(versionUrl)) {
      console.log(`${label} 已在 npm 上可用`);
      break;
    }

    // 请求成功后等待该版本可安装，期间不重复提交，也不提前发布依赖它的包。
    if (!submitted) {
      const result = await Bun.$`bun publish --access public`
        .cwd(directory)
        .quiet()
        .nothrow();
      submitted = result.exitCode === 0;
      if (!submitted) {
        const output = result.stdout.toString() + result.stderr.toString();
        // 只重试明确的冲突。权限或包内容错误应立即中止。
        if (!delay || !output.includes("409 Conflict")) {
          throw new Error(`${label} 发布失败：\n${output}`);
        }
        console.log(`${label} 遇到 npm 409，${delay / 1_000} 秒后重新检查`);
      }
    }
    if (!delay) throw new Error(`${label} 已提交，但目标版本仍不可安装`);
    await Bun.sleep(delay);
  }
}
