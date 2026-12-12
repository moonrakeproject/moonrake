import type { WithJetStream } from "../../middleware.ts";
import { createStreamsConsumersAction } from "./consumers.ts";
import { createStreamsCreateAction } from "./create.ts";
import { createStreamsListAction } from "./list.ts";

export function createStreamsActions(withJetStream: WithJetStream) {
  return {
    list: createStreamsListAction(withJetStream),
    consumers: createStreamsConsumersAction(withJetStream),
    create: createStreamsCreateAction(withJetStream),
  };
}
