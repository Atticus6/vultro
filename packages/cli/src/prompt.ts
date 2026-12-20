#!/usr/bin/env bun
/**
 * 轻量交互式命令行提示。
 *
 * 基于 `@clack/prompts` 提供方向键选择的终端 UI：
 * - 文案跟随 CLI 当前语言（`localize`）；
 * - 用户取消（Ctrl+C / Esc）统一转成 `PromptAbortedError`，由命令入口返回 130；
 * - `parseSelectInput` / `parseConfirmInput` 保留为纯函数，便于单元测试与脚本环境复用。
 */
import {
  confirm as clackConfirm,
  isCancel,
  select as clackSelect,
  text as clackText,
} from "@clack/prompts";

/** 可选项配置；调用时也允许直接传字符串值。 */
export interface PromptChoice<T extends string> {
  /** 选项真实值。 */
  value: T;
  /** 展示给用户的补充说明。 */
  description?: string;
}

/** 交互提示接口，便于在测试或特殊环境注入假实现。 */
export interface Prompter {
  /** 读取一行文本；空输入时返回默认值。 */
  text(message: string, defaultValue: string): Promise<string>;
  /** 从固定选项中选择。 */
  select<T extends string>(
    message: string,
    choices: readonly (T | PromptChoice<T>)[],
    defaultValue: T,
  ): Promise<T>;
  /** 是 / 否确认。 */
  confirm(message: string, defaultValue: boolean): Promise<boolean>;
  /** 释放交互资源；第三方库内部自己管理生命周期，这里保留空实现以兼容接口。 */
  close(): void;
}

/** 用户取消交互时抛出的错误。 */
export class PromptAbortedError extends Error {
  constructor() {
    super("Prompt aborted");
    this.name = "PromptAbortedError";
  }
}

/** 判断当前进程是否适合展示交互提示（stdin 和 stdout 都是 TTY）。 */
export function isInteractiveTerminal(
  stdin: { isTTY?: boolean } = process.stdin,
  stdout: { isTTY?: boolean } = process.stdout,
): boolean {
  return Boolean(stdin.isTTY && stdout.isTTY);
}

/** 把字符串或选项对象归一化成统一的选项形状。 */
function normalizeChoice<T extends string>(
  choice: T | PromptChoice<T>,
): PromptChoice<T> {
  return typeof choice === "string" ? { value: choice } : choice;
}

/**
 * 解析选择输入。
 *
 * 返回 undefined 表示输入无效，由调用方决定重新询问：
 * - 空字符串使用默认值；
 * - 数字按 1-based 序号匹配；
 * - 非数字按选项值忽略大小写匹配。
 */
export function parseSelectInput<T extends string>(
  raw: string,
  choices: readonly (T | PromptChoice<T>)[],
  defaultValue: T,
): T | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") return defaultValue;

  const items = choices.map(normalizeChoice);
  if (/^\d+$/.test(normalized)) {
    const index = Number(normalized) - 1;
    return index >= 0 && index < items.length ? items[index]!.value : undefined;
  }
  return items.find((item) => item.value.toLowerCase() === normalized)?.value;
}

/**
 * 解析确认输入。
 *
 * 空输入返回默认值；无法识别时返回 undefined 表示重新询问。
 */
export function parseConfirmInput(
  raw: string,
  defaultValue: boolean,
): boolean | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") return defaultValue;
  if (normalized === "y" || normalized === "yes") return true;
  if (normalized === "n" || normalized === "no") return false;
  return undefined;
}

/** 基于 @clack/prompts 的终端交互实现。 */
class ClackPrompter implements Prompter {
  async text(message: string, defaultValue: string): Promise<string> {
    const value = await clackText({
      message,
      initialValue: defaultValue,
      placeholder: defaultValue,
      defaultValue,
    });
    if (isCancel(value)) throw new PromptAbortedError();
    const trimmed = String(value ?? "").trim();
    return trimmed.length > 0 ? trimmed : defaultValue;
  }

  async select<T extends string>(
    message: string,
    choices: readonly (T | PromptChoice<T>)[],
    defaultValue: T,
  ): Promise<T> {
    const items = choices.map(normalizeChoice);
    // @clack/prompts 的 Option<T> 是条件类型，泛型参数写 string 最稳定；
    // 选项值一定来自上面的 items，因此返回后可以安全收窄回 T。
    const value = await clackSelect<string>({
      message,
      options: items.map((item) => ({
        value: item.value,
        label: item.value,
        ...(item.description ? { hint: item.description } : {}),
      })),
      initialValue: defaultValue,
    });
    if (isCancel(value)) throw new PromptAbortedError();
    return value as T;
  }

  async confirm(message: string, defaultValue: boolean): Promise<boolean> {
    const value = await clackConfirm({ message, initialValue: defaultValue });
    if (isCancel(value)) throw new PromptAbortedError();
    return Boolean(value);
  }

  close(): void {
    // @clack/prompts 每次调用自行创建并关闭内部 readline，无需额外清理。
  }
}

/** 创建绑定到当前进程 stdin/stdout 的交互提示实现。 */
export function createPrompter(): Prompter {
  return new ClackPrompter();
}
