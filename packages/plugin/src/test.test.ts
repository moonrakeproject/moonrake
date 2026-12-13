import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  ActionValidationError,
  defineComponent,
  definePanels,
  definePlugin,
  PluginError,
  resource,
  workload,
} from "../dist/index.js";
import { evalWhen, renderTemplate, testPlugin } from "../dist/test.js";

describe("workload template & when renderer", () => {
  it("evaluates gojq when expressions and rejects missing leading dots or unknown keys", () => {
    const settings = {
      persistence: "rdb",
      jetstreamEnabled: true,
      publicDomain: "",
      replicas: 2,
    };
    const known = new Set(Object.keys(settings));

    assert.equal(evalWhen('.persistence == "rdb"', settings, known), true);
    assert.equal(evalWhen('.persistence != "none"', settings, known), true);
    assert.equal(evalWhen('.persistence == "aof"', settings, known), false);
    assert.equal(evalWhen(".jetstreamEnabled", settings, known), true);
    assert.equal(
      evalWhen('(.publicDomain // "") != ""', settings, known),
      false,
    );
    assert.equal(
      evalWhen(".replicas >= 2 and .jetstreamEnabled", settings, known),
      true,
    );
    assert.equal(evalWhen(".jetstreamEnabled | not", settings, known), false);

    // Rejects missing leading dot (real gojq error)
    assert.throws(
      () => evalWhen('publicDomain != ""', settings, known),
      /did you mean "\.publicDomain"\?/,
    );
    // Rejects typos in setting names
    assert.throws(
      () => evalWhen('.persistance == "rdb"', settings, known),
      /unknown setting "\.persistance"/,
    );
  });

  it("renders Go templates with helpers, pipes, conditionals, and strict missing-key checks", () => {
    const data = {
      settings: {
        image: "ghcr.io/acme/web",
        tag: "1.2.3",
        jetstreamEnabled: true,
        databaseUrl:
          "postgresql://alice:s3cr%40t@db.internal:5432/app?sslmode=require",
      },
      secrets: { password: "secret-value" },
      service: { host: "cache.acme-prod.svc", port: { valkey: "6379" } },
      route: { url: "" },
      outputs: { S3_ENDPOINT: "http://s3.acme.svc:8333" },
    };

    assert.equal(
      renderTemplate("{{ imageRef .settings.image .settings.tag }}", data),
      "ghcr.io/acme/web:1.2.3",
    );
    assert.equal(
      renderTemplate("{{ pgToJdbc .settings.databaseUrl }}", data),
      "jdbc:postgresql://db.internal:5432/app?sslmode=require",
    );
    assert.equal(
      renderTemplate("{{ pgUser .settings.databaseUrl }}", data),
      "alice",
    );
    assert.equal(
      renderTemplate("{{ pgPassword .settings.databaseUrl }}", data),
      "s3cr@t",
    );
    assert.equal(
      renderTemplate("{{ .route.url | default .outputs.S3_ENDPOINT }}", data),
      "http://s3.acme.svc:8333",
    );
    assert.equal(
      renderTemplate(
        "port: 4222\n{{ if .settings.jetstreamEnabled -}}\njetstream {}\n{{ end -}}",
        data,
      ),
      "port: 4222\njetstream {}\n",
    );

    assert.throws(
      () => renderTemplate("{{ .settings.maxMem }}", data),
      /unknown key "\.settings\.maxMem"/,
    );
    assert.throws(
      () => renderTemplate("{{ .service.port.redis }}", data),
      /unknown key "\.service\.port\.redis"/,
    );
  });
});

describe("testPlugin harness", () => {
  const cacheSettings = z.object({
    version: z.enum(["7", "8"]).default("8"),
    persistence: z.enum(["rdb", "aof", "none"]).default("rdb"),
    memoryMb: z.number().int().min(32).default(256),
  });

  const cache = defineComponent({
    displayName: "Cache",
    icon: "zap",
    workload: {
      kind: "stateful",
      image: "valkey/valkey:{{ .settings.version }}-alpine",
      ports: [{ name: "valkey", port: 6379 }],
      secrets: {
        password: { generate: "alphanumeric", length: 24 },
      },
      args: [
        "valkey-server",
        "--requirepass",
        "{{ .secrets.password }}",
        { when: '.persistence == "rdb"', value: ["--save", "60", "1"] },
        { when: '.persistence == "none"', value: ["--save", ""] },
      ],
      volumes: [
        {
          name: "data",
          mountPath: "/data",
          size: "10Gi",
          when: '.persistence != "none"',
        },
      ],
    },
    settings: cacheSettings,
    outputs: {
      CACHE_HOST: { value: "{{ .service.host }}" },
      CACHE_PORT: { value: "{{ .service.port.valkey }}" },
      CACHE_PASSWORD: { value: "{{ .secrets.password }}", sensitive: true },
      CACHE_URL: {
        value:
          "redis://:{{ .secrets.password }}@{{ .outputs.CACHE_HOST }}:{{ .outputs.CACHE_PORT }}",
        sensitive: true,
      },
    },
  });

  const components = { cache };
  const actions = {
    keys: {
      get: cache.query
        .input(z.object({ key: z.string().min(1) }))
        .handler(async ({ ctx, input }) => ({
          key: input.key,
          host: ctx.outputs.CACHE_HOST,
        })),
      del: cache.mutation
        .input(z.object({ key: z.string().min(1) }))
        .handler(async ({ input }) => ({ deleted: input.key })),
    },
    jobs: {
      backup: cache.mutation.handler(
        async ({ ctx }) => await ctx.platform.jobs.run({ image: "busybox:1" }),
      ),
    },
  };

  const panels = definePanels<typeof components, typeof actions>([
    {
      id: "browser",
      title: "Key Browser",
      target: "cache",
      visible: ({ can, settings }) =>
        can.keys.get() && settings.memoryMb >= 128,
      component: async () => ({ default: () => null }),
    },
  ]);

  const plugin = definePlugin({
    name: "cache-test",
    version: "1.0.0",
    components,
    actions,
    panels,
    capabilities: [],
  });

  it("validates manifest, workloads, outputs, and panels in one call", () => {
    const t = testPlugin(plugin);
    const manifest = t.validate();
    assert.equal(manifest.name, "cache-test");
    assert.deepEqual(
      manifest.panels.map((p) => p.id),
      ["browser"],
    );
  });

  it("renders component workload and outputs with typed settings", () => {
    const t = testPlugin(plugin);

    const rdb = t.component("cache", { persistence: "rdb", memoryMb: 512 });
    assert.equal(rdb.settings.version, "8");
    assert.equal(rdb.workload.image, "valkey/valkey:8-alpine");
    assert.ok(rdb.workload.args.includes("--save"));
    assert.equal(rdb.workload.volumes.length, 1);
    assert.equal(rdb.outputs.CACHE_PORT, "6379");
    assert.equal(rdb.secrets["password"]?.length, 24);
    assert.ok(
      rdb.outputs.CACHE_URL.startsWith(`redis://:${rdb.secrets["password"]}@`),
    );

    const none = t.component("cache", { persistence: "none" });
    assert.equal(none.workload.volumes.length, 0);
    assert.deepEqual(none.workload.args.slice(-2), ["--save", ""]);
  });

  it("enforces role permissions, fine-grained allow lists, panel visibility, and capabilities", async () => {
    const t = testPlugin(plugin);
    const instance = t.component("cache");

    const viewer = instance.with({ role: "viewer" });
    assert.deepEqual(viewer.visiblePanels(), ["browser"]);
    const got = await viewer.actions.keys.get({ key: "a" });
    assert.equal(got.key, "a");

    await assert.rejects(
      () => viewer.actions.keys.del({ key: "a" }),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    const lowMem = t
      .component("cache", { memoryMb: 64 })
      .with({ role: "viewer" });
    assert.deepEqual(lowMem.visiblePanels(), []);

    const noneRole = instance.with({ role: "none" });
    assert.deepEqual(noneRole.visiblePanels(), []);

    const delOnly = instance.with({ allow: ["keys.del"] });
    assert.deepEqual(delOnly.visiblePanels(), []);
    assert.deepEqual(await delOnly.actions.keys.del({ key: "a" }), {
      deleted: "a",
    });

    // Capability enforcement: plugin did not declare "jobs:run"
    await assert.rejects(
      () => instance.actions.jobs.backup(),
      (err: unknown) => err instanceof PluginError && err.code === "FORBIDDEN",
    );

    // Input validation
    await assert.rejects(
      () => instance.actions.keys.get({ key: "" }),
      ActionValidationError,
    );
  });

  it("fails validate() when a workload template has a broken when expression or unknown key", () => {
    const brokenComp = defineComponent({
      displayName: "Broken",
      workload: {
        kind: "stateless",
        image: "busybox:{{ .settings.nonExistentTag }}",
      },
      settings: z.object({ version: z.string().default("1") }),
    });
    const brokenPlugin = definePlugin({
      name: "broken",
      version: "1.0.0",
      components: { broken: brokenComp },
    });

    assert.throws(
      () => testPlugin(brokenPlugin).validate(),
      /unknown key "\.settings\.nonExistentTag"/,
    );
  });

  it("preserves the selected non-default provider across start() for schema validation, outputs, and live .with()", async () => {
    const coreSettings = z
      .object({
        engine: z.literal("core").default("core"),
      })
      .strict();

    const customSettings = z
      .object({
        engine: z.literal("custom").default("custom"),
        tag: z.string().default("1.0"),
        customOption: z.string().min(1),
      })
      .strict();

    const multiProviderCache = defineComponent({
      displayName: "Multi-Provider Cache",
      provision: [
        resource.kv({
          id: "core",
          settings: coreSettings,
          outputs: {
            PROVIDER_NAME: { value: "core" },
            CORE_HOST: { value: "{{ .service.host }}" },
          },
        }),
        workload({
          id: "custom",
          kind: "stateful",
          image: "custom-cache:{{ .settings.tag }}",
          ports: [{ name: "custom", port: 6380 }],
          settings: customSettings,
          outputs: {
            PROVIDER_NAME: { value: "custom" },
            CUSTOM_HOST: { value: "{{ .service.host }}" },
            CUSTOM_PORT: { value: "{{ .service.port.custom }}" },
          },
        }),
      ],
    });

    const multiPlugin = definePlugin({
      name: "multi-provider-test",
      version: "1.0.0",
      components: { cache: multiProviderCache },
      actions: {
        inspect: multiProviderCache.query.handler(({ ctx }) => ({
          settings: { ...ctx.settings },
          outputs: { ...ctx.outputs },
        })),
      },
    });

    const stubUrl = "testcontainers-stub:///index.mjs";
    const stubSource = `
export const Wait = {
  forListeningPorts() {
    return {};
  },
  forHttp() {
    return {
      forStatusCodeMatching() {
        return {};
      },
    };
  },
};

export class GenericContainer {
  constructor(image) {
    this.image = image;
    this.ports = [];
  }
  withExposedPorts(...ports) {
    this.ports.push(...ports);
    return this;
  }
  withEntrypoint() { return this; }
  withCommand() { return this; }
  withEnvironment() { return this; }
  withCopyContentToContainer() { return this; }
  withWaitStrategy() { return this; }
  withStartupTimeout() { return this; }
  async start() {
    const image = this.image;
    const ports = [...this.ports];
    return {
      getHost() {
        return "127.0.0.1";
      },
      getMappedPort(port) {
        return 40000 + port;
      },
      async exec() {
        return {
          exitCode: 0,
          output: JSON.stringify({ image, ports }),
        };
      },
      async stop() {},
    };
  }
}
`;

    const hooks = registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === "testcontainers") {
          return {
            shortCircuit: true,
            url: stubUrl,
          };
        }
        return nextResolve(specifier, context);
      },
      load(url, context, nextLoad) {
        if (url === stubUrl) {
          return {
            shortCircuit: true,
            format: "module",
            source: stubSource,
          };
        }
        return nextLoad(url, context);
      },
    });

    try {
      const live = await testPlugin(multiPlugin)
        .component("cache")
        .with({
          provider: "custom",
          settings: {
            engine: "custom",
            tag: "2.0",
            customOption: "enabled",
          },
        })
        .start();

      try {
        const containerInfo = await live.container.exec(["inspect"]);
        assert.deepEqual(JSON.parse(containerInfo.output), {
          image: "custom-cache:2.0",
          ports: [6380],
        });

        assert.equal(live.workload.image, "custom-cache:2.0");
        assert.deepEqual(live.settings, {
          engine: "custom",
          tag: "2.0",
          customOption: "enabled",
        });
        assert.deepEqual(live.outputs, {
          PROVIDER_NAME: "custom",
          CUSTOM_HOST: "127.0.0.1",
          CUSTOM_PORT: "46380",
        });

        const inspected = await live.actions.inspect();
        assert.deepEqual(inspected, {
          settings: {
            engine: "custom",
            tag: "2.0",
            customOption: "enabled",
          },
          outputs: {
            PROVIDER_NAME: "custom",
            CUSTOM_HOST: "127.0.0.1",
            CUSTOM_PORT: "46380",
          },
        });

        const viewerLive = live.with({ role: "viewer" });
        assert.equal(viewerLive.workload.image, "custom-cache:2.0");
        assert.deepEqual(viewerLive.settings, {
          engine: "custom",
          tag: "2.0",
          customOption: "enabled",
        });
        assert.deepEqual(viewerLive.outputs, {
          PROVIDER_NAME: "custom",
          CUSTOM_HOST: "127.0.0.1",
          CUSTOM_PORT: "46380",
        });
      } finally {
        await live.close();
      }
    } finally {
      hooks.deregister();
    }
  });
});
