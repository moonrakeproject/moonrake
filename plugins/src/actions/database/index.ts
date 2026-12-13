import { backups } from "./backups/index.ts";
import { sql } from "./sql/index.ts";
import { tables } from "./tables/index.ts";

export const actions = { sql, tables, backups };
