import {
  createPostgresMiddleware,
  type PostgresMiddlewareArgs,
} from "../middleware.ts";
import { createBackupsActions } from "./backups/index.ts";
import { createSqlActions } from "./sql/index.ts";
import { createTablesActions } from "./tables/index.ts";

export function createPostgresActions(args: PostgresMiddlewareArgs = {}) {
  const { withPg, withK8sJobs } = createPostgresMiddleware(args);
  return {
    sql: createSqlActions(withPg),
    tables: createTablesActions(withPg),
    backups: createBackupsActions(withK8sJobs),
  };
}

export const { sql, tables, backups } = createPostgresActions();
