# SeaweedFS Moonrake Plugin

Moonrake plugin providing managed SeaweedFS S3-compatible object storage (`seaweedfs` component type), zero-dependency AWS SigV4 S3 actions with streaming downloads, and an interactive **Bucket Browser** UI panel.

## Component Type: `seaweedfs`

### Settings

| Field               | Type      | Default       | Description                                                     |
| ------------------- | --------- | ------------- | --------------------------------------------------------------- |
| `version`           | `string`  | `"3.85"`      | SeaweedFS container image tag (`chrislusf/seaweedfs:<version>`) |
| `storageSize`       | `string`  | `"20Gi"`      | Persistent volume size for SeaweedFS volumes and filer metadata |
| `region`            | `string`  | `"us-east-1"` | S3 region name used for AWS SigV4 signing                       |
| `s3Port`            | `integer` | `8333`        | Port exposed by the SeaweedFS S3 gateway                        |
| `publicDomain`      | `string`  | `""`          | Optional public hostname to expose S3 via Gateway `HTTPRoute`   |
| `volumeSizeLimitMb` | `integer` | `1024`        | Maximum size per SeaweedFS volume file in MiB                   |

### Outputs

- `S3_ENDPOINT` — Internal S3 HTTP endpoint (`http://<instance>.<namespace>.svc:<s3Port>`)
- `S3_REGION` — Configured S3 region name
- `S3_PUBLIC_URL` — Public HTTPS URL when `publicDomain` is configured, otherwise the internal endpoint
- `S3_ACCESS_KEY_ID` _(sensitive)_ — Generated S3 access key ID
- `S3_SECRET_ACCESS_KEY` _(sensitive)_ — Generated S3 secret access key

### Actions

- `list-buckets` (`viewer`) — List all buckets
- `create-bucket` (`editor`, mutating) — Create a new S3 bucket
- `delete-bucket` (`editor`, mutating) — Delete an empty S3 bucket
- `list-objects` (`viewer`) — List objects and folder prefixes (`prefix`, `delimiter`)
- `upload-object` (`editor`, mutating) — Upload an object (base64 or UTF-8 text + `contentType`)
- `download-object` (`viewer`, **streaming**) — Stream object bytes as `binaryChunk` frames over ConnectRPC `StreamAction`
- `delete-object` (`editor`, mutating) — Delete an object from a bucket

### Panel

- **Bucket Browser** (`buckets`) — Manage buckets, browse folder prefixes with breadcrumbs, upload files via drag-and-drop, stream-download files, and delete objects.

## Development

```bash
npm install
npm run dev
```

## Serving the Backend

`moonrake serve` starts the ConnectRPC backend directly from `src/plugin.ts`:

```bash
npm run serve
```

## Schema Migrations

When you change settings in `src/component.ts`, generate a `gojq` (`.jq`) migration and update the Drizzle-style journal under `migrations/`:

```bash
npm run migrate
```

## Building & Publishing

`moonrake build` bundles `src/panels.ts`, packages `migrations/`, and auto-generates the hardened default backend Helm chart:

```bash
npm run build
npm run build -- --push ghcr.io/moonrakeproject/plugin-seaweedfs:v0.1.0
```
