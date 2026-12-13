import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runCli } from "../cli.ts";
import {
  MEDIA_TYPE_MANIFEST,
  MEDIA_TYPE_MIGRATIONS,
  MEDIA_TYPE_UI,
  OCI_MANIFEST_MEDIA_TYPE,
  ociPush,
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
      workload: {
        kind: "stateful",
        image: "valkey/valkey:8-alpine",
        ports: [{ name: "redis", port: 6379 }],
      },
      settings: {
        jsonSchema: ${JSON.stringify(settingsSchema, null, 2)},
      },
      outputs: [
        {
          name: "HOST",
          value: "{{ .ServiceHost }}",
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
  capabilities: ["component:read"],
${options?.backend ? `  backend: ${JSON.stringify(options.backend, null, 2)},\n` : ""}};
export default plugin;
`,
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
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end(`digest mismatch: got ${actual}`);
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
  it("validates schema drift & hints, bundles single-entry lazy UI + migrations.tar.gz with no Helm charts, writes OCI 1.1 layout, and pushes", async () => {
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
          argv: ["plugin", "migrate", "--dir", pluginDir],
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
        argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
        runtime: capFail.runtime,
      });
      assert.equal(failCode, 1);
      assert.match(
        capFail.getStderr(),
        /Schema for component type 'cache' changed without a migration\. Run 'moonrake plugin migrate' and commit the generated migration\./,
      );

      // 2. Run migrate -> generates migrations/cache/0002_add_max_memory.jq and updates _journal.json.
      const capMigrate = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const migCode = await runCli({
        argv: ["plugin", "migrate", "--dir", pluginDir, "--non-interactive"],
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
          "plugin",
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
          "plugin",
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
      assert.equal(existsSync(join(outDir, "chart-cache.tar.gz")), false);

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
      assert.equal(localManifest.pluginApiVersion, "1.0");
      assert.equal("declaredPermissions" in localManifest, false);
      assert.equal("permissions" in localManifest, false);
      assert.deepEqual(localManifest.capabilities, ["component:read"]);
      assert.equal(localManifest.uiEntry, "entry.js");
      assert.equal(localManifest.componentTypes[0].schemaVersion, 2);
      assert.equal(localManifest.componentTypes[0].workload.kind, "stateful");
      assert.equal("chart" in localManifest.componentTypes[0], false);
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
      assert.deepEqual(layerTypes, [MEDIA_TYPE_UI, MEDIA_TYPE_MIGRATIONS]);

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
        argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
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
        argv: ["plugin", "build", "--dir", pluginDir],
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
        argv: ["plugin", "build", "--dir", pluginDir],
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
          argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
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
            "plugin",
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

      // Reject unpinned :latest / untagged --image override
      const capLatestImg = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: [
            "plugin",
            "build",
            "--dir",
            pluginDir,
            "--out",
            outDir,
            "--image",
            "ghcr.io/acme/custom-cache:latest",
          ],
          runtime: capLatestImg.runtime,
        }),
        1,
      );
      assert.match(capLatestImg.getStderr(), /:latest/);

      const capUntaggedImg = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: [
            "plugin",
            "build",
            "--dir",
            pluginDir,
            "--out",
            outDir,
            "--image",
            "ghcr.io/acme/custom-cache",
          ],
          runtime: capUntaggedImg.runtime,
        }),
        1,
      );
      assert.match(capUntaggedImg.getStderr(), /explicit version tag/);

      // Reject backend.healthPath missing leading '/'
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
            healthPath: "readyz",
          },
        },
      );
      const capBadHealth = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      assert.equal(
        await runCli({
          argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
          runtime: capBadHealth.runtime,
        }),
        1,
      );
      assert.match(capBadHealth.getStderr(), /start with '\/'/);
    } finally {
      temp.cleanup();
    }
  });

  it("rewrites external bare specifiers to /plugin-shims/* in built entry.js and chunks", async () => {
    const thisFile = fileURLToPath(import.meta.url);
    const repoRoot = resolve(dirname(thisFile), "..", "..", "..", "..");
    const workspaceVite = join(
      repoRoot,
      "plugins",
      "app",
      "node_modules",
      "vite",
    );
    if (!existsSync(workspaceVite)) {
      return;
    }

    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-shims-test");
      const outDir = join(temp.dir, "dist-shims");
      setupBuildablePlugin(
        pluginDir,
        {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: {
            port: { type: "integer", default: 6379 },
          },
        },
        { withPanels: false },
      );

      mkdirSync(join(pluginDir, "node_modules"), { recursive: true });
      symlinkSync(
        workspaceVite,
        join(pluginDir, "node_modules", "vite"),
        "junction",
      );

      writeFileSync(
        join(pluginDir, "src", "panels.ts"),
        `export default [
  {
    id: "overview",
    title: "Overview",
    componentTypes: ["cache"],
    component: () => import("./panels/overview.tsx"),
  },
];
`,
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "src", "panels", "overview.tsx"),
        `import { useState } from "react";
import { createClient } from "@moonrake/plugin/react";
import { toActionId } from "@moonrake/plugin";
import { ActionButton } from "@moonrake/ui";

export default function Overview() {
  const [count] = useState(0);
  const client = createClient();
  const id = toActionId(["status"]);
  return <ActionButton>{String(count) + id + String(Boolean(client))}</ActionButton>;
}
`,
        "utf8",
      );

      const cap = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const code = await runCli({
        argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
        runtime: cap.runtime,
      });
      assert.equal(code, 0, cap.getStderr());

      const uiEntries = tar.readTarGzEntries({
        data: readFileSync(join(outDir, "ui.tar.gz")),
      });
      const jsFiles = [...uiEntries.entries()].filter(([name]) =>
        name.endsWith(".js"),
      );
      assert.ok(jsFiles.length >= 2, "expected entry.js and lazy panel chunk");

      const allJs = jsFiles.map(([, buf]) => buf.toString("utf8")).join("\n");

      assert.ok(
        allJs.includes("/plugin-shims/react.js"),
        `expected /plugin-shims/react.js in:\n${allJs}`,
      );
      assert.ok(
        allJs.includes("/plugin-shims/react-jsx-runtime.js"),
        `expected /plugin-shims/react-jsx-runtime.js in:\n${allJs}`,
      );
      assert.ok(
        allJs.includes("/plugin-shims/moonrake-ui.js"),
        `expected /plugin-shims/moonrake-ui.js in:\n${allJs}`,
      );
      assert.ok(
        allJs.includes("/plugin-shims/moonrake-plugin.js"),
        `expected /plugin-shims/moonrake-plugin.js in:\n${allJs}`,
      );
      assert.ok(
        allJs.includes("/plugin-shims/moonrake-plugin-react.js"),
        `expected /plugin-shims/moonrake-plugin-react.js in:\n${allJs}`,
      );

      // Zero bare external specifiers allowed in browser ESM output
      assert.equal(/from\s*["']react["']/.test(allJs), false);
      assert.equal(/from\s*["']react\/jsx-runtime["']/.test(allJs), false);
      assert.equal(/from\s*["']@moonrake\/ui["']/.test(allJs), false);
      assert.equal(/from\s*["']@moonrake\/plugin["']/.test(allJs), false);
      assert.equal(
        /from\s*["']@moonrake\/plugin\/react["']/.test(allJs),
        false,
      );
    } finally {
      temp.cleanup();
    }
  });

  it("does not leak registry Bearer token to cross-origin blob upload Location URLs", async () => {
    const crossOriginAuthHeaders: Array<string | undefined> = [];
    const blobStorageServer: Server = createServer(async (req, res) => {
      crossOriginAuthHeaders.push(req.headers.authorization);
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
        );
      }
      res.statusCode = 201;
      res.end();
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      blobStorageServer.once("error", rejectPromise);
      blobStorageServer.listen(0, "127.0.0.1", () => {
        blobStorageServer.off("error", rejectPromise);
        resolvePromise();
      });
    });
    const storageAddr = blobStorageServer.address();
    assert.ok(storageAddr && typeof storageAddr !== "string");
    const storageOrigin = `http://127.0.0.1:${storageAddr.port}`;

    const registryServer: Server = createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (parsedUrl.pathname === "/token") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ token: "secret-registry-bearer" }));
        return;
      }
      if (req.headers.authorization !== "Bearer secret-registry-bearer") {
        const addr = registryServer.address();
        const port = addr && typeof addr !== "string" ? addr.port : 0;
        res.statusCode = 401;
        res.setHeader(
          "WWW-Authenticate",
          `Bearer realm="http://127.0.0.1:${port}/token",service="reg"`,
        );
        res.end();
        return;
      }
      if (req.method === "HEAD") {
        res.statusCode = 404;
        res.end();
        return;
      }
      if (
        req.method === "POST" &&
        parsedUrl.pathname.endsWith("/blobs/uploads/")
      ) {
        res.statusCode = 202;
        res.setHeader("Location", `${storageOrigin}/presigned-upload?sig=abc`);
        res.end();
        return;
      }
      if (req.method === "PUT" && parsedUrl.pathname.includes("/manifests/")) {
        res.statusCode = 201;
        res.end();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      registryServer.once("error", rejectPromise);
      registryServer.listen(0, "127.0.0.1", () => {
        registryServer.off("error", rejectPromise);
        resolvePromise();
      });
    });
    const regAddr = registryServer.address();
    assert.ok(regAddr && typeof regAddr !== "string");

    try {
      await ociPush.pushArtifact({
        ref: `127.0.0.1:${regAddr.port}/org/plugin:v1.0.0`,
        configBytes: Buffer.from('{"name":"test"}', "utf8"),
        layers: [
          {
            mediaType: MEDIA_TYPE_UI,
            data: Buffer.from("ui-bytes", "utf8"),
          },
        ],
        username: "u",
        password: "p",
      });
      assert.equal(crossOriginAuthHeaders.length, 2);
      assert.deepEqual(crossOriginAuthHeaders, [undefined, undefined]);
    } finally {
      await new Promise<void>((r) => registryServer.close(() => r()));
      await new Promise<void>((r) => blobStorageServer.close(() => r()));
    }
  });

  it("rejects accidental runtime imports of backend modules or Node built-ins from UI panels", async () => {
    const { viteLoader } = await import("../vite_loader.ts");
    const panelsEntryPath = resolve("/tmp/example-plugin/src/panels.ts");
    const rollupOpts = viteLoader.createPluginUiRollupOptions({
      panelsEntryPath,
    });
    const plugins = rollupOpts["plugins"];
    assert.ok(Array.isArray(plugins) && plugins.length > 0);
    const guard = plugins[0];
    assert.ok(
      typeof guard === "object" &&
        guard !== null &&
        "resolveId" in guard &&
        typeof guard.resolveId === "function",
    );

    const resolveId = (source: string, importer?: string): unknown =>
      guard.resolveId(source, importer);

    const panelImporter = resolve(
      "/tmp/example-plugin/src/panels/overview.tsx",
    );

    // Safe frontend imports are allowed
    assert.equal(resolveId("../api.ts", panelImporter), null);
    assert.equal(resolveId("./subpanel.tsx", panelImporter), null);
    assert.equal(resolveId("@moonrake/ui", panelImporter), null);
    assert.equal(resolveId("./panels/overview.tsx", panelsEntryPath), null);

    // Backend & Node built-in runtime imports fail loudly
    assert.throws(
      () => resolveId("../plugin.ts", panelImporter),
      /UI bundle cannot import backend module/,
    );
    assert.throws(
      () => resolveId("./plugin.ts", panelsEntryPath),
      /UI bundle cannot import backend module/,
    );
    assert.throws(
      () => resolveId("../actions/index.ts", panelImporter),
      /UI bundle cannot import backend module/,
    );
    assert.throws(
      () => resolveId("../components/valkey/index.ts", panelImporter),
      /UI bundle cannot import backend module/,
    );
    assert.throws(
      () => resolveId("node:fs", panelImporter),
      /UI bundle cannot import Node built-in/,
    );
    assert.throws(
      () => resolveId("crypto", panelImporter),
      /UI bundle cannot import Node built-in/,
    );
  });

  it("overrides manifest, OCI layout, and artifact version with --version and rejects invalid semver", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-cache");
      setupBuildablePlugin(pluginDir, {
        type: "object",
        properties: { port: { type: "integer", default: 6379 } },
      });

      const outDir = join(temp.dir, "dist-version");
      const cap = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const code = await runCli({
        argv: [
          "plugin",
          "build",
          "--dir",
          pluginDir,
          "--out",
          outDir,
          "--version",
          "0.1.0-alpha.2",
          "--image",
          "ghcr.io/moonrakeproject/plugin-cache-backend:0.1.0-alpha.2",
        ],
        runtime: cap.runtime,
      });
      assert.equal(code, 0, cap.getStderr());
      assert.match(cap.getStdout(), /Built plugin "cache" v0\.1\.0-alpha\.2/);

      const manifest = JSON.parse(
        readFileSync(join(outDir, "manifest.json"), "utf8"),
      );
      assert.equal(manifest.version, "0.1.0-alpha.2");
      assert.equal(
        manifest.backend.image,
        "ghcr.io/moonrakeproject/plugin-cache-backend:0.1.0-alpha.2",
      );

      const artifact = JSON.parse(
        readFileSync(join(outDir, "artifact.json"), "utf8"),
      );
      assert.equal(artifact.version, "0.1.0-alpha.2");
      assert.equal(
        artifact.ociManifest.annotations["org.opencontainers.image.version"],
        "0.1.0-alpha.2",
      );

      const index = JSON.parse(
        readFileSync(join(outDir, "index.json"), "utf8"),
      );
      assert.equal(
        index.manifests[0].annotations["org.opencontainers.image.ref.name"],
        "0.1.0-alpha.2",
      );

      const bad = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const badCode = await runCli({
        argv: [
          "plugin",
          "build",
          "--dir",
          pluginDir,
          "--version",
          "not-a-semver",
        ],
        runtime: bad.runtime,
      });
      assert.equal(badCode, 1);
      assert.match(bad.getStderr(), /Invalid --version "not-a-semver"/);
    } finally {
      temp.cleanup();
    }
  });

  it("rejects path traversal in provision.runtime during plugin build and writes no files outside outDir", async () => {
    const temp = createTempConfigDir();
    try {
      const pluginDir = join(temp.dir, "plugin-runtime-traversal");
      const outParent = join(temp.dir, "out-parent");
      const outDir = join(outParent, "dist");
      mkdirSync(join(pluginDir, "src"), { recursive: true });
      mkdirSync(join(pluginDir, "manifests"), { recursive: true });
      writeFileSync(
        join(pluginDir, "manifests", "cm.yaml"),
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: test\n",
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "package.json"),
        JSON.stringify(
          {
            name: "moonrake-plugin-evil-rt",
            version: "0.1.0",
            type: "module",
          },
          null,
          2,
        ),
        "utf8",
      );

      const writePluginWithRuntime = (runtimeName: string): void => {
        writeFileSync(
          join(pluginDir, "src", "plugin.ts"),
          `export default {
  name: "evil-rt",
  displayName: "Evil Runtime",
  version: "0.1.0",
  componentTypes: [
    {
      id: "db",
      displayName: "DB",
      provisions: [
        {
          id: "k8s",
          runtime: ${JSON.stringify(runtimeName)},
          config: { type: "manifests", manifests: ["manifests/cm.yaml"] },
          assets: [
            { kind: "file", path: "./manifests/cm.yaml", dest: "manifests/cm.yaml" },
          ],
        },
      ],
      settings: {
        jsonSchema: { type: "object", properties: {} },
      },
      outputs: [],
    },
  ],
  panels: [],
  actions: [],
  capabilities: [],
};
`,
          "utf8",
        );
      };

      for (const badRuntime of ["../evil", "a/b", "a\\b", "..", "UPPER"]) {
        writePluginWithRuntime(badRuntime);
        const cap = createCapturedRuntime({
          configDir: temp.dir,
          cwd: pluginDir,
        });
        const code = await runCli({
          argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
          runtime: cap.runtime,
        });
        assert.equal(code, 1, `expected build to fail for "${badRuntime}"`);
        assert.match(cap.getStderr(), /Invalid provision runtime/);
      }

      assert.equal(existsSync(join(outParent, "evil.tar.gz")), false);
      assert.equal(existsSync(join(temp.dir, "evil.tar.gz")), false);

      // Valid DNS-1035 runtime succeeds and writes runtime-kubernetes.tar.gz inside outDir.
      writePluginWithRuntime("kubernetes");
      const okCap = createCapturedRuntime({
        configDir: temp.dir,
        cwd: pluginDir,
      });
      const okCode = await runCli({
        argv: ["plugin", "build", "--dir", pluginDir, "--out", outDir],
        runtime: okCap.runtime,
      });
      assert.equal(okCode, 0, okCap.getStderr());
      assert.equal(existsSync(join(outDir, "runtime-kubernetes.tar.gz")), true);
    } finally {
      temp.cleanup();
    }
  });
});
