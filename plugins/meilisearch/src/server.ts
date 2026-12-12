import { createPluginServer } from "@moonrake/plugin/server";
import { migrations } from "./migrations/index.ts";
import { plugin } from "./plugin.ts";

const port = Number(process.env["PORT"] ?? 8080);
const host = process.env["HOST"] ?? "0.0.0.0";

const server = createPluginServer({ plugin, migrations });
const address = await server.listen(port, host);
console.log(`${plugin.name} backend listening on ${address.url}`);
