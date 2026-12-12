import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { echo } from "./component.ts";

const infoOutputSchema = z.object({
  project: z.string(),
  environment: z.string(),
  namespace: z.string(),
  component: z.string(),
  componentType: z.string(),
  actor: z.object({
    user: z.string(),
    groups: z.array(z.string()),
  }),
  settings: z.record(z.string(), z.unknown()),
  outputs: z.record(z.string(), z.string()),
});

const reloadOutputSchema = z.object({
  reloaded: z.boolean(),
  component: z.string(),
  actor: z.string(),
});

const pingInputSchema = z.object({
  note: z.string().optional(),
});

const pingOutputSchema = z.object({
  pong: z.boolean(),
  note: z.string(),
  component: z.string(),
  actor: z.string(),
});

const eventsInputSchema = z.object({
  prefix: z.string().optional(),
});

const eventItemSchema = z.object({
  seq: z.number().int(),
  component: z.string(),
  message: z.string(),
});

export const plugin = definePlugin({
  name: "echo",
  displayName: "Echo",
  description:
    "Self-contained E2E fixture plugin testing all platform contracts",
  version: "1.0.0",
  backend: {
    image: "moonrake-e2e-echo-backend:1.0.0",
    port: 8080,
    healthPath: "/healthz",
  },
  components: {
    echo,
  },
  actions: {
    info: echo.query
      .role("viewer")
      .displayName("Echo Info")
      .description(
        "Return resolved settings, outputs, actor, and component info",
      )
      .output(infoOutputSchema)
      .handler(async ({ ctx }) => ({
        project: ctx.project,
        environment: ctx.environment,
        namespace: ctx.namespace,
        component: ctx.component,
        componentType: ctx.componentType,
        actor: {
          user: ctx.actor.user,
          groups: [...ctx.actor.groups],
        },
        settings: { ...ctx.settings },
        outputs: { ...ctx.outputs },
      })),

    reload: echo.mutation
      .role("deployer")
      .displayName("Reload Echo")
      .description("Deployer-level mutating action for RBAC verification")
      .output(reloadOutputSchema)
      .handler(async ({ ctx }) => ({
        reloaded: true,
        component: ctx.component,
        actor: ctx.actor.user,
      })),

    ping: echo.mutation
      .role("editor")
      .displayName("Ping Echo")
      .description("Editor-level mutating action for RBAC verification")
      .input(pingInputSchema)
      .output(pingOutputSchema)
      .handler(async ({ ctx, input }) => ({
        pong: true,
        note: input.note ?? "pong",
        component: ctx.component,
        actor: ctx.actor.user,
      })),

    events: echo.stream
      .role("viewer")
      .displayName("Echo Events")
      .description("Emit 3 SSE events for streaming action verification")
      .input(eventsInputSchema)
      .output(eventItemSchema)
      .handler(async function* ({ ctx, input }) {
        const prefix = input.prefix ?? "event";
        for (let seq = 1; seq <= 3; seq += 1) {
          if (ctx.signal.aborted) {
            break;
          }
          yield {
            event: "tick",
            data: {
              seq,
              component: ctx.component,
              message: `${prefix}-${seq}`,
            },
          };
        }
      }),
  },
  permissions: [
    {
      apiGroups: [""],
      resources: ["configmaps"],
      verbs: ["get", "list"],
    },
  ],
});

export default plugin;
