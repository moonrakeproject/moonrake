import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pluginLoader } from "../plugin_loader.ts";
import {
  MIGRATIONS_JOURNAL_VERSION,
  schemaSnapshot,
} from "../schema_snapshot.ts";
import { CliError, type CliRuntime, type JsonObject } from "../types.ts";
import { cliUi } from "../ui.ts";

export interface InitCommandArgs {
  runtime: CliRuntime;
  name?: string;
  dir?: string;
}

function toDisplayName(slug: string): string {
  return slug
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function toCamelCase(slug: string): string {
  const parts = slug.split("-").filter((part) => part.length > 0);
  if (parts.length === 0) {
    return "component";
  }
  return parts
    .map((part, idx) =>
      idx === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("");
}

function writeProjectFile(
  rootDir: string,
  relPath: string,
  content: string,
): void {
  const fullPath = join(rootDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function createInitialSettingsSchema(): JsonObject {
  return {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    type: "object",
    properties: {
      image: {
        default: "nginx:alpine",
        description: "Container image",
        type: "string",
        "x-moonrake": {
          widget: "text",
          group: "Runtime",
          order: 0,
        },
      },
      port: {
        default: 8080,
        description: "Container port",
        type: "integer",
        minimum: 1,
        maximum: 65535,
        "x-moonrake": {
          widget: "number",
          group: "Runtime",
          order: 1,
        },
      },
      replicas: {
        default: 1,
        description: "Number of replicas",
        type: "integer",
        minimum: 1,
        maximum: 10,
        "x-moonrake": {
          widget: "number",
          group: "Scaling",
          order: 2,
        },
      },
    },
    required: ["image", "port", "replicas"],
    additionalProperties: false,
  };
}

function buildPackageJson(name: string): string {
  const pkg = {
    name: `moonrake-plugin-${name}`,
    version: "0.1.0-alpha.1",
    private: true,
    type: "module",
    scripts: {
      serve: "moonrake plugin serve",
      build: "moonrake plugin build",
      migrate: "moonrake plugin migrate",
      typecheck: "tsc --noEmit",
      test: "node --test src/**/*.test.ts",
    },
    dependencies: {
      "@moonrake/plugin": "^0.1.0-alpha.1",
      "@moonrake/ui": "^0.1.0-alpha.1",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      zod: "^4.0.0",
    },
    devDependencies: {
      "@moonrake/cli": "^0.1.0-alpha.1",
      "@types/node": "^24.0.0",
      "@types/react": "^19.0.0",
      "@types/react-dom": "^19.0.0",
      "@vitejs/plugin-react": "^6.0.0",
      typescript: "^6.0.0",
      vite: "^8.0.0",
    },
  };
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function buildDockerfile(): string {
  return `FROM node:24-alpine

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev || npm install --omit=dev

COPY src ./src

USER 1000:1000
ENV NODE_ENV=production
ENV PORT=8080
ENV HOST=0.0.0.0

EXPOSE 8080

CMD ["./node_modules/.bin/moonrake-serve"]
`;
}

function buildSettingsTs(): string {
  return `import { z } from "zod";

export const settings = z.object({
  image: z
    .string()
    .default("nginx:alpine")
    .meta({
      description: "Container image",
      widget: "text",
      group: "Runtime",
    }),
  port: z
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(8080)
    .meta({
      description: "Container port",
      widget: "number",
      group: "Runtime",
    }),
  replicas: z
    .number()
    .int()
    .min(1)
    .max(10)
    .default(1)
    .meta({
      description: "Number of replicas",
      widget: "number",
      group: "Scaling",
    }),
});
`;
}

function buildComponentTs(displayName: string, varName: string): string {
  return `import { defineComponent } from "@moonrake/plugin";
import { settings } from "./settings.ts";

export const ${varName} = defineComponent({
  displayName: "${displayName}",
  description: "Managed ${displayName} component",
  settings,
  workload: {
    kind: "stateless",
    image: "{{ .settings.image }}",
    replicas: "{{ .settings.replicas }}",
    ports: [
      {
        name: "http",
        port: "{{ .settings.port }}",
      },
    ],
  },
  outputs: {
    HOST: {
      description: "Cluster DNS hostname for the component",
      value: "{{ .service.host }}",
    },
  },
});
`;
}

function buildComponentsIndexTs(name: string, varName: string): string {
  const entry = varName === name ? `  ${varName},` : `  "${name}": ${varName},`;
  return `import { ${varName} } from "./${name}/index.ts";

export const components = {
${entry}
};
`;
}

function buildActionsIndexTs(
  name: string,
  displayName: string,
  varName: string,
): string {
  return `import { z } from "zod";
import { ${varName} } from "../components/${name}/index.ts";

export const actions = {
  status: ${varName}.query
    .displayName("Status")
    .description("Check runtime status of the ${displayName} component")
    .output(
      z.object({
        ok: z.boolean(),
        component: z.string(),
        host: z.string(),
      }),
    )
    .handler(async ({ ctx }) => ({
      ok: true,
      component: ctx.component,
      host: ctx.outputs.HOST ?? "",
    })),
};
`;
}

function buildPluginTs(name: string, displayName: string): string {
  return `import { definePlugin } from "@moonrake/plugin";
import { actions } from "./actions/index.ts";
import { components } from "./components/index.ts";
import panels from "./panels.ts";

export default definePlugin({
  name: "${name}",
  displayName: "${displayName}",
  description: "Moonrake plugin for ${displayName}",
  version: "0.1.0-alpha.1",
  capabilities: [],
  components,
  actions,
  panels,
});
`;
}

function buildApiTs(): string {
  return `import { createClient } from "@moonrake/plugin/react";
import type plugin from "./plugin.ts";

export const api = createClient<typeof plugin>();
`;
}

function buildPanelsTs(name: string): string {
  return `import { definePanels } from "@moonrake/plugin";
import type { actions } from "./actions/index.ts";
import type { components } from "./components/index.ts";

export default definePanels<typeof components, typeof actions>([
  {
    id: "overview",
    title: "Overview",
    target: "${name}",
    visible: ({ can }) => can.status(),
    component: () => import("./panels/overview.tsx"),
  },
]);
`;
}

function buildOverviewPanelTsx(displayName: string): string {
  return `import { ActionButton, StatusBadge } from "@moonrake/ui";
import { api } from "../api.ts";

export default function OverviewPanel() {
  const { component, settings } = api.useComponent();
  const statusQuery = api.status.useQuery();

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold">${displayName}</h2>
          <p className="text-xs text-muted-foreground">{component}</p>
        </div>
        <StatusBadge
          tone={statusQuery.data?.ok ? "success" : "neutral"}
          dot
        >
          {statusQuery.data?.ok ? "Healthy" : "Checking"}
        </StatusBadge>
      </div>

      <div className="rounded-md border p-3 text-xs">
        <div className="font-medium">Settings</div>
        <pre className="mt-1 overflow-auto font-mono text-muted-foreground">
          {JSON.stringify(settings, null, 2)}
        </pre>
      </div>

      <div className="flex items-center gap-2">
        <ActionButton
          isLoading={statusQuery.isFetching}
          loadingLabel="Checking..."
          onAction={async () => {
            await statusQuery.refetch();
          }}
        >
          Refresh Status
        </ActionButton>
      </div>

      {statusQuery.error && (
        <p className="text-xs text-destructive">{statusQuery.error.message}</p>
      )}
    </div>
  );
}
`;
}

function buildPluginTestTs(name: string): string {
  return `import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { testPlugin } from "@moonrake/plugin/test";
import plugin from "./plugin.ts";

describe("${name} plugin", () => {
  const t = testPlugin(plugin);

  it("passes contract validation", () => {
    t.validate();
  });

  it("renders workload and returns component status", async () => {
    const instance = t.component("${name}", { replicas: 2 }).with({
      component: "my-${name}",
      project: "acme",
      environment: "dev",
    });

    assert.equal(instance.workload.replicas, 2);
    assert.deepEqual(instance.with({ role: "viewer" }).visiblePanels(), [
      "overview",
    ]);

    const result = await instance.actions.status();
    assert.deepEqual(result, {
      ok: true,
      component: "my-${name}",
      host: "my-${name}.acme-dev.svc",
    });
  });
});
`;
}

function buildReleaseWorkflowYaml(): string {
  return `name: Release Plugin

on:
  push:
    tags:
      - "v*"

permissions:
  contents: read
  packages: write

jobs:
  release:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - name: Setup Node.js
        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: "24"

      - name: Install dependencies
        run: npm ci || npm install

      - name: Typecheck
        run: npm run typecheck

      - name: Test
        run: npm test

      - name: Build and push backend image and OCI plugin artifact
        env:
          GITHUB_ACTOR: \${{ github.actor }}
          GITHUB_REPOSITORY: \${{ github.repository }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REF_NAME: \${{ github.ref_name }}
        run: |
          set -euo pipefail
          repo="$(printf '%s' "\${GITHUB_REPOSITORY}" | tr '[:upper:]' '[:lower:]')"
          version="\${REF_NAME#v}"
          backend_image="ghcr.io/\${repo}-backend:\${version}"
          printf '%s' "\${GITHUB_TOKEN}" | docker login ghcr.io -u "\${GITHUB_ACTOR}" --password-stdin
          docker buildx create --driver docker-container --use
          docker buildx build --platform linux/amd64,linux/arm64 --push \
            --label "org.opencontainers.image.source=\${GITHUB_SERVER_URL}/\${GITHUB_REPOSITORY}" \
            --label "org.opencontainers.image.version=\${version}" \
            -t "\${backend_image}" .
          npm run build -- --version "\${version}" --image "\${backend_image}" --push "ghcr.io/\${repo}:\${version}"
          npm run build -- --version "\${version}" --image "\${backend_image}" --push "ghcr.io/\${repo}:\${REF_NAME}"
`;
}

function buildTsConfig(): string {
  const tsconfig = {
    compilerOptions: {
      target: "ES2024",
      lib: ["ES2024", "DOM", "DOM.Iterable"],
      module: "ESNext",
      moduleResolution: "Bundler",
      allowImportingTsExtensions: true,
      types: ["node"],
      jsx: "react-jsx",
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      verbatimModuleSyntax: true,
      erasableSyntaxOnly: true,
    },
    include: ["src"],
  };
  return `${JSON.stringify(tsconfig, null, 2)}\n`;
}

function buildGitignore(): string {
  return `node_modules/
dist/
.moonrake/dist/
.moonrake/dev-ui/
*.tgz
.DS_Store
`;
}

function buildReadme(name: string, displayName: string): string {
  return `# ${displayName} Moonrake Plugin

Moonrake plugin providing the \`${name}\` component type, \`status\` action, and \`overview\` UI panel.

## Serving the Backend

\`moonrake plugin serve\` starts the ConnectRPC backend locally from \`src/plugin.ts\` (in production, the \`Dockerfile\` runs \`moonrake-serve\` from \`@moonrake/plugin\`):

\`\`\`bash
npm install
npm run serve
\`\`\`

## Schema Migrations

When you change settings in \`src/components/${name}/settings.ts\`, generate a \`gojq\` (\`.jq\`) migration and update the Drizzle-style journal:

\`\`\`bash
npm run migrate
\`\`\`

Migrations live under \`migrations/${name}/\` with snapshots and \`migrations/meta/_journal.json\`.

## Building & Publishing

\`moonrake plugin build\` bundles \`src/panels.ts\` into a single lazy ESM entry and packages the plugin manifest, UI bundle, and \`migrations/\` into an OCI 1.1 artifact:

\`\`\`bash
npm run build
npm run build -- --push ghcr.io/<org>/moonrake-plugin-${name}:v0.1.0
\`\`\`
`;
}

async function run(args: InitCommandArgs): Promise<number> {
  const ui = cliUi.create(args.runtime);
  ui.intro("moonrake plugin init");

  let name = args.name?.trim();
  let dir = args.dir?.trim();

  if (!name && ui.interactive) {
    name = (
      await ui.text({
        message: "Plugin name (lowercase DNS-1035 label)",
        placeholder: "my-plugin",
        validate: (value) => {
          const trimmed = value?.trim() ?? "";
          if (trimmed.length === 0) {
            return "Plugin name is required.";
          }
          try {
            pluginLoader.assertDns1035Label(trimmed, "plugin name", 47);
            return undefined;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        },
      })
    ).trim();

    if (!dir) {
      const enteredDir = (
        await ui.text({
          message: "Target directory",
          placeholder: `./${name}`,
          defaultValue: name,
        })
      ).trim();
      if (enteredDir.length > 0) {
        dir = enteredDir;
      }
    }
  }

  if (!name) {
    throw new CliError(
      'Missing plugin name. Usage: "moonrake plugin init <name> [--dir <path>]".',
    );
  }

  pluginLoader.assertDns1035Label(name, "plugin name", 47);

  const targetDir = dir
    ? resolve(args.runtime.cwd, dir)
    : resolve(args.runtime.cwd, name);

  if (existsSync(targetDir)) {
    const existingEntries = readdirSync(targetDir);
    if (existingEntries.length > 0) {
      throw new CliError(
        `Target directory "${targetDir}" already exists and is not empty.`,
      );
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }

  const spin = ui.spinner();
  spin.start(`Scaffolding "${name}" in ${targetDir}...`);

  const displayName = toDisplayName(name);
  const varName = toCamelCase(name);

  writeProjectFile(targetDir, "package.json", buildPackageJson(name));
  writeProjectFile(targetDir, "tsconfig.json", buildTsConfig());
  writeProjectFile(targetDir, "Dockerfile", buildDockerfile());
  writeProjectFile(targetDir, ".gitignore", buildGitignore());
  writeProjectFile(targetDir, "README.md", buildReadme(name, displayName));

  writeProjectFile(
    targetDir,
    `src/components/${name}/settings.ts`,
    buildSettingsTs(),
  );
  writeProjectFile(
    targetDir,
    `src/components/${name}/index.ts`,
    buildComponentTs(displayName, varName),
  );
  writeProjectFile(
    targetDir,
    "src/components/index.ts",
    buildComponentsIndexTs(name, varName),
  );
  writeProjectFile(
    targetDir,
    "src/actions/index.ts",
    buildActionsIndexTs(name, displayName, varName),
  );
  writeProjectFile(
    targetDir,
    "src/plugin.ts",
    buildPluginTs(name, displayName),
  );
  writeProjectFile(targetDir, "src/api.ts", buildApiTs());
  writeProjectFile(targetDir, "src/panels.ts", buildPanelsTs(name));
  writeProjectFile(
    targetDir,
    "src/panels/overview.tsx",
    buildOverviewPanelTsx(displayName),
  );
  writeProjectFile(targetDir, "src/plugin.test.ts", buildPluginTestTs(name));

  const initialSnap = schemaSnapshot.writeVersionSnapshot({
    pluginDir: targetDir,
    componentType: name,
    schemaVersion: 1,
    schema: createInitialSettingsSchema(),
  });
  schemaSnapshot.writeJournal({
    pluginDir: targetDir,
    journal: {
      version: MIGRATIONS_JOURNAL_VERSION,
      entries: [
        {
          componentType: name,
          schemaVersion: 1,
          tag: schemaSnapshot.formatMigrationTag(1, "initial"),
          snapshot: initialSnap.relPath,
          when: Date.now(),
        },
      ],
    },
  });

  writeProjectFile(
    targetDir,
    ".github/workflows/release.yml",
    buildReleaseWorkflowYaml(),
  );

  spin.stop(`Initialized Moonrake plugin "${name}" in ${targetDir}`);

  ui.note(
    [`cd ${dir ?? name}`, "npm install", "npm run build"].join("\n"),
    "Next steps",
  );
  ui.outro(
    ui.interactive
      ? `Plugin ${ui.pc.cyan(name)} is ready!`
      : `Initialized Moonrake plugin "${name}" in ${targetDir}`,
  );

  return 0;
}

export const initCommand = {
  run,
};
