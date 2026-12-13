import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  defineComponent,
  definePlugin,
  resource,
  serializeManifest,
} from "@moonrake/plugin";
import { KUBERNETES_RUNTIME, k8s } from "../dist/index.js";

describe("@moonrake/kubernetes", () => {
  it("builds manifests provision with assets, crds, and secret/field outputs", () => {
    const prov = k8s.manifests("./cnpg.yaml", {
      id: "cnpg",
      displayName: "CloudNativePG",
      description: "Managed HA Postgres via CloudNativePG operator",
      crds: [{ apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" }],
      podSelector: { "cnpg.io/cluster": "{{ .instance }}" },
      outputs: {
        PGPASSWORD: k8s.secret("{{ .instance }}-app", "password"),
        PGHOST: k8s.field({
          apiVersion: "postgresql.cnpg.io/v1",
          kind: "Cluster",
          name: "{{ .instance }}",
          jsonPath: ".status.currentPrimary",
        }),
      },
    });

    assert.equal(prov.runtime, KUBERNETES_RUNTIME);
    assert.equal(prov.id, "cnpg");
    assert.deepEqual(prov.assets, [
      { kind: "file", path: "./cnpg.yaml", dest: "manifests/cnpg.yaml" },
    ]);
    assert.deepEqual(prov.config, {
      type: "manifests",
      manifests: ["manifests/cnpg.yaml"],
      requiredResources: [
        { apiVersion: "postgresql.cnpg.io/v1", kind: "Cluster" },
      ],
      podSelector: { "cnpg.io/cluster": "{{ .instance }}" },
    });

    // Integrates cleanly with defineComponent + serializeManifest
    const db = defineComponent({
      displayName: "PostgreSQL",
      provision: [
        prov,
        resource.database({
          id: "core",
          displayName: "Standard",
          engine: "postgres",
        }),
      ],
      outputs: {
        PGHOST: "{{ .resource.host }}",
        PGPASSWORD: { value: "{{ .resource.password }}", sensitive: true },
      },
    });

    const manifest = serializeManifest(
      definePlugin({
        name: "pg-multi",
        version: "1.0.0",
        components: { postgres: db },
      }),
    );

    const ct = manifest.componentTypes[0];
    assert.ok(ct !== undefined);
    assert.equal(ct.provisions?.length, 2);
    assert.equal(ct.provisions?.[0]?.id, "cnpg");
    assert.equal(ct.provisions?.[0]?.outputs?.[0]?.sensitive, true);
    assert.deepEqual(ct.provisions?.[0]?.outputs?.[0]?.backends, {
      kubernetes: {
        fromSecret: { name: "{{ .instance }}-app", key: "password" },
      },
    });
    assert.deepEqual(ct.provisions?.[0]?.outputs?.[1]?.backends, {
      kubernetes: {
        fromObject: {
          apiVersion: "postgresql.cnpg.io/v1",
          kind: "Cluster",
          name: "{{ .instance }}",
          jsonPath: ".status.currentPrimary",
        },
      },
    });
  });

  it("supports local, OCI, and classic repo Helm charts and rejects unpinned versions", () => {
    const localChart = k8s.helm("./charts/redis", {
      id: "local-helm",
      values: { replicas: "{{ .settings.replicas }}" },
    });
    assert.deepEqual(localChart.assets, [
      { kind: "dir", path: "./charts/redis", dest: "charts/redis" },
    ]);
    assert.deepEqual(localChart.config, {
      type: "helm",
      helm: {
        chart: "charts/redis",
        values: { replicas: "{{ .settings.replicas }}" },
      },
    });

    const ociChart = k8s.helm(
      "oci://registry-1.docker.io/bitnamicharts/redis",
      {
        version: "20.1.0",
      },
    );
    assert.deepEqual(ociChart.assets, [
      {
        kind: "helm-remote",
        chart: "oci://registry-1.docker.io/bitnamicharts/redis",
        version: "20.1.0",
        dest: "charts/redis-20.1.0",
      },
    ]);

    const repoChart = k8s.helm("postgresql", {
      repo: "https://charts.bitnami.com/bitnami",
      version: "16.4.0",
      releaseName: "{{ .instance }}",
    });
    assert.deepEqual(repoChart.assets, [
      {
        kind: "helm-remote",
        chart: "postgresql",
        repo: "https://charts.bitnami.com/bitnami",
        version: "16.4.0",
        dest: "charts/postgresql-16.4.0",
      },
    ]);

    assert.throws(
      () => k8s.helm("oci://registry-1.docker.io/bitnamicharts/redis"),
      /requires an explicit pinned semver/,
    );
    assert.throws(
      () =>
        k8s.helm("oci://registry-1.docker.io/bitnamicharts/redis", {
          version: "latest",
        }),
      /requires an explicit pinned semver/,
    );
    assert.throws(
      () => k8s.manifests("../escape.yaml"),
      /must not traverse parent directories/,
    );
  });
});
