/**
 * MySQL driver entry.
 *
 * The driver dependency is installed inside `@vultro/docstore-mysql`; runtime
 * packages and tests never declare `mysql2` themselves, so only projects that
 * actually choose the MySQL document store pull the driver in.
 */
export { default } from "mysql2/promise";
