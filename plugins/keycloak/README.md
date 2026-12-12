# Keycloak Moonrake Plugin

Moonrake plugin providing managed Keycloak identity and access management (`keycloak` component type), Admin REST API actions for realms, users, and clients, and an interactive `Realms, Users & Clients` administration panel.

## Component Type

- **ID:** `keycloak`
- **Chart:** `charts/keycloak` (Deployment + admin credentials Secret + ClusterIP Service + optional Gateway `HTTPRoute`)
- **Cross-Plugin Database Wiring:** `databaseUrl` supports Moonrake variable references (e.g. `${{ postgres.DATABASE_URL }}`), wiring `KC_DB=postgres` and `KC_DB_URL` into the Keycloak Deployment.
- **Outputs:**
  - `KEYCLOAK_URL`
  - `KEYCLOAK_INTERNAL_URL`
  - `KEYCLOAK_ADMIN_USER`
  - `KEYCLOAK_ADMIN_PASSWORD` (sensitive)

## Actions

- `list-realms` (`viewer`) / `create-realm` (`editor`, mutating)
- `list-users` (`viewer`) / `create-user` (`editor`, mutating) / `delete-user` (`editor`, mutating)
- `list-clients` (`viewer`) / `create-client` (`editor`, mutating) / `delete-client` (`editor`, mutating)

## Panel

- `admin` (**Realms, Users & Clients**): split-pane realm browser, user & client tables, create/delete workflows, and JSON inspector.

## Development

```bash
npm install
npm run dev
npm run typecheck
npm test
npm run build
```
