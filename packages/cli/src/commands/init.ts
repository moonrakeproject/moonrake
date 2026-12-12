import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseCommandArgs } from "../args.ts";
import { pluginLoader } from "../plugin_loader.ts";
import {
  MIGRATIONS_JOURNAL_VERSION,
  schemaSnapshot,
} from "../schema_snapshot.ts";
import { CliError, type CliRuntime, type JsonObject } from "../types.ts";

export interface InitCommandArgs {
  argv: readonly string[];
  runtime: CliRuntime;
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
    version: "0.1.0",
    private: true,
    type: "module",
    scripts: {
      dev: "moonrake dev",
      serve: "moonrake serve",
      build: "moonrake build",
      migrate: "moonrake migrate",
      typecheck: "tsc --noEmit",
      test: "node --test src/**/*.test.ts",
    },
    dependencies: {
      "@moonrake/plugin": "^0.1.0",
      "@moonrake/ui": "^0.1.0",
      react: "^19.0.0",
      "react-dom": "^19.0.0",
      zod: "^4.0.0",
    },
    devDependencies: {
      "@moonrake/cli": "^0.1.0",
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

function buildComponentTs(
  name: string,
  displayName: string,
  varName: string,
): string {
  return `import { defineComponent } from "@moonrake/plugin";
import { z } from "zod";

export const ${varName}Settings = z.object({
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

export const ${varName} = defineComponent({
  displayName: "${displayName}",
  description: "Managed ${displayName} component",
  chart: "charts/${name}",
  settings: ${varName}Settings,
  outputs: {
    HOST: {
      description: "Cluster DNS hostname for the component",
      source: "service:{{ .Release.Name }}:host",
    },
  },
});
`;
}

function buildPluginTs(
  name: string,
  displayName: string,
  varName: string,
): string {
  const componentEntry =
    varName === name ? `    ${varName},` : `    "${name}": ${varName},`;

  return `import { definePlugin } from "@moonrake/plugin";
import { z } from "zod";
import { ${varName} } from "./component.ts";

export const plugin = definePlugin({
  name: "${name}",
  displayName: "${displayName}",
  description: "Moonrake plugin for ${displayName}",
  version: "0.1.0",
  components: {
${componentEntry}
  },
  actions: {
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
  },
});

export default plugin;
`;
}

function buildApiTs(): string {
  return `import { createClient } from "@moonrake/plugin/react";
import type { plugin } from "./plugin.ts";

export const api = createClient<typeof plugin>();
`;
}

function buildPanelsTs(name: string): string {
  return `import { definePanels } from "@moonrake/plugin";
import type { plugin } from "./plugin.ts";

export default definePanels<typeof plugin>([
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
import { createTestCaller } from "@moonrake/plugin/test";
import { plugin } from "./plugin.ts";

describe("${name} plugin", () => {
  it("returns component status", async () => {
    const caller = createTestCaller(plugin, {
      component: "my-${name}",
      componentType: "${name}",
      outputs: { HOST: "my-${name}.acme-dev.svc.cluster.local" },
    });

    const result = await caller.status();
    assert.deepEqual(result, {
      ok: true,
      component: "my-${name}",
      host: "my-${name}.acme-dev.svc.cluster.local",
    });
  });
});
`;
}

function buildComponentChartYaml(name: string): string {
  return `apiVersion: v2
name: ${name}
description: Helm chart for ${name} component instances
type: application
version: 0.1.0
appVersion: "0.1.0"
`;
}

function buildComponentValuesYaml(): string {
  return `settings:
  image: nginx:alpine
  port: 8080
  replicas: 1
`;
}

function buildComponentDeploymentYaml(name: string): string {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  labels:
    app.kubernetes.io/name: ${name}
    app.kubernetes.io/instance: {{ .Release.Name }}
spec:
  replicas: {{ .Values.settings.replicas | default 1 }}
  selector:
    matchLabels:
      app.kubernetes.io/name: ${name}
      app.kubernetes.io/instance: {{ .Release.Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: ${name}
        app.kubernetes.io/instance: {{ .Release.Name }}
    spec:
      containers:
        - name: ${name}
          image: {{ .Values.settings.image | default "nginx:alpine" | quote }}
          ports:
            - name: http
              containerPort: {{ .Values.settings.port | default 8080 }}
`;
}

function buildComponentServiceYaml(name: string): string {
  return `apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name }}
  labels:
    app.kubernetes.io/name: ${name}
    app.kubernetes.io/instance: {{ .Release.Name }}
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: ${name}
    app.kubernetes.io/instance: {{ .Release.Name }}
  ports:
    - name: http
      port: {{ .Values.settings.port | default 8080 }}
      targetPort: http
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
        uses: actions/checkout@v4

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: "npm"

      - name: Install dependencies
        run: npm ci

      - name: Typecheck
        run: npm run typecheck

      - name: Test
        run: npm test

      - name: Build and push OCI plugin artifact
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: npm run build -- --push ghcr.io/\${{ github.repository }}:\${{ github.ref_name }}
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

## Development

\`\`\`bash
npm install
npm run dev
\`\`\`

## Serving the Backend

\`moonrake serve\` starts the ConnectRPC backend locally from \`src/plugin.ts\` (in production, the \`Dockerfile\` runs \`moonrake-serve\` from \`@moonrake/plugin\`):

\`\`\`bash
npm run serve
\`\`\`

## Schema Migrations

When you change settings in \`src/component.ts\`, generate a \`gojq\` (\`.jq\`) migration and update the Drizzle-style journal:

\`\`\`bash
npm run migrate
\`\`\`

Migrations live under \`migrations/${name}/\` with snapshots and \`migrations/meta/_journal.json\`.

## Building & Publishing

\`moonrake build\` bundles \`src/panels.ts\` into a single lazy ESM entry, packages \`migrations/\`, and packages component Helm charts into an OCI 1.1 artifact:

\`\`\`bash
npm run build
npm run build -- --push ghcr.io/<org>/moonrake-plugin-${name}:v0.1.0
\`\`\`
`;
}

function printHelp(runtime: CliRuntime): void {
  runtime.stdout.write(
    [
      "Usage: moonrake init <name> [options]",
      "",
      "Scaffold a new Moonrake plugin repository.",
      "",
      "Options:",
      "  --dir <path>  Target directory (defaults to ./<name>)",
      "  -h, --help    Show help",
      "",
    ].join("\n"),
  );
}

async function run(args: InitCommandArgs): Promise<number> {
  const parsed = parseCommandArgs({
    argv: args.argv,
    flags: {
      dir: { kind: "string", short: "d" },
      help: { kind: "boolean", short: "h" },
    },
  });

  if (parsed.booleans["help"]) {
    printHelp(args.runtime);
    return 0;
  }

  const name = parsed.positionals[0];
  if (!name) {
    throw new CliError(
      'Missing plugin name. Usage: "moonrake init <name> [--dir <path>]".',
    );
  }

  pluginLoader.assertDns1035Label(name, "plugin name", 47);

  const targetDir = parsed.strings["dir"]
    ? resolve(args.runtime.cwd, parsed.strings["dir"])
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

  const displayName = toDisplayName(name);
  const varName = toCamelCase(name);

  writeProjectFile(targetDir, "package.json", buildPackageJson(name));
  writeProjectFile(targetDir, "tsconfig.json", buildTsConfig());
  writeProjectFile(targetDir, "Dockerfile", buildDockerfile());
  writeProjectFile(targetDir, ".gitignore", buildGitignore());
  writeProjectFile(targetDir, "README.md", buildReadme(name, displayName));

  writeProjectFile(
    targetDir,
    "src/component.ts",
    buildComponentTs(name, displayName, varName),
  );
  writeProjectFile(
    targetDir,
    "src/plugin.ts",
    buildPluginTs(name, displayName, varName),
  );
  writeProjectFile(targetDir, "src/api.ts", buildApiTs());
  writeProjectFile(targetDir, "src/panels.ts", buildPanelsTs(name));
  writeProjectFile(
    targetDir,
    "src/panels/overview.tsx",
    buildOverviewPanelTsx(displayName),
  );
  writeProjectFile(targetDir, "src/plugin.test.ts", buildPluginTestTs(name));

  writeProjectFile(
    targetDir,
    `charts/${name}/Chart.yaml`,
    buildComponentChartYaml(name),
  );
  writeProjectFile(
    targetDir,
    `charts/${name}/values.yaml`,
    buildComponentValuesYaml(),
  );
  writeProjectFile(
    targetDir,
    `charts/${name}/templates/deployment.yaml`,
    buildComponentDeploymentYaml(name),
  );
  writeProjectFile(
    targetDir,
    `charts/${name}/templates/service.yaml`,
    buildComponentServiceYaml(name),
  );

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

  args.runtime.stdout.write(
    [
      `Initialized Moonrake plugin "${name}" in ${targetDir}`,
      "",
      "Next steps:",
      `  cd ${parsed.strings["dir"] ?? name}`,
      "  npm install",
      "  npm run dev",
      "",
    ].join("\n"),
  );

  return 0;
}

export const initCommand = {
  run,
};
