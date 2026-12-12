import { deploy } from "./deployments/deploy.ts";
import { list } from "./deployments/list.ts";
import { rollback } from "./deployments/rollback.ts";
import { scale } from "./runtime/scale.ts";
import { status } from "./runtime/status.ts";

export const actions = {
  runtime: {
    status,
    scale,
  },
  deployments: {
    list,
    deploy,
    rollback,
  },
};
