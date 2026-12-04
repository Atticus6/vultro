/**
 * MySQL 驱动入口。
 *
 * 驱动依赖安装在 `@vultro/docstore-mysql` 内，运行时包 / 测试不直接声明
 * `mysql2`。这样只有真正选择 MySQL 文档存储的项目才会引入驱动。
 */
export { default } from "mysql2/promise";
