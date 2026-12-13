import { del } from "./keys/del.ts";
import { get as getKey } from "./keys/get.ts";
import { scan } from "./keys/scan.ts";
import { set } from "./keys/set.ts";
import { get as getStats } from "./stats/get.ts";

export const actions = {
  keys: {
    scan,
    get: getKey,
    set,
    del,
  },
  stats: {
    get: getStats,
  },
};
