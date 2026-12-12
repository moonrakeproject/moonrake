# Moonrake Valkey Plugin

Official Moonrake plugin providing managed Valkey (Redis-compatible) instances with a zero-dependency RESP2/RESP3 backend and an interactive Key Browser UI panel.

## Component Type: `valkey`

- **Settings**: `version` (`8.1` | `8.0` | `7.2`), `memoryMb`, `maxmemoryPolicy`, `persistence` (`none` | `rdb` | `aof`), `storageSize`, `passwordSecretRef`
- **Outputs**: `VALKEY_HOST`, `VALKEY_PORT`, `VALKEY_PASSWORD` (sensitive), `VALKEY_URL` (sensitive), `REDIS_URL` (sensitive)
- **Permissions**: None required (zero Kubernetes API RBAC permissions)
- **Panel**: `keys` (Key Browser)
- **Actions**: `scan-keys`, `get-key`, `set-key`, `delete-key`, `stats`

## Development

```bash
npm install
npm run dev
```

## Serving the Backend

```bash
npm run serve
```

## Verification

```bash
npm run typecheck
npm test
npm run build
```

## Schema Migrations

When updating settings in `src/component.ts`, generate a `gojq` (`.jq`) migration and update `migrations/meta/_journal.json`:

```bash
npm run migrate
```
