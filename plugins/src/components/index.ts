import { app } from "./app/index.ts";
import { clickhouse } from "./clickhouse/index.ts";
import { keycloak } from "./keycloak/index.ts";
import { meilisearch } from "./meilisearch/index.ts";
import { nats } from "./nats/index.ts";
import { postgres } from "./postgres/index.ts";
import { seaweedfs } from "./seaweedfs/index.ts";
import { valkey } from "./valkey/index.ts";

export const components = {
  app,
  postgres,
  valkey,
  nats,
  clickhouse,
  meilisearch,
  seaweedfs,
  keycloak,
};
