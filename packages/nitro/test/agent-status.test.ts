/** agent-status 状态文件与跨进程锁的回归测试。 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentStatusPath,
  readAgentStatus,
  writeAgentStatus,
  writeAgentStatusIfOwner,
} from "../src/agent-status.ts";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

function createRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "vultro-agent-status-"));
  roots.push(root);
  return root;
}

describe("agent-status", () => {
  test("只有当前所有者可以写入停止状态", () => {
    const root = createRoot();
    writeAgentStatus(root, { pid: 111, ready: true, stopped: false });

    expect(
      writeAgentStatusIfOwner(root, 222, { ready: false, stopped: true }),
    ).toBe(false);
    expect(readAgentStatus(root)).toMatchObject({
      pid: 111,
      ready: true,
      stopped: false,
    });

    expect(
      writeAgentStatusIfOwner(root, 111, { ready: false, stopped: true }),
    ).toBe(true);
    expect(readAgentStatus(root)).toMatchObject({
      pid: 111,
      ready: false,
      stopped: true,
    });
    expect(existsSync(`${agentStatusPath(root)}.lock`)).toBe(false);
  });

  test("字段类型损坏时忽略状态文件并允许重新写入", () => {
    const root = createRoot();
    mkdirSync(join(root, ".vultro", "agent"), { recursive: true });
    writeFileSync(
      agentStatusPath(root),
      JSON.stringify({ statusVersion: 1, pid: 123, ready: "false" }),
      "utf8",
    );
    expect(readAgentStatus(root)).toBeUndefined();
    expect(writeAgentStatusIfOwner(root, 123, { stopped: true })).toBe(false);

    writeAgentStatus(root, { pid: 123, ready: true, stopped: false });
    expect(readAgentStatus(root)).toMatchObject({
      pid: 123,
      ready: true,
      stopped: false,
    });
  });

  test("同 PID 的旧实例不能覆盖新实例状态", () => {
    const root = createRoot();
    writeAgentStatus(root, {
      pid: 77,
      startedAt: "new-instance",
      ready: true,
      stopped: false,
    });
    expect(
      writeAgentStatusIfOwner(
        root,
        77,
        { ready: false, stopped: true },
        "old-instance",
      ),
    ).toBe(false);
    expect(readAgentStatus(root)).toMatchObject({
      startedAt: "new-instance",
      ready: true,
      stopped: false,
    });
    expect(
      writeAgentStatusIfOwner(
        root,
        77,
        { ready: false, stopped: true },
        "new-instance",
      ),
    ).toBe(true);
  });
});
