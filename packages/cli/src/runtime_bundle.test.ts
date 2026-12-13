import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { describe, it } from "node:test";
import { gunzipSync } from "node:zlib";
import {
  buildHelmPullArgs,
  isPathInsideDir,
  mergeDetectedK8sResourcesIntoManifest,
  provisionDetectionKey,
  scanYamlForCustomResources,
  stageRuntimeBundles,
} from "./runtime_bundle.ts";
import { CliError, isRecord } from "./types.ts";

describe("runtimeBundle", () => {
  it("scans multi-doc YAML and detects only non-default custom resources", () => {
    const yaml = `
apiVersion: v1
kind: ConfigMap
metadata:
  name: cfg
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: st
---
apiVersion: postgresql.cnpg.io/v1
kind: Cluster
metadata:
  name: "{{ .instance }}"
spec:
  instances: 1
---
apiVersion: postgresql.cnpg.io/v1
kind: ScheduledBackup
metadata:
  name: daily
`;
    const found = scanYamlForCustomResources(yaml);
    assert.deepEqual(found, [
      { apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" },
      { apiVersion: "postgresql.cnpg.io/v1", kind: "ScheduledBackup" },
    ]);
  });

  it("stages local manifests, local charts, and vendored remote charts into runtime tarballs", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-bundle-"));
    try {
      const pluginDir = join(root, "plugin");
      const workDir = join(root, "work");
      mkdirSync(join(pluginDir, "manifests"), { recursive: true });
      mkdirSync(join(pluginDir, "charts", "demo", "templates"), {
        recursive: true,
      });

      writeFileSync(
        join(pluginDir, "manifests", "cnpg.yaml"),
        `apiVersion: postgresql.cnpg.io/v1\nkind: Cluster\nmetadata:\n  name: "{{ .instance }}"\n`,
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "charts", "demo", "Chart.yaml"),
        `apiVersion: v2\nname: demo\nversion: 0.1.0\n`,
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "charts", "demo", "templates", "cm.yaml"),
        `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n`,
        "utf8",
      );

      const helmCalls: string[][] = [];
      const staged = stageRuntimeBundles({
        pluginDir,
        workDir,
        componentTypes: [
          {
            id: "postgres",
            displayName: "Postgres",
            schemaVersion: 1,
            settingsSchema: { type: "object", properties: {} },
            outputs: [],
            provisions: [
              {
                id: "cnpg",
                runtime: "kubernetes",
                config: {
                  type: "manifests",
                  manifests: ["manifests/cnpg.yaml"],
                },
                assets: [
                  {
                    kind: "file",
                    path: "./manifests/cnpg.yaml",
                    dest: "manifests/cnpg.yaml",
                  },
                ],
              },
              {
                id: "helm-local",
                runtime: "kubernetes",
                config: {
                  type: "helm",
                  helm: { chart: "charts/demo" },
                },
                assets: [
                  {
                    kind: "dir",
                    path: "./charts/demo",
                    dest: "charts/demo",
                  },
                ],
              },
              {
                id: "helm-remote",
                runtime: "kubernetes",
                config: {
                  type: "helm",
                  helm: { chart: "charts/redis-20.1.0" },
                },
                assets: [
                  {
                    kind: "helm-remote",
                    chart: "oci://registry-1.docker.io/bitnamicharts/redis",
                    version: "20.1.0",
                    dest: "charts/redis-20.1.0",
                  },
                ],
              },
            ],
          },
        ],
        execHelmPull: ({ argv }) => {
          helmCalls.push([...argv]);
          const untarIdx = argv.indexOf("--untardir");
          const untarDir = untarIdx >= 0 ? argv[untarIdx + 1] : undefined;
          assert.ok(untarDir !== undefined);
          mkdirSync(join(untarDir, "redis", "templates"), { recursive: true });
          writeFileSync(
            join(untarDir, "redis", "Chart.yaml"),
            "apiVersion: v2\nname: redis\nversion: 20.1.0\n",
            "utf8",
          );
          writeFileSync(
            join(untarDir, "redis", "templates", "svc.yaml"),
            "apiVersion: v1\nkind: Service\nmetadata:\n  name: redis\n",
            "utf8",
          );
        },
      });

      assert.equal(helmCalls.length, 1);
      assert.deepEqual(helmCalls[0], [
        "pull",
        "--version",
        "20.1.0",
        "--untar",
        "--untardir",
        join(workDir, "helm-tmp", "chart-1", "unpacked"),
        "--repository-config",
        join(workDir, "helm-tmp", "chart-1", "repositories.yaml"),
        "--",
        "oci://registry-1.docker.io/bitnamicharts/redis",
      ]);
      assert.equal(staged.bundles.length, 1);
      const bundle0 = staged.bundles[0];
      assert.ok(bundle0 !== undefined);
      assert.equal(bundle0.runtime, "kubernetes");

      // Inspect tar content contains all 3 staged assets
      const tarRaw = gunzipSync(bundle0.tarGz).toString("utf8");
      assert.ok(tarRaw.includes("manifests/cnpg.yaml"));
      assert.ok(tarRaw.includes("charts/demo/Chart.yaml"));
      assert.ok(tarRaw.includes("charts/redis-20.1.0/Chart.yaml"));

      // Auto-detected CNPG Cluster GVK for provision 0
      const detected = staged.detectedK8sResources.get(
        provisionDetectionKey("postgres", 0),
      );
      assert.deepEqual(detected, [
        { apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" },
      ]);

      // Merging into manifest preserves explicit entries & deduplicates
      const merged = mergeDetectedK8sResourcesIntoManifest(
        {
          componentTypes: [
            {
              id: "postgres",
              provisions: [
                {
                  id: "cnpg",
                  runtime: "kubernetes",
                  config: {
                    type: "manifests",
                    manifests: ["manifests/cnpg.yaml"],
                  },
                },
              ],
            },
          ],
        },
        staged.detectedK8sResources,
      );
      const cts = merged["componentTypes"];
      assert.ok(Array.isArray(cts));
      const ct0 = cts[0];
      assert.ok(isRecord(ct0));
      const provs = ct0["provisions"];
      assert.ok(Array.isArray(provs));
      const prov0 = provs[0];
      assert.ok(isRecord(prov0));
      const cfg0 = prov0["config"];
      assert.ok(isRecord(cfg0));
      assert.deepEqual(cfg0["requiredResources"], [
        { apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" },
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects Helm charts containing a crds/ directory", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-crds-"));
    try {
      const pluginDir = join(root, "plugin");
      const workDir = join(root, "work");
      mkdirSync(join(pluginDir, "charts", "bad", "crds"), { recursive: true });
      writeFileSync(
        join(pluginDir, "charts", "bad", "Chart.yaml"),
        "apiVersion: v2\nname: bad\nversion: 0.1.0\n",
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "charts", "bad", "crds", "crd.yaml"),
        "apiVersion: apiextensions.k8s.io/v1\nkind: CustomResourceDefinition\n",
        "utf8",
      );

      assert.throws(
        () =>
          stageRuntimeBundles({
            pluginDir,
            workDir,
            componentTypes: [
              {
                id: "bad",
                displayName: "Bad",
                schemaVersion: 1,
                settingsSchema: { type: "object", properties: {} },
                outputs: [],
                provisions: [
                  {
                    runtime: "kubernetes",
                    config: { type: "helm", helm: { chart: "charts/bad" } },
                    assets: [
                      {
                        kind: "dir",
                        path: "./charts/bad",
                        dest: "charts/bad",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        /contains a "crds\/" directory/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("enforces Windows cross-drive and traversal confinement in isPathInsideDir", () => {
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "C:\\Windows\\win.ini",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\",
        targetPath: "C:\\Windows\\win.ini",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "\\\\server\\share\\secret.yaml",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\",
        pathOps: win32,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin-evil\\secret.yaml",
        pathOps: win32,
      }),
      false,
    );

    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin",
        pathOps: win32,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin\\manifests\\cnpg.yaml",
        pathOps: win32,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin\\..foo.yaml",
        pathOps: win32,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin\\..config\\chart.yaml",
        pathOps: win32,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "D:\\plugin",
        targetPath: "D:\\plugin\\a..\\chart.yaml",
        pathOps: win32,
      }),
      true,
    );
  });

  it("enforces POSIX confinement and allows filenames starting with '..' in isPathInsideDir", () => {
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace",
        pathOps: posix,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin-evil/secret.yaml",
        pathOps: posix,
      }),
      false,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/etc/passwd",
        pathOps: posix,
      }),
      false,
    );

    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin",
        pathOps: posix,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin/manifests/cnpg.yaml",
        pathOps: posix,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin/..foo.yaml",
        pathOps: posix,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin/..config/chart.yaml",
        pathOps: posix,
      }),
      true,
    );
    assert.equal(
      isPathInsideDir({
        rootDir: "/workspace/plugin",
        targetPath: "/workspace/plugin/a../chart.yaml",
        pathOps: posix,
      }),
      true,
    );
  });

  it("allows valid filenames starting with '..' inside pluginDir when staging", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-dotdot-"));
    try {
      const pluginDir = join(root, "plugin");
      const workDir = join(root, "work");
      mkdirSync(join(pluginDir, "..config"), { recursive: true });
      writeFileSync(
        join(pluginDir, "..foo.yaml"),
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: foo\n",
        "utf8",
      );
      writeFileSync(
        join(pluginDir, "..config", "chart.yaml"),
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: cfg\n",
        "utf8",
      );

      const staged = stageRuntimeBundles({
        pluginDir,
        workDir,
        componentTypes: [
          {
            id: "dotdot",
            displayName: "DotDot",
            schemaVersion: 1,
            settingsSchema: { type: "object", properties: {} },
            outputs: [],
            provisions: [
              {
                runtime: "kubernetes",
                config: {
                  type: "manifests",
                  manifests: ["manifests/..foo.yaml", "..config/chart.yaml"],
                },
                assets: [
                  {
                    kind: "file",
                    path: "./..foo.yaml",
                    dest: "manifests/..foo.yaml",
                  },
                  {
                    kind: "dir",
                    path: "./..config",
                    dest: "..config",
                  },
                ],
              },
            ],
          },
        ],
      });

      assert.equal(staged.bundles.length, 1);
      const bundle0 = staged.bundles[0];
      assert.ok(bundle0 !== undefined);
      const tarRaw = gunzipSync(bundle0.tarGz).toString("utf8");
      assert.ok(tarRaw.includes("manifests/..foo.yaml"));
      assert.ok(tarRaw.includes("..config/chart.yaml"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects parent traversal and symlinked directories escaping pluginDir", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-escape-"));
    try {
      const pluginDir = join(root, "plugin");
      const outsideDir = join(root, "outside");
      const workDir = join(root, "work");
      mkdirSync(pluginDir, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      writeFileSync(join(root, "secret.yaml"), "secret: true\n", "utf8");
      writeFileSync(join(outsideDir, "leak.yaml"), "leak: true\n", "utf8");

      assert.throws(
        () =>
          stageRuntimeBundles({
            pluginDir,
            workDir,
            componentTypes: [
              {
                id: "escape-file",
                displayName: "EscapeFile",
                schemaVersion: 1,
                settingsSchema: { type: "object", properties: {} },
                outputs: [],
                provisions: [
                  {
                    runtime: "kubernetes",
                    assets: [
                      {
                        kind: "file",
                        path: "../secret.yaml",
                        dest: "manifests/secret.yaml",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        /escapes plugin directory/,
      );

      assert.throws(
        () =>
          stageRuntimeBundles({
            pluginDir,
            workDir,
            componentTypes: [
              {
                id: "escape-parent",
                displayName: "EscapeParent",
                schemaVersion: 1,
                settingsSchema: { type: "object", properties: {} },
                outputs: [],
                provisions: [
                  {
                    runtime: "kubernetes",
                    assets: [
                      {
                        kind: "dir",
                        path: "..",
                        dest: "manifests",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        /escapes plugin directory/,
      );

      const escapedLinkDir = join(pluginDir, "linked-outside");
      symlinkSync(
        outsideDir,
        escapedLinkDir,
        process.platform === "win32" ? "junction" : "dir",
      );

      assert.throws(
        () =>
          stageRuntimeBundles({
            pluginDir,
            workDir,
            componentTypes: [
              {
                id: "escape-symlink",
                displayName: "EscapeSymlink",
                schemaVersion: 1,
                settingsSchema: { type: "object", properties: {} },
                outputs: [],
                provisions: [
                  {
                    runtime: "kubernetes",
                    assets: [
                      {
                        kind: "file",
                        path: "./linked-outside/leak.yaml",
                        dest: "manifests/leak.yaml",
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        /escapes plugin directory/,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("accepts valid DNS-1035 provision.runtime labels and rejects traversal or invalid labels", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-label-"));
    try {
      const pluginDir = join(root, "plugin");
      const workDir = join(root, "work");
      mkdirSync(join(pluginDir, "manifests"), { recursive: true });
      writeFileSync(
        join(pluginDir, "manifests", "cm.yaml"),
        "apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ok\n",
        "utf8",
      );

      for (const validRuntime of ["kubernetes", "k8s-v2", "docker-compose"]) {
        const staged = stageRuntimeBundles({
          pluginDir,
          workDir,
          componentTypes: [
            {
              id: "valid-rt",
              displayName: "ValidRuntime",
              schemaVersion: 1,
              settingsSchema: { type: "object", properties: {} },
              outputs: [],
              provisions: [
                {
                  runtime: validRuntime,
                  assets: [
                    {
                      kind: "file",
                      path: "./manifests/cm.yaml",
                      dest: "manifests/cm.yaml",
                    },
                  ],
                },
              ],
            },
          ],
        });
        assert.equal(staged.bundles.length, 1);
        assert.equal(staged.bundles[0]?.runtime, validRuntime);
      }

      const invalidRuntimes = [
        "../evil",
        "../../escape",
        "a/b",
        "a\\b",
        "..",
        ".",
        "UPPER",
        "-leading",
        "trailing-",
        "1starts-with-digit",
        "",
        "a".repeat(64),
      ];

      for (const badRuntime of invalidRuntimes) {
        assert.throws(
          () =>
            stageRuntimeBundles({
              pluginDir,
              workDir,
              componentTypes: [
                {
                  id: "bad-rt",
                  displayName: "BadRuntime",
                  schemaVersion: 1,
                  settingsSchema: { type: "object", properties: {} },
                  outputs: [],
                  provisions: [
                    {
                      runtime: badRuntime,
                      assets: [
                        {
                          kind: "file",
                          path: "./manifests/cm.yaml",
                          dest: "manifests/cm.yaml",
                        },
                      ],
                    },
                  ],
                },
              ],
            }),
          /Invalid provision runtime/,
          `expected runtime "${badRuntime}" to be rejected`,
        );
      }

      // Also rejects invalid provision.runtime even when no assets are declared.
      assert.throws(
        () =>
          stageRuntimeBundles({
            pluginDir,
            workDir,
            componentTypes: [
              {
                id: "bad-rt-no-assets",
                displayName: "BadRuntimeNoAssets",
                schemaVersion: 1,
                settingsSchema: { type: "object", properties: {} },
                outputs: [],
                provisions: [
                  {
                    runtime: "../evil",
                  },
                ],
              },
            ],
          }),
        /Invalid provision runtime/,
      );

      // Ensure no directory escaped workDir/runtimes into workDir or root.
      assert.equal(existsSync(join(workDir, "evil")), false);
      assert.equal(existsSync(join(root, "evil")), false);
      assert.equal(existsSync(join(root, "escape")), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("builds safe helm pull args with option terminator and validated inputs", () => {
    assert.deepEqual(
      buildHelmPullArgs({
        chart: "oci://registry-1.docker.io/bitnamicharts/redis",
        version: "20.1.0",
        untarDir: "/tmp/unpacked",
        repoConfigPath: "/tmp/repositories.yaml",
      }),
      [
        "pull",
        "--version",
        "20.1.0",
        "--untar",
        "--untardir",
        "/tmp/unpacked",
        "--repository-config",
        "/tmp/repositories.yaml",
        "--",
        "oci://registry-1.docker.io/bitnamicharts/redis",
      ],
    );

    assert.deepEqual(
      buildHelmPullArgs({
        chart: "  my-chart  ",
        repo: "  https://charts.example.com/stable  ",
        version: " 1.2.3-rc.1+build.4 ",
        untarDir: "/tmp/unpacked",
        repoConfigPath: "/tmp/repositories.yaml",
      }),
      [
        "pull",
        "--repo",
        "https://charts.example.com/stable",
        "--version",
        "1.2.3-rc.1+build.4",
        "--untar",
        "--untardir",
        "/tmp/unpacked",
        "--repository-config",
        "/tmp/repositories.yaml",
        "--",
        "my-chart",
      ],
    );

    assert.deepEqual(
      buildHelmPullArgs({
        chart: "redis",
        repo: "http://localhost:8080/charts",
        version: "1.0.0",
        untarDir: "/tmp/unpacked",
        repoConfigPath: "/tmp/repositories.yaml",
      }),
      [
        "pull",
        "--repo",
        "http://localhost:8080/charts",
        "--version",
        "1.0.0",
        "--untar",
        "--untardir",
        "/tmp/unpacked",
        "--repository-config",
        "/tmp/repositories.yaml",
        "--",
        "redis",
      ],
    );

    // Whitespace-only repo omits --repo
    assert.deepEqual(
      buildHelmPullArgs({
        chart: "oci://ghcr.io/org/charts/demo",
        repo: "   ",
        version: "0.1.0",
        untarDir: "/tmp/unpacked",
        repoConfigPath: "/tmp/repositories.yaml",
      }),
      [
        "pull",
        "--version",
        "0.1.0",
        "--untar",
        "--untardir",
        "/tmp/unpacked",
        "--repository-config",
        "/tmp/repositories.yaml",
        "--",
        "oci://ghcr.io/org/charts/demo",
      ],
    );
  });

  it("rejects option injection and malformed inputs in buildHelmPullArgs", () => {
    const base = {
      untarDir: "/tmp/unpacked",
      repoConfigPath: "/tmp/repositories.yaml",
    };

    const invalidCharts = [
      "",
      "   ",
      "-",
      "-f",
      "--post-renderer=/bin/sh",
      "--repo=https://evil.example",
      " --version=1.0.0",
      "my chart",
      "redis\tchart",
      "redis\n--evil",
      "redis\0",
      "\x1bredis",
      "redis\x7f",
    ];
    for (const chart of invalidCharts) {
      assert.throws(
        () =>
          buildHelmPullArgs({
            ...base,
            chart,
            version: "1.0.0",
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /Invalid remote Helm chart reference/.test(err.message),
        `expected chart "${chart}" to be rejected`,
      );
    }

    const invalidVersions = [
      "",
      "   ",
      "latest",
      "LATEST",
      " Latest ",
      "-v",
      "--devel",
      "--repo=https://evil.example",
      " -1.0.0",
      "1.0.0 --devel",
      "1.0.0\n2.0.0",
      "1.0.0\0",
    ];
    for (const version of invalidVersions) {
      assert.throws(
        () =>
          buildHelmPullArgs({
            ...base,
            chart: "redis",
            version,
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /requires a pinned version/.test(err.message),
        `expected version "${version}" to be rejected`,
      );
    }

    const malformedRepos = [
      "not-a-url",
      "--insecure-skip-tls-verify",
      "-r",
      "http://",
      "://missing-scheme",
      "https://charts.example.com --evil",
      "https://charts.example.com/my repo",
      "https://charts.example.com\n",
      "https://charts.example.com\r\n",
      "https://charts.example.com\0",
      "\n",
    ];
    for (const repo of malformedRepos) {
      assert.throws(
        () =>
          buildHelmPullArgs({
            ...base,
            chart: "redis",
            version: "1.0.0",
            repo,
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /Invalid Helm repository URL/.test(err.message),
        `expected repo "${repo}" to be rejected as invalid URL`,
      );
    }

    const unsupportedProtocolRepos = [
      "file:///etc/passwd",
      "javascript:alert(1)",
      "ftp://charts.example.com",
      "oci://registry.example.com/charts",
      "data:text/plain,hello",
    ];
    for (const repo of unsupportedProtocolRepos) {
      assert.throws(
        () =>
          buildHelmPullArgs({
            ...base,
            chart: "redis",
            version: "1.0.0",
            repo,
          }),
        (err: unknown) =>
          err instanceof CliError &&
          /Unsupported Helm repository URL protocol/.test(err.message),
        `expected repo "${repo}" to be rejected for unsupported protocol`,
      );
    }
  });

  it("rejects malicious helm-remote assets in stageRuntimeBundles without invoking helm", () => {
    const root = mkdtempSync(join(tmpdir(), "moonrake-rt-helm-inj-"));
    try {
      const pluginDir = join(root, "plugin");
      const workDir = join(root, "work");
      mkdirSync(pluginDir, { recursive: true });

      let helmInvocations = 0;
      const cases = [
        {
          chart: "--post-renderer=/bin/sh",
          version: "1.0.0",
          pattern: /Invalid remote Helm chart reference/,
        },
        {
          chart: "redis",
          version: "--devel",
          pattern: /requires a pinned version/,
        },
        {
          chart: "redis",
          repo: "file:///etc/passwd",
          version: "1.0.0",
          pattern: /Unsupported Helm repository URL protocol/,
        },
        {
          chart: "redis",
          repo: "not-a-valid-url",
          version: "1.0.0",
          pattern: /Invalid Helm repository URL/,
        },
      ];

      for (const tc of cases) {
        assert.throws(
          () =>
            stageRuntimeBundles({
              pluginDir,
              workDir,
              componentTypes: [
                {
                  id: "helm-inj",
                  displayName: "HelmInjection",
                  schemaVersion: 1,
                  settingsSchema: { type: "object", properties: {} },
                  outputs: [],
                  provisions: [
                    {
                      runtime: "kubernetes",
                      assets: [
                        {
                          kind: "helm-remote",
                          chart: tc.chart,
                          ...(tc.repo !== undefined ? { repo: tc.repo } : {}),
                          version: tc.version,
                          dest: "charts/redis",
                        },
                      ],
                    },
                  ],
                },
              ],
              execHelmPull: () => {
                helmInvocations += 1;
              },
            }),
          (err: unknown) =>
            err instanceof CliError && tc.pattern.test(err.message),
        );
      }

      assert.equal(helmInvocations, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
