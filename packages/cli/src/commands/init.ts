import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseCommandArgs } from "../args.ts";
import { migrateDiff } from "../migrate_diff.ts";
import { pluginLoader } from "../plugin_loader.ts";
import { schemaSnapshot } from "../schema_snapshot.ts";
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
          order: 1,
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
          order: 2,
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
          order: 3,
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

function buildPluginTs(name: string, displayName: string): string {
  return `import {
  defineAction,
  defineComponentType,
  defineOutput,
  definePanel,
  definePlugin,
  defineSettings,
} from "@moonrake/plugin";
import { z } from "zod";

const settings = defineSettings(
  z.object({
    image: z.string().default("nginx:alpine").describe("Container image"),
    port: z
      .number()
      .int()
      .min(1)
      .max(65535)
      .default(8080)
      .describe("Container port"),
    replicas: z
      .number()
      .int()
      .min(1)
      .max(10)
      .default(1)
      .describe("Number of replicas"),
  }),
  {
    image: { widget: "text", group: "Runtime", order: 1 },
    port: { widget: "number", group: "Runtime", order: 2 },
    replicas: { widget: "number", group: "Scaling", order: 3 },
  },
);

const componentType = defineComponentType({
  id: "${name}",
  displayName: "${displayName}",
  description: "Managed ${displayName} component",
  schemaVersion: 1,
  settings,
  chart: "charts/${name}",
  outputs: [
    defineOutput({
      name: "HOST",
      description: "Cluster DNS hostname for the component",
      sensitive: false,
      source: {
        kind: "service",
        name: "{{ .Release.Name }}",
        key: "host",
      },
    }),
  ],
});

const statusAction = defineAction({
  id: "status",
  displayName: "Status",
  description: "Check runtime status of the ${displayName} component",
  componentTypes: ["${name}"],
  role: "viewer",
  mutating: false,
  input: z.object({}),
  output: z.object({
    ok: z.boolean(),
    component: z.string(),
    host: z.string(),
  }),
  handler: async (ctx) => ({
    ok: true,
    component: ctx.component,
    host: ctx.outputs["HOST"] ?? "",
  }),
});

const overviewPanel = definePanel({
  id: "overview",
  title: "Overview",
  componentTypes: ["${name}"],
  entrypoint: "src/panels/overview.tsx",
  requiredAction: "status",
});

export const plugin = definePlugin({
  name: "${name}",
  displayName: "${displayName}",
  description: "Moonrake plugin for ${displayName}",
  version: "0.1.0",
  componentTypes: [componentType],
  actions: [statusAction],
  panels: [overviewPanel],
  backend: {
    chart: "charts/backend",
    port: 8080,
  },
});

export default plugin;
`;
}

function buildServerTs(): string {
  return `import { createPluginServer } from "@moonrake/plugin/server";
import { migrations } from "./migrations/index.ts";
import { plugin } from "./plugin.ts";

const port = Number(process.env["PORT"] ?? 8080);
const host = process.env["HOST"] ?? "0.0.0.0";

const server = createPluginServer({ plugin, migrations });
const address = await server.listen(port, host);
console.log(\`\${plugin.name} backend listening on \${address.url}\`);
`;
}

function buildOverviewPanelTsx(displayName: string): string {
  return `import { useAction, useComponent } from "@moonrake/plugin/react";
import { ActionButton, Button, StatusBadge } from "@moonrake/ui";

interface StatusResult {
  ok: boolean;
  component: string;
  host: string;
}

function parseStatusResult(raw: unknown): StatusResult {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const entries = new Map(Object.entries(raw));
    const componentVal = entries.get("component");
    const hostVal = entries.get("host");
    return {
      ok: Boolean(entries.get("ok")),
      component: typeof componentVal === "string" ? componentVal : "",
      host: typeof hostVal === "string" ? hostVal : "",
    };
  }
  return { ok: false, component: "", host: "" };
}

export default function OverviewPanel() {
  const { component, settings } = useComponent();
  const statusAction = useAction<Record<string, never>, StatusResult>(
    "status",
    { parse: parseStatusResult },
  );

  return (
    <div className="space-y-4 p-4">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-base font-semibold">${displayName}</h2>
          <p className="text-xs text-muted-foreground">{component.name}</p>
        </div>
        <StatusBadge
          tone={statusAction.data?.ok ? "success" : "neutral"}
          dot
        >
          {statusAction.data?.ok ? "Healthy" : (component.status ?? "Ready")}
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
          isLoading={statusAction.isLoading}
          loadingLabel="Checking..."
          onAction={async () => {
            await statusAction.run({});
          }}
        >
          Check Status
        </ActionButton>
        {statusAction.data && (
          <Button variant="outline" onPress={() => statusAction.reset()}>
            Reset
          </Button>
        )}
      </div>

      {statusAction.error && (
        <p className="text-xs text-destructive">{statusAction.error.message}</p>
      )}
    </div>
  );
}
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

function buildBackendChartYaml(name: string): string {
  return `apiVersion: v2
name: ${name}-backend
description: ConnectRPC backend chart for ${name} Moonrake plugin
type: application
version: 0.1.0
appVersion: "0.1.0"
`;
}

function buildBackendValuesYaml(name: string): string {
  return `image:
  repository: ghcr.io/your-org/moonrake-plugin-${name}-backend
  tag: "0.1.0"
  pullPolicy: IfNotPresent
port: 8080
tokenSecretName: moonrake-plugin-token
`;
}

function buildBackendDeploymentYaml(name: string): string {
  return `apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ .Release.Name }}
  labels:
    app.kubernetes.io/name: ${name}-backend
    app.kubernetes.io/instance: {{ .Release.Name }}
spec:
  replicas: 1
  selector:
    matchLabels:
      app.kubernetes.io/name: ${name}-backend
      app.kubernetes.io/instance: {{ .Release.Name }}
  template:
    metadata:
      labels:
        app.kubernetes.io/name: ${name}-backend
        app.kubernetes.io/instance: {{ .Release.Name }}
    spec:
      containers:
        - name: backend
          image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
          imagePullPolicy: {{ .Values.image.pullPolicy | default "IfNotPresent" }}
          ports:
            - name: connectrpc
              containerPort: {{ .Values.port | default 8080 }}
          env:
            - name: PORT
              value: {{ .Values.port | default 8080 | quote }}
            - name: MOONRAKE_PLUGIN_TOKEN
              valueFrom:
                secretKeyRef:
                  name: {{ .Values.tokenSecretName | default "moonrake-plugin-token" }}
                  key: token
          volumeMounts:
            - name: plugin-token
              mountPath: /var/run/secrets/moonrake
              readOnly: true
      volumes:
        - name: plugin-token
          secret:
            secretName: {{ .Values.tokenSecretName | default "moonrake-plugin-token" }}
`;
}

function buildBackendServiceYaml(name: string): string {
  return `apiVersion: v1
kind: Service
metadata:
  name: {{ .Release.Name }}
  labels:
    app.kubernetes.io/name: ${name}-backend
    app.kubernetes.io/instance: {{ .Release.Name }}
spec:
  type: ClusterIP
  selector:
    app.kubernetes.io/name: ${name}-backend
    app.kubernetes.io/instance: {{ .Release.Name }}
  ports:
    - name: connectrpc
      port: {{ .Values.port | default 8080 }}
      targetPort: connectrpc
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

## Schema Migrations

When you change settings in \`src/plugin.ts\`, generate a TypeScript migration and update the schema snapshot:

\`\`\`bash
npm run migrate
\`\`\`

Generated migrations live under \`src/migrations/${name}/\` and are automatically registered in \`src/migrations/index.ts\` for \`createPluginServer\`.

## Building & Publishing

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

  writeProjectFile(targetDir, "package.json", buildPackageJson(name));
  writeProjectFile(targetDir, "tsconfig.json", buildTsConfig());
  writeProjectFile(targetDir, ".gitignore", buildGitignore());
  writeProjectFile(targetDir, "README.md", buildReadme(name, displayName));

  writeProjectFile(
    targetDir,
    "src/plugin.ts",
    buildPluginTs(name, displayName),
  );
  writeProjectFile(targetDir, "src/server.ts", buildServerTs());
  writeProjectFile(
    targetDir,
    "src/migrations/index.ts",
    migrateDiff.renderMigrationsIndex({ stepsByComponentType: new Map() }),
  );
  writeProjectFile(
    targetDir,
    "src/panels/overview.tsx",
    buildOverviewPanelTsx(displayName),
  );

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

  writeProjectFile(
    targetDir,
    "charts/backend/Chart.yaml",
    buildBackendChartYaml(name),
  );
  writeProjectFile(
    targetDir,
    "charts/backend/values.yaml",
    buildBackendValuesYaml(name),
  );
  writeProjectFile(
    targetDir,
    "charts/backend/templates/deployment.yaml",
    buildBackendDeploymentYaml(name),
  );
  writeProjectFile(
    targetDir,
    "charts/backend/templates/service.yaml",
    buildBackendServiceYaml(name),
  );

  schemaSnapshot.writeSnapshot({
    pluginDir: targetDir,
    componentType: name,
    schemaVersion: 1,
    schema: createInitialSettingsSchema(),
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
