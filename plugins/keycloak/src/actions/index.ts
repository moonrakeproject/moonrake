import { create as createClient } from "./clients/create.ts";
import { del as delClient } from "./clients/del.ts";
import { list as listClients } from "./clients/list.ts";
import { create as createRealm } from "./realms/create.ts";
import { list as listRealms } from "./realms/list.ts";
import { create as createUser } from "./users/create.ts";
import { del as delUser } from "./users/del.ts";
import { list as listUsers } from "./users/list.ts";

export const actions = {
  realms: {
    list: listRealms,
    create: createRealm,
  },
  users: {
    list: listUsers,
    create: createUser,
    del: delUser,
  },
  clients: {
    list: listClients,
    create: createClient,
    del: delClient,
  },
};
