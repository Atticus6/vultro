/**
 * 测试进程默认使用中文输出。
 *
 * CLI 的正式默认语言是英文；但现有测试大量断言中文诊断（schema 校验、
 * codegen 结果等），逐个改成英文会淹没真正的行为断言。这里在测试进程
 * 启动前设置 `VULTRO_LANG=zh`，并在 `cli.test.ts` 里单独用英文 env 测试
 * 默认英文行为与 `--lang` 切换。
 */
process.env.VULTRO_LANG ??= "zh";
