import assert from "node:assert/strict";
import * as http from "node:http";
import { describe, it } from "node:test";
import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import {
  createDisabledPlatformClient,
  createHttpPlatformClient,
  defineComponent,
  definePlugin,
  PluginError,
} from "../dist/index.js";
import {
  createMemoryPlatform,
  createTestCaller,
  createTestServer,
} from "../dist/test.js";

function buildPlatformPlugin() {
  const app = defineComponent({
    displayName: "App",
    workload: {
      kind: "stateless",
      image: "{{ .Settings.image }}",
      replicas: "{{ .Settings.replicas }}",
    },
    settings: z.object({
      image: z.string().default("nginx:1.27-alpine"),
      replicas: z.number().int().min(0).default(1),
    }),
  });

  return definePlugin({
    name: "app-platform-test",
    version: "1.0.0",
    capabilities: ["component:read", "component:write", "jobs:run"],
    components: { app },
    actions: {
      status: app.query.handler(async ({ ctx }) =>
        ctx.platform.component.status(),
      ),
      revisions: app.query.handler(async ({ ctx }) =>
        ctx.platform.component.revisions(),
      ),
      updateImage: app.mutation
        .input(z.object({ image: z.string().min(1) }))
        .handler(async ({ ctx, input }) => {
          await ctx.platform.component.updateSettings({ image: input.image });
          return { ok: true };
        }),
      rollback: app.mutation
        .input(z.object({ revision: z.number().int().min(1) }))
        .handler(async ({ ctx, input }) =>
          ctx.platform.component.rollback(input.revision),
        ),
      runBackup: app.mutation
        .input(z.object({ name: z.string().optional(), image: z.string() }))
        .handler(async ({ ctx, input }) =>
          ctx.platform.jobs.run({
            name: input.name,
            image: input.image,
            command: ["pg_dump"],
            labels: { kind: "backup" },
          }),
        ),
      listJobs: app.query.handler(async ({ ctx }) => ctx.platform.jobs.list()),
    },
  });
}

describe("PluginPlatformClient", () => {
  it("throws FORBIDDEN when platform capability is disabled or URL/token is missing", async () => {
    const disabledClients = [
      createDisabledPlatformClient(),
      createHttpPlatformClient({ baseUrl: "", token: "tok" }),
      createHttpPlatformClient({
        baseUrl: "http://127.0.0.1:9999",
        token: " ",
      }),
    ];

    for (const client of disabledClients) {
      await assert.rejects(
        () => client.component.status(),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === "FORBIDDEN" &&
          err.message ===
            "Platform capability is not available for this plugin",
      );
      await assert.rejects(
        () => client.component.revisions(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.component.updateSettings({ image: "v2" }),
        (err: unknown) =>
          err instanceof PluginError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.component.rollback(1),
        (err: unknown) =>
          err instanceof PluginError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.jobs.run({ image: "busybox:1.36" }),
        (err: unknown) =>
          err instanceof PluginError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () => client.jobs.list(),
        (err: unknown) =>
          err instanceof PluginError && err.code === "FORBIDDEN",
      );
    }
  });

  it("calls all platform HTTP endpoints with Bearer auth and maps HTTP errors", async () => {
    const requests: Array<{
      method: string;
      path: string;
      auth: string | undefined;
      body: string;
    }> = [];

    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
        );
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({
        method: req.method ?? "GET",
        path: url.pathname,
        auth: req.headers.authorization,
        body,
      });

      if (req.headers.authorization !== "Bearer plat-secret") {
        res.statusCode = 403;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ message: "capability not granted" }));
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname === "/platform/component/status"
      ) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            revision: 3,
            image: "app:3.0.0",
            desiredReplicas: 2,
            readyReplicas: 2,
            availableReplicas: 2,
            updatedReplicas: 2,
            pods: [
              {
                name: "web-0",
                phase: "Running",
                ready: true,
                restarts: 0,
                image: "app:3.0.0",
                startedAt: "2026-01-01T00:00:00Z",
              },
            ],
          }),
        );
        return;
      }

      if (
        req.method === "GET" &&
        url.pathname === "/platform/component/revisions"
      ) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify([
            {
              revision: 1,
              image: "app:1.0.0",
              settings: { replicas: 1 },
              createdAt: "2026-01-01T00:00:00Z",
            },
          ]),
        );
        return;
      }

      if (
        req.method === "PATCH" &&
        url.pathname === "/platform/component/settings"
      ) {
        res.statusCode = 204;
        res.end();
        return;
      }

      if (
        req.method === "POST" &&
        url.pathname === "/platform/component/rollback"
      ) {
        const parsed = JSON.parse(body);
        if (parsed.revision === 99) {
          res.statusCode = 404;
          res.setHeader("Content-Type", "application/json");
          res.end(
            JSON.stringify({ error: { message: "revision 99 missing" } }),
          );
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            revision: 4,
            image: "app:1.0.0",
            settings: { replicas: 1 },
            createdAt: "2026-01-02T00:00:00Z",
          }),
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/platform/jobs") {
        res.statusCode = 201;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            name: "backup-1",
            phase: "Running",
            jobName: "backup-1-abc",
            labels: { kind: "backup" },
            createdAt: "2026-01-02T00:00:00Z",
            active: 1,
            succeeded: 0,
            failed: 0,
          }),
        );
        return;
      }

      if (req.method === "GET" && url.pathname === "/platform/jobs") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            jobs: [
              {
                name: "backup-1",
                phase: "Succeeded",
                labels: { kind: "backup" },
                createdAt: "2026-01-02T00:00:00Z",
                active: 0,
                succeeded: 1,
                failed: 0,
              },
            ],
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end("not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const baseUrl = `http://127.0.0.1:${addr.port}/platform/`;

    try {
      const client = createHttpPlatformClient({
        baseUrl,
        token: "plat-secret",
      });

      const status = await client.component.status();
      assert.equal(status.revision, 3);
      assert.equal(status.pods[0]?.name, "web-0");

      const revs = await client.component.revisions();
      assert.equal(revs.length, 1);
      assert.equal(revs[0]?.image, "app:1.0.0");

      await client.component.updateSettings({ image: "app:4.0.0" });

      const rolled = await client.component.rollback(1);
      assert.equal(rolled.revision, 4);
      assert.equal(rolled.image, "app:1.0.0");

      await assert.rejects(
        () => client.component.rollback(99),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === "NOT_FOUND" &&
          err.message === "revision 99 missing",
      );

      const job = await client.jobs.run({
        name: "backup-1",
        image: "postgres:16-alpine",
        command: ["pg_dump"],
        labels: { kind: "backup" },
      });
      assert.equal(job.phase, "Running");
      assert.equal(job.jobName, "backup-1-abc");

      const jobs = await client.jobs.list();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]?.phase, "Succeeded");

      // Bad token -> FORBIDDEN
      const badClient = createHttpPlatformClient({
        baseUrl,
        token: "wrong-token",
      });
      await assert.rejects(
        () => badClient.component.status(),
        (err: unknown) =>
          err instanceof PluginError &&
          err.code === "FORBIDDEN" &&
          err.message === "capability not granted",
      );

      // End-to-end ConnectRPC ActionContext.platformUrl + platformToken wiring
      const plugin = buildPlatformPlugin();
      const srv = await createTestServer(plugin, {
        context: {
          platformUrl: baseUrl,
          platformToken: "plat-secret",
        },
      });
      try {
        const rpcStatus = await srv.caller.status();
        assert.equal(rpcStatus.revision, 3);
        assert.equal(rpcStatus.image, "app:3.0.0");
      } finally {
        await srv.close();
      }

      assert.equal(requests[0]?.auth, "Bearer plat-secret");
      assert.equal(requests[2]?.method, "PATCH");
      assert.deepEqual(JSON.parse(requests[2]?.body ?? "{}"), {
        image: "app:4.0.0",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("supports createMemoryPlatform in createTestCaller and createTestServer", async () => {
    const plugin = buildPlatformPlugin();

    // Without platform, calling ctx.platform throws FORBIDDEN
    const disabledCaller = createTestCaller(plugin);
    await assert.rejects(
      () => disabledCaller.status(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const platform = createMemoryPlatform({
      status: {
        revision: 1,
        image: "nginx:1.26-alpine",
        desiredReplicas: 2,
        readyReplicas: 2,
        availableReplicas: 2,
        updatedReplicas: 2,
      },
      settings: {
        image: "nginx:1.26-alpine",
        replicas: 2,
      },
    });

    const caller = createTestCaller(plugin, { platform });

    const s1 = await caller.status();
    assert.equal(s1.revision, 1);
    assert.equal(s1.image, "nginx:1.26-alpine");

    await caller.updateImage({ image: "nginx:1.27-alpine" });
    assert.equal(platform.getSettings().image, "nginx:1.27-alpine");

    const s2 = await caller.status();
    assert.equal(s2.revision, 2);
    assert.equal(s2.image, "nginx:1.27-alpine");

    const revs = await caller.revisions();
    assert.equal(revs.length, 2);
    assert.equal(revs[0]?.image, "nginx:1.26-alpine");
    assert.equal(revs[1]?.image, "nginx:1.27-alpine");

    const rolled = await caller.rollback({ revision: 1 });
    assert.equal(rolled.revision, 3);
    assert.equal(rolled.image, "nginx:1.26-alpine");

    await assert.rejects(
      () => caller.rollback({ revision: 999 }),
      (err: unknown) => err instanceof PluginError && err.code === "NOT_FOUND",
    );

    const job = await caller.runBackup({
      name: "nightly",
      image: "postgres:16-alpine",
    });
    assert.equal(job.name, "nightly");
    assert.equal(job.phase, "Pending");
    assert.equal(platform.getRanJobs().length, 1);
    assert.equal((await caller.listJobs()).length, 1);

    // Also works through createTestServer with platform injection
    const srv = await createTestServer(plugin, { platform });
    try {
      const rpcStatus = await srv.caller.status();
      assert.equal(rpcStatus.revision, 3);
      assert.equal(rpcStatus.image, "nginx:1.26-alpine");
      await assert.rejects(
        () => srv.caller.rollback({ revision: 999 }),
        (err: unknown) =>
          err instanceof ConnectError && err.code === Code.NotFound,
      );
    } finally {
      await srv.close();
    }
  });
});
