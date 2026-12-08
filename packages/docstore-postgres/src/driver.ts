/**
 * Postgres driver entry.
 *
 * The driver dependency is installed inside `@vultro/docstore-postgres`; runtime
 * packages and tests never declare `pg` themselves, so only projects that
 * actually choose the Postgres document store pull the driver in.
 */
export { Client } from "pg";
