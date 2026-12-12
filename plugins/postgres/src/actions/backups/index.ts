import type { WithK8sJobs } from "../../middleware.ts";
import { createBackupsCreateAction } from "./create.ts";
import { createBackupsListAction } from "./list.ts";

export function createBackupsActions(withK8sJobs: WithK8sJobs) {
  return {
    create: createBackupsCreateAction(withK8sJobs),
    list: createBackupsListAction(withK8sJobs),
  };
}
