import type { WithPg } from "../../middleware.ts";
import { createTablesBrowseAction } from "./browse.ts";
import { createTablesListAction } from "./list.ts";

export function createTablesActions(withPg: WithPg) {
  return {
    list: createTablesListAction(withPg),
    browse: createTablesBrowseAction(withPg),
  };
}
