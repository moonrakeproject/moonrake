import { app } from "./app/index.ts";
import { clickhouse } from "./clickhouse/index.ts";
import { database } from "./database/index.ts";
import { keycloak } from "./keycloak/index.ts";
import { kv } from "./kv/index.ts";
import { meilisearch } from "./meilisearch/index.ts";
import { nats } from "./nats/index.ts";
import { objectStorage } from "./object-storage/index.ts";

export const components = {
  app,
  database,
  kv,
  nats,
  clickhouse,
  meilisearch,
  "object-storage": objectStorage,
  keycloak,
};
