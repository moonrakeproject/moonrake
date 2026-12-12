import { execute } from "./sql/execute.ts";
import { query } from "./sql/query.ts";
import { sizes } from "./tables/sizes.ts";

export const actions = {
  sql: { query, execute },
  tables: { sizes },
};
