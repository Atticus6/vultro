/**
 * Test processes print Chinese by default.
 *
 * The CLI's real default is English; many existing tests assert on Chinese
 * diagnostics (schema validation, codegen results, ...), and converting them
 * one by one would bury the actual behavior assertions. So `VULTRO_LANG=zh` is
 * set before the test process starts, and `cli.test.ts` separately checks the
 * default English behavior and the `--lang` switch with an English env.
 */
process.env.VULTRO_LANG ??= "zh";
