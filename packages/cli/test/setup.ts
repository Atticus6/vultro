/**
 * 测试进程默认输出中文。
 *
 * CLI 真实默认语言是英文；为便于断言中文诊断，测试启动前固定 `VULTRO_LANG=zh`。
 * 这里用强制赋值而不是 ??=，避免外层 shell 的 `VULTRO_LANG=en` 影响测试结果。
 */
process.env.VULTRO_LANG = "zh";
