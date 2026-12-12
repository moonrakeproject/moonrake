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
  MEDIA_TYPE_COMPONENT_CHART,
  MEDIA_TYPE_MANIFEST,
  MEDIA_TYPE_MIGRATIONS,
  MEDIA_TYPE_UI,
  OCI_MANIFEST_MEDIA_TYPE,
} from "../oci_push.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
import { tar } from "../tar.ts";
import { createCapturedRuntime, createTempConfigDir } from "../test_helpers.ts";
import { OCI_INDEX_MEDIA_TYPE } from "./build.ts";

function setupBuildablePlugin(
  pluginDir: string,
  settingsSchema: Record<string, unknown>,
  options?: {
    withPanels?: boolean;
    backend?: {
      image?: string;
      port?: number;
      healthPath?: string;
    };
  },
): void {
  const withPanels = options?.withPanels ?? true;

  mkdirSync(join(pluginDir, "src", "panels"), { recursive: true });
  mkdirSync(join(pluginDir, "charts", "cache", "templates"), {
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

  if (withPanels) {
    writeFileSync(
      join(pluginDir, "src", "panels.js"),
      `export default [
  {
    id: "overview",
    title: "Overview",
    componentTypes: ["cache"],
    component: () => import("./panels/overview.js"),
  },
];
`,
      "utf8",
    );

    writeFileSync(
      join(pluginDir, "src", "panels", "overview.js"),
      `export default function Overview() {
  return "cache overview";
}
`,
      "utf8",
    );
  }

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
  panels: [],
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
${options?.backend ? `  backend: ${JSON.stringify(options.backend, null, 2)},\n` : ""}};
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

    const blobHeadMatch = /^\/v2\/.+\/blobs\/(sha256:[0-9a-f]{64})$/.exec(
      parsedUrl.pathname,
    );
    if (method === "HEAD" && blobHeadMatch?.[1]) {
      res.statusCode = blobs.has(blobHeadMatch[1]) ? 200 : 404;
      res.end();
      return;
    }

    if (method === "POST" && parsedUrl.pathname.endsWith("/blobs/uploads/")) {
      uploadSeq += 1;
      const uploadId = `upload-${uploadSeq}`;
      pendingUploads.add(uploadId);
      res.statusCode = 202;
      res.setHeader("Location", `/v2/uploads/${uploadId}`);
      res.end();
      return;
    }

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
  it("validates schema drift & hints, bundles single-entry lazy UI + migrations.tar.gz + component charts without backend-chart.tar.gz, writes OCI 1.1 layout, and pushes", async () => {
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
          maxMemory: {
            type: "string",
            default: "256Mi",
            "x-moonrake": { widget: "text", scope: "both" },
          },
        },
      };

      // Seed v1 snapshot + journal, then write v2 schema without migrating yet.
      setupBuildablePlugin(pluginDir, v1Schema);
      const capInitMig = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["migrate", "--dir", pluginDir],
          runtime: capInitMig.runtime,
        }),
        0,
      );

      // Drift schema to v2 without running migrate.
      setupBuildablePlugin(pluginDir, v2Schema);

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

      // 2. Run migrate -> generates migrations/cache/0002_add_max_memory.jq and updates _journal.json.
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

      // Verify local output files including migrations.tar.gz and OCI 1.1 layout!
      assert.equal(existsSync(join(outDir, "manifest.json")), true);
      assert.equal(existsSync(join(outDir, "artifact.json")), true);
      assert.equal(existsSync(join(outDir, "oci-layout")), true);
      assert.equal(existsSync(join(outDir, "index.json")), true);
      assert.equal(existsSync(join(outDir, "ui.tar.gz")), true);
      assert.equal(existsSync(join(outDir, "migrations.tar.gz")), true);
      assert.equal(existsSync(join(outDir, "backend-chart.tar.gz")), false);
      assert.equal(existsSync(join(outDir, "chart-cache.tar.gz")), true);

      // Verify OCI 1.1 layout structure.
      const ociLayout = JSON.parse(
        readFileSync(join(outDir, "oci-layout"), "utf8"),
      );
      assert.equal(ociLayout.imageLayoutVersion, "1.0.0");
      const ociIndex = JSON.parse(
        readFileSync(join(outDir, "index.json"), "utf8"),
      );
      assert.equal(ociIndex.mediaType, OCI_INDEX_MEDIA_TYPE);
      assert.equal(ociIndex.manifests.length, 1);
      const manifestHex = String(ociIndex.manifests[0].digest).slice(
        "sha256:".length,
      );
      assert.equal(
        existsSync(join(outDir, "blobs", "sha256", manifestHex)),
        true,
      );

      // Verify manifest.json has uiEntry: "entry.js", slimmed panels, schemaVersion: 2.
      const localManifest = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      );
      assert.equal(localManifest.pluginApiVersion, "0.1");
      assert.equal(localManifest.uiEntry, "entry.js");
      assert.equal(localManifest.componentTypes[0].schemaVersion, 2);
      assert.deepEqual(localManifest.panels, [
        {
          id: "overview",
          title: "Overview",
          componentTypes: ["cache"],
        },
      ]);
      assert.deepEqual(localManifest.backend, {
        image: "ghcr.io/moonrakeproject/cache-backend:0.2.0",
        port: 8080,
        healthPath: "/healthz",
      });

      // Verify ui.tar.gz has entry.js.
      const uiEntries = tar.readTarGzEntries({
        data: readFileSync(join(outDir, "ui.tar.gz")),
      });
      assert.ok(uiEntries.has("entry.js"));

      // Verify migrations.tar.gz has meta/_journal.json + .jq script at archive root!
      const migEntries = tar.readTarGzEntries({
        data: readFileSync(join(outDir, "migrations.tar.gz")),
      });
      assert.ok(migEntries.has("meta/_journal.json"));
      assert.ok(migEntries.has("meta/cache_v1.snapshot.json"));
      assert.ok(migEntries.has("meta/cache_v2.snapshot.json"));
      assert.ok(migEntries.has("cache/0002_add_max_memory.jq"));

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
        MEDIA_TYPE_MIGRATIONS,
        MEDIA_TYPE_COMPONENT_CHART,
      ]);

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

      // 5. Removing .jq migration file breaks journal validation -> build must fail!
      rmSync(join(pluginDir, "migrations", "cache", "0002_add_max_memory.jq"));
      const capBrokenChain = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const brokenCode = await runCli({
        argv: ["build", "--dir", pluginDir, "--out", outDir],
        runtime: capBrokenChain.runtime,
      });
      assert.equal(brokenCode, 1);
      assert.match(capBrokenChain.getStderr(), /does not exist/);
    } finally {
      await registry.close();
      temp.cleanup();
    }
  });

  it("rejects unknown Moonrake UI hints (widget / scope) loudly during build", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-bad-hints");
      setupBuildablePlugin(
        pluginDir,
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            port: {
              type: "integer",
              "x-moonrake": { widget: "not-a-real-widget" },
            },
          },
        },
        { withPanels: false },
      );

      const capBadWidget = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const code1 = await runCli({
        argv: ["build", "--dir", pluginDir],
        runtime: capBadWidget.runtime,
      });
      assert.equal(code1, 1);
      assert.match(capBadWidget.getStderr(), /Invalid Moonrake UI hint widget/);

      setupBuildablePlugin(
        pluginDir,
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            port: {
              type: "integer",
              "x-moonrake": { scope: "cluster-wide-bogus" },
            },
          },
        },
        { withPanels: false },
      );

      const capBadScope = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const code2 = await runCli({
        argv: ["build", "--dir", pluginDir],
        runtime: capBadScope.runtime,
      });
      assert.equal(code2, 1);
      assert.match(capBadScope.getStderr(), /Invalid Moonrake UI hint scope/);
    } finally {
      temp.cleanup();
    }
  });

  it("populates manifest.backend from plugin config and supports --image override without emitting backend-chart.tar.gz", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-backend-config");
      const outDir = join(temp.dir, "dist-backend");
      setupBuildablePlugin(
        pluginDir,
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            port: { type: "integer", default: 6379 },
          },
        },
        {
          withPanels: false,
          backend: {
            image: "ghcr.io/moonrakeproject/plugin-cache:0.2.0",
            port: 9090,
            healthPath: "/readyz",
          },
        },
      );

      const cap1 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["build", "--dir", pluginDir, "--out", outDir],
          runtime: cap1.runtime,
        }),
        0,
        cap1.getStderr(),
      );
      assert.equal(existsSync(join(outDir, "backend-chart.tar.gz")), false);
      const manifest1 = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      );
      assert.deepEqual(manifest1.backend, {
        image: "ghcr.io/moonrakeproject/plugin-cache:0.2.0",
        port: 9090,
        healthPath: "/readyz",
      });

      // Override backend.image via --image flag.
      const cap2 = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: [
            "build",
            "--dir",
            pluginDir,
            "--out",
            outDir,
            "--image",
            "ghcr.io/acme/custom-cache:1.2.3",
          ],
          runtime: cap2.runtime,
        }),
        0,
        cap2.getStderr(),
      );
      assert.equal(existsSync(join(outDir, "backend-chart.tar.gz")), false);
      const manifest2 = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      );
      assert.deepEqual(manifest2.backend, {
        image: "ghcr.io/acme/custom-cache:1.2.3",
        port: 9090,
        healthPath: "/readyz",
      });

      // Also ensure schemaSnapshot helper validates paths cleanly.
      assert.throws(() =>
        schemaSnapshot.assertSafeRelativeMigrationPath(
          "../escape.jq",
          "migration script",
        ),
      );
    } finally {
      temp.cleanup();
    }
  });
});
