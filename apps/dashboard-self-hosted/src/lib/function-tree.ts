/**
 * Functions 页的函数树构建。
 *
 * Convex 的树按**目录**分组：模块 `tools/toEmployee` 显示为 `tools` 文件夹，
 * 叶子是 `toEmployee:updateStus`；根模块 `demo` 显示为 `demo` 文件夹，
 * 叶子是函数名。这里保持纯函数，便于直接测试。
 */

/** 函数树需要的最小函数信息。 */
export interface FunctionEntry {
  path: string;
  component: string | null;
  moduleName: string;
  name: string;
  udfType: string;
  visibility: string;
}

/** 文件夹里的叶子；`label` 是相对目录显示的名字。 */
export interface FunctionLeaf extends FunctionEntry {
  label: string;
}

/** 一个目录节点。 */
export interface FunctionFolder {
  name: string;
  path: string;
  folders: FunctionFolder[];
  entries: FunctionLeaf[];
}

/** 按模块目录构建树。 */
export function buildFunctionFolders(entries: FunctionEntry[]): FunctionFolder {
  const root: FunctionFolder = { name: "", path: "", folders: [], entries: [] };
  for (const entry of entries) {
    const parts = entry.moduleName.split("/").filter(Boolean);
    const folderParts = parts.length > 1 ? parts.slice(0, -1) : parts;
    let cursor = root;
    for (const part of folderParts) {
      let next = cursor.folders.find((folder) => folder.name === part);
      if (!next) {
        next = {
          name: part,
          path: cursor.path ? cursor.path + "/" + part : part,
          folders: [],
          entries: [],
        };
        cursor.folders.push(next);
      }
      cursor = next;
    }
    const file = parts.length > 1 ? parts[parts.length - 1]! : "";
    cursor.entries.push({
      ...entry,
      label: file ? file + ":" + entry.name : entry.name,
    });
  }
  const sort = (folder: FunctionFolder) => {
    folder.folders.sort((left, right) => left.name.localeCompare(right.name));
    folder.entries.sort((left, right) => left.label.localeCompare(right.label));
    folder.folders.forEach(sort);
  };
  sort(root);
  return root;
}
