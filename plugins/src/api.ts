import { createClient } from "@moonrake/plugin/react";
import type plugin from "./plugin.ts";

export const api = createClient<typeof plugin>();
