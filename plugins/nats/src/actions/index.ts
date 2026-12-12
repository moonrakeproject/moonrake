import {
  createNatsMiddleware,
  type NatsMiddlewareArgs,
} from "../middleware.ts";
import { createStreamsActions } from "./streams/index.ts";
import { createSubjectsActions } from "./subjects/index.ts";

export function createNatsActions(args: NatsMiddlewareArgs = {}) {
  const { withNats, withJetStream } = createNatsMiddleware(args);
  return {
    streams: createStreamsActions(withJetStream),
    subjects: createSubjectsActions(withNats),
  };
}

export const { streams, subjects } = createNatsActions();
