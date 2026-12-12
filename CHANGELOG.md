## 0.1.0-alpha.2 (2026-12-12)

### 🚀 Features

- **backend:** run Kubernetes calls as signed-in user with OIDC token forwarding ([3e0f46d](https://github.com/moonrakeproject/moonrake/commit/3e0f46d))
- **backend:** add admin access RBAC API, plugin management API, and OCI asset server ([191d3a7](https://github.com/moonrakeproject/moonrake/commit/191d3a7))
- **backend:** add ConnectRPC action proxy, plugin service schema validation, CLI auth, and dev tunnel ([d338afb](https://github.com/moonrakeproject/moonrake/commit/d338afb))
- ⚠️  **backend,web:** load plugin entry.js panels with synchronous visible checks ([5fd33d2](https://github.com/moonrakeproject/moonrake/commit/5fd33d2))
- ⚠️  **backend,web:** add scoped platform callback API and capabilities UI ([590cef4](https://github.com/moonrakeproject/moonrake/commit/590cef4))
- **cli:** implement @moonrake/cli user, authoring, and dev-loop commands ([29a6e7b](https://github.com/moonrakeproject/moonrake/commit/29a6e7b))
- ⚠️  **cli:** add serve, Drizzle-style gojq migrations, and lazy panel bundling ([e8f3a7b](https://github.com/moonrakeproject/moonrake/commit/e8f3a7b))
- **cli:** scaffold per-component folder with separate settings.ts ([e83976a](https://github.com/moonrakeproject/moonrake/commit/e83976a))
- **cli:** add UI backend-isolation build guard and update init scaffold ([6525ef7](https://github.com/moonrakeproject/moonrake/commit/6525ef7))
- **cli,plugin:** support --version override and OCI source annotations in moonrake build ([91d7f39](https://github.com/moonrakeproject/moonrake/commit/91d7f39))
- **docs:** add plugin authoring guides, syntax theme, and Starlight polish ([276ce19](https://github.com/moonrakeproject/moonrake/commit/276ce19))
- **marketing:** lock Moonrake mark and plugins section on homepage ([ab65820](https://github.com/moonrakeproject/moonrake/commit/ab65820))
- **marketing:** refresh homepage design, screenshots, and plugin listing test ([5bcc0bc](https://github.com/moonrakeproject/moonrake/commit/5bcc0bc))
- **marketing:** lock deep vermilion hero buttons and left-aligned header nav ([bce772c](https://github.com/moonrakeproject/moonrake/commit/bce772c))
- **marketing,docs:** add orbital eclipse hero and update official plugins docs and site test ([57508af](https://github.com/moonrakeproject/moonrake/commit/57508af))
- **operator:** scope backend SA RBAC, add Plugin CRD, aggregated roles, and admission policies ([fcc99a0](https://github.com/moonrakeproject/moonrake/commit/fcc99a0))
- **operator:** add OCI 1.1 plugin artifact puller and digest cache ([2c28f81](https://github.com/moonrakeproject/moonrake/commit/2c28f81))
- **operator:** implement PluginReconciler with Helm runner, isolation, RBAC, and safe removal ([0fac534](https://github.com/moonrakeproject/moonrake/commit/0fac534))
- **operator:** add generic plugin services, Helm runner, outputs, and RPC migrations ([a05b2ef](https://github.com/moonrakeproject/moonrake/commit/a05b2ef))
- ⚠️  **operator:** switch migrations to gojq and reconcile plugin backends directly ([170634c](https://github.com/moonrakeproject/moonrake/commit/170634c))
- ⚠️  **operator:** replace Helm and K8s plugin RBAC with native workloads, Task CRD, and capabilities ([92723ef](https://github.com/moonrakeproject/moonrake/commit/92723ef))
- **operator,backend:** add opt-in insecure OCI registry flag for local E2E ([fdf05f1](https://github.com/moonrakeproject/moonrake/commit/fdf05f1))
- **operator,backend:** expose plugin metadata, raise pod memory limits, and default to builtin plugin ([643ac96](https://github.com/moonrakeproject/moonrake/commit/643ac96))
- **plugin:** create @moonrake/plugin authoring, server, and React SDK ([d657a3f](https://github.com/moonrakeproject/moonrake/commit/d657a3f))
- **plugin:** add PluginError HTTP/error mappers and ctx output helpers ([4334be6](https://github.com/moonrakeproject/moonrake/commit/4334be6))
- **plugin:** add moonrake-serve binary and extend PluginError.fromError ([62993f0](https://github.com/moonrakeproject/moonrake/commit/62993f0))
- **plugin:** add testPlugin harness, workload renderer, and acyclic panels support ([26c79e0](https://github.com/moonrakeproject/moonrake/commit/26c79e0))
- **plugin:** add component-scoped narrowing to api.useComponent ([9b4ff09](https://github.com/moonrakeproject/moonrake/commit/9b4ff09))
- **plugins:** add eight first-party plugins and automated subtree split workflow ([ba8b261](https://github.com/moonrakeproject/moonrake/commit/ba8b261))
- **proto:** define moonrake.plugin.v1 ConnectRPC contract and bindings ([cceae47](https://github.com/moonrakeproject/moonrake/commit/cceae47))
- **proto,plugin:** add MigrateSettings ConnectRPC method and server runtime ([4931eb1](https://github.com/moonrakeproject/moonrake/commit/4931eb1))
- ⚠️  **proto,plugin:** adopt Standard Schema, fluent DX, and typed React client ([9fdb98f](https://github.com/moonrakeproject/moonrake/commit/9fdb98f))
- ⚠️  **proto,plugin,cli:** add declarative workload, capabilities, and ctx.platform API ([e7f8f8f](https://github.com/moonrakeproject/moonrake/commit/e7f8f8f))
- **ui:** promote web primitives to @moonrake/ui and add plugin panel kit ([6aa2da4](https://github.com/moonrakeproject/moonrake/commit/6aa2da4))
- **ui:** support standard JSON Schema keywords and top-level hints in SchemaForm ([d8e944f](https://github.com/moonrakeproject/moonrake/commit/d8e944f))
- **ui:** normalize control sizing, integer radii, and table targets ([d9e1e73](https://github.com/moonrakeproject/moonrake/commit/d9e1e73))
- **ui:** add PageHeader, SectionCard, and shared form controls ([be92b1b](https://github.com/moonrakeproject/moonrake/commit/be92b1b))
- **ui,marketing,docs,web:** adopt 3-step lunar mark and brand assets ([2673fa0](https://github.com/moonrakeproject/moonrake/commit/2673fa0))
- **web:** add Admin Access/Settings UI, Plugins page, and full permission audit ([87b2c18](https://github.com/moonrakeproject/moonrake/commit/87b2c18))
- **web:** add ESM plugin panel host, schema-driven services, varRef edges, and hide preferences ([e27a7ce](https://github.com/moonrakeproject/moonrake/commit/e27a7ce))
- **web:** refine brand typography, sidebar layout, and login UI ([b0ee493](https://github.com/moonrakeproject/moonrake/commit/b0ee493))
- **web:** refine drawer, settings, logs, management pages, and self-host Newsreader ([38fcde0](https://github.com/moonrakeproject/moonrake/commit/38fcde0))
- **web:** add /plugins/:name detail page and multi-component plugin UI ([8320619](https://github.com/moonrakeproject/moonrake/commit/8320619))

### 🩹 Fixes

- **backend,cli,ci:** map connect transport errors to 503, guard ws close test, and link cli bin in CI ([edea495](https://github.com/moonrakeproject/moonrake/commit/edea495))
- **backend,web,ci:** fix plugin authz, cross-plugin isolation, shims, and split guard ([709dc4b](https://github.com/moonrakeproject/moonrake/commit/709dc4b))
- **cli:** rewrite browser shims, disable modulePreload, and fix oci_push/dev ([91d0782](https://github.com/moonrakeproject/moonrake/commit/91d0782))
- **cli,e2e:** use moonrake-serve in Dockerfiles and -backend default image tag ([1c92865](https://github.com/moonrakeproject/moonrake/commit/1c92865))
- **e2e,hack:** fix plugin E2E assertions and multi-arch kind image fallback ([166af88](https://github.com/moonrakeproject/moonrake/commit/166af88))
- **operator:** fix post-renderer labels, UI SA RBAC, Secret isolation, and disable ([073ccd2](https://github.com/moonrakeproject/moonrake/commit/073ccd2))
- **operator,backend:** fix RBAC, plugin admission policy, and action settings varRefs ([78614ff](https://github.com/moonrakeproject/moonrake/commit/78614ff))
- **plugin:** align API v1.0, fix stream abort, React hooks, and auth ([0342b77](https://github.com/moonrakeproject/moonrake/commit/0342b77))
- **web:** widen page container and align header, form, and card sizing ([97afa2d](https://github.com/moonrakeproject/moonrake/commit/97afa2d))

### ⚠️  Breaking Changes

- **backend,web:** add scoped platform callback API and capabilities UI  ([590cef4](https://github.com/moonrakeproject/moonrake/commit/590cef4))
- **proto,plugin,cli:** add declarative workload, capabilities, and ctx.platform API  ([e7f8f8f](https://github.com/moonrakeproject/moonrake/commit/e7f8f8f))
- **operator:** replace Helm and K8s plugin RBAC with native workloads, Task CRD, and capabilities  ([92723ef](https://github.com/moonrakeproject/moonrake/commit/92723ef))
- **backend,web:** load plugin entry.js panels with synchronous visible checks  ([5fd33d2](https://github.com/moonrakeproject/moonrake/commit/5fd33d2))
- **cli:** add serve, Drizzle-style gojq migrations, and lazy panel bundling  ([e8f3a7b](https://github.com/moonrakeproject/moonrake/commit/e8f3a7b))
- **operator:** switch migrations to gojq and reconcile plugin backends directly  ([170634c](https://github.com/moonrakeproject/moonrake/commit/170634c))
- **proto,plugin:** adopt Standard Schema, fluent DX, and typed React client  ([9fdb98f](https://github.com/moonrakeproject/moonrake/commit/9fdb98f))

### ❤️ Thank You

- zaynharrow @zaynharrow

## 0.1.0-alpha.1 (2026-12-11)

### 🚀 Features

- ⚠️  **backend:** sessions, OIDC and Kubernetes RBAC authorization ([211852b](https://github.com/moonrakeproject/moonrake/commit/211852b))
- **chart:** access roles, least-privilege UI service account and OIDC settings ([118b28a](https://github.com/moonrakeproject/moonrake/commit/118b28a))
- **marketing:** redesigned landing page, SEO files and shared design tokens ([bec8a7a](https://github.com/moonrakeproject/moonrake/commit/bec8a7a))
- ⚠️  **operator:** make projects own namespaces and namespace environments and services ([173de17](https://github.com/moonrakeproject/moonrake/commit/173de17))
- **site:** show the release version and stage from the newest release ([98c4943](https://github.com/moonrakeproject/moonrake/commit/98c4943))
- **web:** login page, sessions and permission-aware UI ([f883281](https://github.com/moonrakeproject/moonrake/commit/f883281))

### 🩹 Fixes

- **backend:** parallel authorization checks, client rate limits and CSP fonts ([93ba2eb](https://github.com/moonrakeproject/moonrake/commit/93ba2eb))
- **operator:** lint findings in controller tests and project finalizer ([2483ab3](https://github.com/moonrakeproject/moonrake/commit/2483ab3))
- **security:** patch vulnerabilities, pin Docker digests, and add CodeQL ([#2](https://github.com/moonrakeproject/moonrake/pull/2))

### ⚠️  Breaking Changes

- **backend:** sessions, OIDC and Kubernetes RBAC authorization  ([211852b](https://github.com/moonrakeproject/moonrake/commit/211852b))
- **operator:** make projects own namespaces and namespace environments and services  ([173de17](https://github.com/moonrakeproject/moonrake/commit/173de17))

### ❤️ Thank You

- zaynharrow @zaynharrow