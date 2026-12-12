import { deleteKey } from "./keys/delete.ts";
import { getKey } from "./keys/get.ts";
import { scanKeys } from "./keys/scan.ts";
import { setKey } from "./keys/set.ts";
import { stats } from "./stats/get.ts";

export { deleteKey, getKey, scanKeys, setKey, stats };

export const actions = {
  scanKeys,
  getKey,
  setKey,
  deleteKey,
  stats,
};
