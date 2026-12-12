import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import {
  ANNOTATION_COMPONENT_TYPE,
  MEDIA_TYPE_BACKEND_CHART,
  MEDIA_TYPE_COMPONENT_CHART,
  MEDIA_TYPE_MANIFEST,
  MEDIA_TYPE_MIGRATIONS,
  MEDIA_TYPE_UI,
  OCI_MANIFEST_MEDIA_TYPE,
} from "../oci_push.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { tar } from "../tar.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";

function setupBuildablePlugin(
  pluginDir: string,
  schemaVersion: number,
  settingsSchema: Record<string, unknown>,
): void {
  mkdirSync(join(pluginDir, "src", "panels"), { recursive: true });
  mkdirSync(join(pluginDir, "charts", "cache", "templates"), {
    recursive: true,
  });
  mkdirSync(join(pluginDir, "charts", "backend", "templates"), {
    recursive: true,
  });

  writeFileSync(
    join(pluginDir, "package.json"),
    JSON.stringify(
      {
        name: "moonrake-plugin-cache",
        version: "0.2.0",
        type: "module",
        dependencies: {
          "@moonrake/plugin": "^0.1.0",
        },
      },
      null,
      2,
    ),
    "utf8",
  );

  writeFileSync(
    join(pluginDir, "src", "panels", "overview.js"),
    `import { useComponent } from "@moonrake/plugin/react";
export default function Overview() {
  return useComponent().component.name;
}
`,
    "utf8",
  );

  writeFileSync(
    join(pluginDir, "src", "plugin.ts"),
    `export const plugin = {
  name: "cache",
  displayName: "Cache",
  description: "Test cache plugin",
  version: "0.2.0",
  componentTypes: [
    {
      id: "cache",
      displayName: "Cache",
      schemaVersion: ${schemaVersion},
      chart: "charts/cache",
      settings: {
        jsonSchema: ${JSON.stringify(settingsSchema, null, 2)},
      },
      outputs: [
        {
          name: "HOST",
          sensitive: false,
          source: "service:cache:host",
        },
      ],
    },
  ],
  panels: [
    {
      id: "overview",
      title: "Overview",
      componentTypes: ["cache"],
      entrypoint: "src/panels/overview.js",
      requiredAction: "status",
    },
  ],
  actions: [
    {
      id: "status",
      displayName: "Status",
      componentTypes: ["cache"],
      role: "viewer",
      mutating: false,
      streaming: false,
    },
  ],
  permissions: [],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
};
export default plugin;
`,
    "utf8",
  );

  writeFileSync(
    join(pluginDir, "charts", "cache", "Chart.yaml"),
    "apiVersion: v2\nname: cache\nversion: 0.2.0\n",
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "charts", "cache", "values.yaml"),
    "settings:\n  port: 6379\n",
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "charts", "cache", "templates", "deployment.yaml"),
    "kind: Deployment\n",
    "utf8",
  );

  writeFileSync(
    join(pluginDir, "charts", "backend", "Chart.yaml"),
    "apiVersion: v2\nname: cache-backend\nversion: 0.2.0\n",
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "charts", "backend", "values.yaml"),
    "port: 8080\n",
    "utf8",
  );
  writeFileSync(
    join(pluginDir, "charts", "backend", "templates", "deployment.yaml"),
    "kind: Deployment\n",
    "utf8",
  );
}

interface MockOciRegistryHandle {
  hostPort: string;
  blobs: Map<string, Buffer>;
  manifests: Map<string, { contentType: string; body: Buffer }>;
  tokenRequests: number;
  close: () => Promise<void>;
}

async function startMockOciRegistry(expectedAuth: {
  username: string;
  password: string;
}): Promise<MockOciRegistryHandle> {
  const blobs = new Map<string, Buffer>();
  const manifests = new Map<string, { contentType: string; body: Buffer }>();
  const pendingUploads = new Set<string>();
  let uploadSeq = 0;
  let tokenRequests = 0;
  const issuedToken = "mock-bearer-token-xyz";

  const expectedBasic = `Basic ${Buffer.from(`${expectedAuth.username}:${expectedAuth.password}`).toString("base64")}`;

  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const body = Buffer.concat(chunks);
    const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";

    if (parsedUrl.pathname === "/token") {
      tokenRequests += 1;
      if (req.headers.authorization !== expectedBasic) {
        res.statusCode = 401;
        res.end("invalid basic credentials");
        return;
      }
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ token: issuedToken }));
      return;
    }

    if (req.headers.authorization !== `Bearer ${issuedToken}`) {
      const addr = server.address();
      const port = addr && typeof addr !== "string" ? addr.port : 0;
      res.statusCode = 401;
      res.setHeader(
        "WWW-Authenticate",
        `Bearer realm="http://127.0.0.1:${port}/token",service="mock-registry",scope="repository:org/plugin-cache:pull,push"`,
      );
      res.end("unauthorized");
      return;
    }

    // HEAD /v2/<repo>/blobs/<digest>
    const blobHeadMatch = /^\/v2\/.+\/blobs\/(sha256:[0-9a-f]{64})$/.exec(
      parsedUrl.pathname,
    );
    if (method === "HEAD" && blobHeadMatch?.[1]) {
      res.statusCode = blobs.has(blobHeadMatch[1]) ? 200 : 404;
      res.end();
      return;
    }

    // POST /v2/<repo>/blobs/uploads/
    if (method === "POST" && parsedUrl.pathname.endsWith("/blobs/uploads/")) {
      uploadSeq += 1;
      const uploadId = `upload-${uploadSeq}`;
      pendingUploads.add(uploadId);
      res.statusCode = 202;
      res.setHeader("Location", `/v2/uploads/${uploadId}`);
      res.end();
      return;
    }

    // PUT /v2/uploads/<id>?digest=sha256:...
    if (method === "PUT" && parsedUrl.pathname.startsWith("/v2/uploads/")) {
      const uploadId = parsedUrl.pathname.slice("/v2/uploads/".length);
      const digest = parsedUrl.searchParams.get("digest");
      if (!pendingUploads.has(uploadId) || !digest) {
        res.statusCode = 400;
        res.end("bad upload");
        return;
      }
      const actual = `sha256:${createHash("sha256").update(body).digest("hex")}`;
      if (actual !== digest) {
        res.statusCode = 400;
        res.end(`digest mismatch: expected ${digest}, got ${actual}`);
        return;
      }
      blobs.set(digest, body);
      pendingUploads.delete(uploadId);
      res.statusCode = 201;
      res.setHeader("Docker-Content-Digest", digest);
      res.end();
      return;
    }

    // PUT /v2/<repo>/manifests/<tag>
    const manifestMatch = /^\/v2\/(.+)\/manifests\/([^/]+)$/.exec(
      parsedUrl.pathname,
    );
    if (method === "PUT" && manifestMatch?.[1] && manifestMatch[2]) {
      const digest = `sha256:${createHash("sha256").update(body).digest("hex")}`;
      manifests.set(`${manifestMatch[1]}:${manifestMatch[2]}`, {
        contentType: String(req.headers["content-type"] ?? ""),
        body,
      });
      res.statusCode = 201;
      res.setHeader("Docker-Content-Digest", digest);
      res.end();
      return;
    }

    res.statusCode = 404;
    res.end("not found");
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock OCI registry failed to bind.");
  }

  return {
    hostPort: `127.0.0.1:${addr.port}`,
    blobs,
    manifests,
    get tokenRequests() {
      return tokenRequests;
    },
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}

describe("build command", () => {
  it("fails when schema changes without migration, succeeds after migrate, stamps pluginApiVersion, and pushes OCI 1.1 artifact", async () => {
    const temp = createTempConfigDir();
    const registry = await startMockOciRegistry({
      username: "ci-bot",
      password: "secret-token",
    });
    try {
      const pluginDir = join(temp.dir, "plugin-cache");
      const outDir = join(temp.dir, "dist-out");

      const v1Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          port: { type: "integer", default: 6379 },
        },
      };

      const v2Schema = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: {
          port: { type: "integer", default: 6379 },
          maxMemory: { type: "string", default: "256Mi" },
        },
      };

      // Write v2 schema WITHOUT running migrate yet (snapshot is still v1).
      setupBuildablePlugin(pluginDir, 1, v2Schema);
      schemaSnapshot.writeSnapshot({
        pluginDir,
        componentType: "cache",
        schemaVersion: 1,
        schema: v1Schema,
      });

      // 1. Build MUST fail because schema changed without migration.
      const capFail = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const failCode = await runCli({
        argv: ["build", "--dir", pluginDir, "--out", outDir],
        runtime: capFail.runtime,
      });
      assert.equal(failCode, 1);
      assert.match(
        capFail.getStderr(),
        /Schema for component type 'cache' changed without a migration\. Run 'moonrake migrate' and commit the generated migration\./,
      );

      // 2. Run migrate -> generates src/migrations/cache/v1_to_v2.ts, updates snapshot & schemaVersion.
      const capMigrate = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const migCode = await runCli({
        argv: ["migrate", "--dir", pluginDir, "--non-interactive"],
        runtime: capMigrate.runtime,
      });
      assert.equal(migCode, 0, capMigrate.getStderr());

      // 3. Reject :latest push tag before building.
      const capLatest = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const latestCode = await runCli({
        argv: [
          "build",
          "--dir",
          pluginDir,
          "--out",
          outDir,
          "--push",
          `${registry.hostPort}/org/plugin-cache:latest`,
        ],
        runtime: capLatest.runtime,
      });
      assert.equal(latestCode, 1);
      assert.match(capLatest.getStderr(), /latest/);

      // 4. Build AND push to mock OCI registry!
      const capPush = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const pushCode = await runCli({
        argv: [
          "build",
          "--dir",
          pluginDir,
          "--out",
          outDir,
          "--push",
          `${registry.hostPort}/org/plugin-cache:v0.2.0`,
          "--username",
          "ci-bot",
          "--password",
          "secret-token",
        ],
        runtime: capPush.runtime,
      });
      assert.equal(pushCode, 0, capPush.getStderr());
      assert.match(
        capPush.getStdout(),
        /Pushed 127\.0\.0\.1:\d+\/org\/plugin-cache:v0\.2\.0 \(sha256:/,
      );
      assert.equal(registry.tokenRequests, 1);

      // Verify local output files (no migrations.tar.gz layer!).
      assert.equal(existsSync(join(outDir, "manifest.json")), true);
      assert.equal(existsSync(join(outDir, "artifact.json")), true);
      assert.equal(existsSync(join(outDir, "ui.tar.gz")), true);
      assert.equal(existsSync(join(outDir, "backend-chart.tar.gz")), true);
      assert.equal(existsSync(join(outDir, "chart-cache.tar.gz")), true);
      assert.equal(existsSync(join(outDir, "migrations.tar.gz")), false);

      // Verify manifest.json stamped pluginApiVersion automatically (e.g. "0.1").
      const localManifest = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      );
      assert.equal(localManifest.pluginApiVersion, "0.1");
      assert.equal(localManifest.componentTypes[0].schemaVersion, 2);
      assert.equal(localManifest.panels[0].entrypoint, "panels/overview.js");

      // Verify tar.gz contents are deterministic and properly structured.
      const uiEntries = tar.readTarGzEntries({
        data: readFileSync(join(outDir, "ui.tar.gz")),
      });
      assert.ok(uiEntries.has("panels/overview.js"));

      const chartEntries = tar.readTarGzEntries({
        data: readFileSync(join(outDir, "chart-cache.tar.gz")),
      });
      assert.ok(chartEntries.has("cache/Chart.yaml"));
      assert.ok(chartEntries.has("cache/values.yaml"));
      assert.ok(chartEntries.has("cache/templates/deployment.yaml"));

      // Verify pushed OCI 1.1 manifest & blobs in mock registry!
      const pushed = registry.manifests.get("org/plugin-cache:v0.2.0");
      assert.ok(pushed, "expected manifest pushed to mock registry");
      assert.equal(pushed.contentType, OCI_MANIFEST_MEDIA_TYPE);

      const ociManifest = JSON.parse(pushed.body.toString("utf8"));
      assert.equal(ociManifest.schemaVersion, 2);
      assert.equal(ociManifest.mediaType, OCI_MANIFEST_MEDIA_TYPE);
      assert.equal(ociManifest.config.mediaType, MEDIA_TYPE_MANIFEST);
      assert.ok(registry.blobs.has(ociManifest.config.digest));

      const layerTypes = ociManifest.layers.map(
        (l: { mediaType: string }) => l.mediaType,
      );
      assert.deepEqual(layerTypes, [
        MEDIA_TYPE_UI,
        MEDIA_TYPE_BACKEND_CHART,
        MEDIA_TYPE_COMPONENT_CHART,
      ]);
      assert.equal(layerTypes.includes(MEDIA_TYPE_MIGRATIONS), false);

      const chartLayer = ociManifest.layers.find(
        (l: { mediaType: string }) =>
          l.mediaType === MEDIA_TYPE_COMPONENT_CHART,
      );
      assert.equal(chartLayer.annotations[ANNOTATION_COMPONENT_TYPE], "cache");

      for (const layer of ociManifest.layers) {
        assert.ok(
          registry.blobs.has(layer.digest),
          `expected blob ${layer.digest} to be uploaded`,
        );
      }

      // 5. Removing v1_to_v2.ts breaks contiguous migration chain -> build must fail!
      rmSync(join(pluginDir, "src", "migrations", "cache", "v1_to_v2.ts"));
      const capBrokenChain = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const brokenCode = await runCli({
        argv: ["build", "--dir", pluginDir, "--out", outDir],
        runtime: capBrokenChain.runtime,
      });
      assert.equal(brokenCode, 1);
      assert.match(
        capBrokenChain.getStderr(),
        /Missing contiguous migration chain/,
      );
    } finally {
      await registry.close();
      temp.cleanup();
    }
  });
});
