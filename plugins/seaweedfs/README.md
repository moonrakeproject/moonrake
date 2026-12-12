# Moonrake SeaweedFS Plugin

Official Moonrake plugin providing managed SeaweedFS S3-compatible object storage (`seaweedfs` component type), zero-dependency AWS SigV4 S3 actions with streaming downloads, and an interactive **Bucket Browser** UI panel.

Licensed under the [Apache License 2.0](LICENSE).

## Installation

```bash
moonrake plugin install ghcr.io/moonrakeproject/plugin-seaweedfs:0.1.0
```

## Component Type: `seaweedfs`

- **Chart:** `charts/seaweedfs`
- **Kubernetes RBAC Permissions:** None required (zero Kubernetes API permissions)

### Settings

| Field               | Type      | Default       | Description                                                     |
| ------------------- | --------- | ------------- | --------------------------------------------------------------- |
| `version`           | `string`  | `"3.85"`      | SeaweedFS container image tag (`chrislusf/seaweedfs:<version>`) |
| `storageSize`       | `string`  | `"20Gi"`      | Persistent volume size for SeaweedFS volumes and filer metadata |
| `region`            | `string`  | `"us-east-1"` | S3 region name used for AWS SigV4 signing                       |
| `s3Port`            | `integer` | `8333`        | Port exposed by the SeaweedFS S3 gateway (`1`–`65535`)          |
| `publicDomain`      | `string`  | `""`          | Optional public hostname to expose S3 via Gateway `HTTPRoute`   |
| `volumeSizeLimitMb` | `integer` | `1024`        | Maximum size per SeaweedFS volume file in MiB (`64`–`30000`)    |

### Outputs

- `S3_ENDPOINT` — Internal cluster S3 HTTP endpoint
- `S3_REGION` — Configured S3 region name
- `S3_PUBLIC_URL` — Public HTTPS URL when `publicDomain` is configured, otherwise `S3_ENDPOINT`
- `S3_ACCESS_KEY_ID` _(sensitive)_ — Generated S3 access key ID
- `S3_SECRET_ACCESS_KEY` _(sensitive)_ — Generated S3 secret access key

### Actions

- `listBuckets` (`viewer`) — List all S3 buckets
- `createBucket` (`editor`, mutating) — Create a new S3 bucket
- `deleteBucket` (`editor`, mutating) — Delete an empty S3 bucket
- `listObjects` (`viewer`) — List objects and folder prefixes (`prefix`, `delimiter`)
- `uploadObject` (`editor`, mutating) — Upload an object (`base64` or `utf8` content + `contentType`)
- `downloadObject` (`viewer`, **streaming**) — Stream object bytes as `binaryChunk` frames over ConnectRPC
- `deleteObject` (`editor`, mutating) — Delete an object from a bucket

### Panels

- **Bucket Browser** (`buckets`) — Manage buckets, browse folder prefixes with breadcrumbs, upload files via drag-and-drop, stream-download files, and delete objects

## Local Development

The plugin uses the Moonrake plugin SDK layout: `src/component.ts` (component & Zod settings), `src/plugin.ts` (actions), `src/api.ts` (typed React RPC client), `src/panels.ts` (lazy UI panels), and `migrations/` (Drizzle-style `gojq` schema migrations).

```bash
npm install
npm run dev              # Local plugin dev server with hot-reloading UI
npm run serve            # Serve ConnectRPC backend directly via moonrake serve
npm run typecheck        # Type-check with tsc --noEmit
npm test                 # Run unit tests
npm run test:integration # Run Testcontainers SeaweedFS S3 integration tests (requires Docker)
npm run build            # Bundle UI panels, migrations, and OCI plugin artifact
```

When changing settings in `src/component.ts`, generate a `.jq` migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```

## Contributing & Security

- See [CONTRIBUTING.md](CONTRIBUTING.md) for development conventions and monorepo PR guidelines.
- Report vulnerabilities privately via [SECURITY.md](SECURITY.md).
- Licensed under [Apache-2.0](LICENSE).
