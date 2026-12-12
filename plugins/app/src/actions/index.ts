import { deploy } from "./deployments/deploy.ts";
import { listDeployments } from "./deployments/list.ts";
import { rollback } from "./deployments/rollback.ts";
import { getStatus } from "./runtime/get-status.ts";
import { scale } from "./runtime/scale.ts";

export { deploy, getStatus, listDeployments, rollback, scale };

export const actions = {
  getStatus,
  listDeployments,
  deploy,
  scale,
  rollback,
};
