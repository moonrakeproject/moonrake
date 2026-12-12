import { actions as appActions } from "./app/index.ts";
import { actions as clickhouseActions } from "./clickhouse/index.ts";
import { actions as keycloakActions } from "./keycloak/index.ts";
import { actions as meilisearchActions } from "./meilisearch/index.ts";
import { actions as natsActions } from "./nats/index.ts";
import { actions as postgresActions } from "./postgres/index.ts";
import { actions as seaweedfsActions } from "./seaweedfs/index.ts";
import { actions as valkeyActions } from "./valkey/index.ts";

export const actions = {
  app: appActions,
  postgres: postgresActions,
  valkey: valkeyActions,
  nats: natsActions,
  clickhouse: clickhouseActions,
  meilisearch: meilisearchActions,
  seaweedfs: seaweedfsActions,
  keycloak: keycloakActions,
};
