import { actions as appActions } from "./app/index.ts";
import { actions as clickhouseActions } from "./clickhouse/index.ts";
import { actions as databaseActions } from "./database/index.ts";
import { actions as keycloakActions } from "./keycloak/index.ts";
import { actions as kvActions } from "./kv/index.ts";
import { actions as meilisearchActions } from "./meilisearch/index.ts";
import { actions as natsActions } from "./nats/index.ts";
import { actions as objectStorageActions } from "./object-storage/index.ts";

export const actions = {
  app: appActions,
  database: databaseActions,
  kv: kvActions,
  nats: natsActions,
  clickhouse: clickhouseActions,
  meilisearch: meilisearchActions,
  objectStorage: objectStorageActions,
  keycloak: keycloakActions,
};
