import type { WithNats } from "../../middleware.ts";
import { createSubjectsPublishAction } from "./publish.ts";
import { createSubjectsWatchAction } from "./watch.ts";

export function createSubjectsActions(withNats: WithNats) {
  return {
    publish: createSubjectsPublishAction(withNats),
    watch: createSubjectsWatchAction(withNats),
  };
}
