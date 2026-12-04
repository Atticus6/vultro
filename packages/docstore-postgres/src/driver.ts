/**
 * Postgres 驱动入口。
 *
 * 驱动依赖安装在 `@vultro/docstore-postgres` 内，运行时包 / 测试不直接
 * 声明 `pg`。这样只有真正选择 Postgres 文档存储的项目才会引入驱动。
 */
export { Client } from "pg";
