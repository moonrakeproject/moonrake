import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ApiException,
  HttpMethod,
  PatchStrategy,
  RequestContext,
} from "@kubernetes/client-node";
import { PluginError } from "../dist/index.js";
import { k8s } from "../dist/k8s.js";

function writeMinimalKubeconfig(filePath: string, serverUrl: string): void {
  writeFileSync(
    filePath,
    [
      "apiVersion: v1",
      "kind: Config",
      "clusters:",
      "  - name: test-cluster",
      "    cluster:",
      `      server: ${serverUrl}`,
      "contexts:",
      "  - name: test-context",
      "    context:",
      "      cluster: test-cluster",
      "      user: test-user",
      "current-context: test-context",
      "users:",
      "  - name: test-user",
      "    user:",
      "      token: test-token",
      "",
    ].join("\n"),
    "utf8",
  );
}

describe("@moonrake/plugin/k8s", () => {
  it("builds requestOptions with PatchStrategy Content-Type header and AbortSignal middleware", async () => {
    assert.equal(k8s.requestOptions(), undefined);
    assert.equal(k8s.requestOptions({}), undefined);

    const patchCases: readonly (readonly [
      "strategic" | "merge" | "json",
      PatchStrategy,
    ])[] = [
      ["strategic", PatchStrategy.StrategicMergePatch],
      ["merge", PatchStrategy.MergePatch],
      ["json", PatchStrategy.JsonPatch],
    ];

    for (const [patchKind, expectedHeader] of patchCases) {
      const controller = new AbortController();
      const opts = k8s.requestOptions({
        patch: patchKind,
        signal: controller.signal,
      });
      assert.ok(opts);
      assert.equal(opts.middlewareMergeStrategy, "append");
      assert.equal(opts.middleware?.length, 2);

      let req = new RequestContext(
        "https://k8s.local/api/v1/pods",
        HttpMethod.PATCH,
      );
      for (const mw of opts.middleware ?? []) {
        req = await mw.pre(req).toPromise();
      }
      assert.equal(req.getHeaders()["Content-Type"], expectedHeader);
      assert.strictEqual(req.getSignal(), controller.signal);
    }

    // Signal-only requestOptions does not set Content-Type
    const signalOnlyController = new AbortController();
    const signalOnly = k8s.requestOptions({
      signal: signalOnlyController.signal,
    });
    assert.ok(signalOnly);
    assert.equal(signalOnly.middleware?.length, 1);
    let signalReq = new RequestContext(
      "https://k8s.local/api/v1/pods",
      HttpMethod.GET,
    );
    for (const mw of signalOnly.middleware ?? []) {
      signalReq = await mw.pre(signalReq).toPromise();
    }
    assert.equal(signalReq.getHeaders()["Content-Type"], undefined);
    assert.strictEqual(signalReq.getSignal(), signalOnlyController.signal);
  });

  it("detects NOT_FOUND errors from PluginError and Kubernetes ApiException", () => {
    assert.equal(k8s.isNotFound(new PluginError("NOT_FOUND", "missing")), true);
    assert.equal(k8s.isNotFound(new PluginError("FORBIDDEN", "denied")), false);
    assert.equal(
      k8s.isNotFound(new ApiException(404, "Not Found", {}, {})),
      true,
    );
    assert.equal(
      k8s.isNotFound(new ApiException(403, "Forbidden", {}, {})),
      false,
    );
    assert.equal(k8s.isNotFound(new Error("boom")), false);
    assert.equal(k8s.isNotFound(null), false);
  });

  it("parses deployment revision annotations safely", () => {
    assert.equal(k8s.parseRevision(undefined), 0);
    assert.equal(k8s.parseRevision({}), 0);
    assert.equal(
      k8s.parseRevision({ "deployment.kubernetes.io/revision": "7" }),
      7,
    );
    assert.equal(
      k8s.parseRevision({ "deployment.kubernetes.io/revision": " 42 " }),
      42,
    );
    assert.equal(
      k8s.parseRevision({ "deployment.kubernetes.io/revision": "-3" }),
      0,
    );
    assert.equal(
      k8s.parseRevision({ "deployment.kubernetes.io/revision": "12abc" }),
      0,
    );
  });

  it("formats label selectors", () => {
    assert.equal(k8s.toLabelSelector({}), "");
    assert.equal(
      k8s.toLabelSelector({
        "app.kubernetes.io/name": "postgres",
        "app.kubernetes.io/instance": "main-db",
      }),
      "app.kubernetes.io/name=postgres,app.kubernetes.io/instance=main-db",
    );
  });

  it("caches kubeConfig and clients per KUBECONFIG env and reloads when KUBECONFIG changes", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "moonrake-k8s-test-"));
    const prevKubeconfig = process.env.KUBECONFIG;

    try {
      const configA = join(tempDir, "config-a.yaml");
      const configB = join(tempDir, "config-b.yaml");
      writeMinimalKubeconfig(configA, "https://cluster-a.local:6443");
      writeMinimalKubeconfig(configB, "https://cluster-b.local:6443");

      process.env.KUBECONFIG = configA;
      const kcA1 = k8s.kubeConfig();
      const kcA2 = k8s.kubeConfig();
      assert.strictEqual(kcA1, kcA2);
      assert.equal(
        kcA1.getCurrentCluster()?.server,
        "https://cluster-a.local:6443",
      );

      const clientsA1 = k8s.clients();
      const clientsA2 = k8s.clients();
      assert.strictEqual(clientsA1, clientsA2);
      assert.strictEqual(clientsA1.config, kcA1);
      assert.ok(clientsA1.apps);
      assert.ok(clientsA1.core);
      assert.ok(clientsA1.batch);
      assert.ok(clientsA1.customObjects);

      // Switching KUBECONFIG reloads KubeConfig and creates fresh clients
      process.env.KUBECONFIG = configB;
      const kcB = k8s.kubeConfig();
      assert.notStrictEqual(kcB, kcA1);
      assert.equal(
        kcB.getCurrentCluster()?.server,
        "https://cluster-b.local:6443",
      );

      const clientsB = k8s.clients();
      assert.notStrictEqual(clientsB, clientsA1);
      assert.strictEqual(clientsB.config, kcB);

      // Passing explicit KubeConfig caches per KubeConfig instance
      assert.strictEqual(k8s.clients(kcA1), clientsA1);
    } finally {
      if (prevKubeconfig === undefined) {
        delete process.env.KUBECONFIG;
      } else {
        process.env.KUBECONFIG = prevKubeconfig;
      }
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
