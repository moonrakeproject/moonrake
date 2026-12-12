import { add } from "./documents/add.ts";
import { del } from "./documents/del.ts";
import { search } from "./documents/search.ts";
import { create } from "./indexes/create.ts";
import { list } from "./indexes/list.ts";
import { settings } from "./indexes/settings.ts";

export const actions = {
  indexes: {
    list,
    create,
    settings,
  },
  documents: {
    search,
    add,
    del,
  },
};
