import type { WithPg } from "../../middleware.ts";
import { createSqlExecuteAction } from "./execute.ts";
import { createSqlQueryAction } from "./query.ts";

export function createSqlActions(withPg: WithPg) {
  return {
    query: createSqlQueryAction(withPg),
    execute: createSqlExecuteAction(withPg),
  };
}
