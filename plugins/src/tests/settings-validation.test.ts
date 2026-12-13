import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { settings as appSettings } from "../components/app/settings.ts";
import {
  altinitySettings,
  clickhouseOperatorSettings,
  settings as clickhouseSettings,
} from "../components/clickhouse/settings.ts";
import {
  cnpgSettings,
  settings as databaseSettings,
} from "../components/database/settings.ts";
import {
  keycloakOperatorSettings,
  settings as keycloakSettings,
} from "../components/keycloak/settings.ts";
import {
  settings as kvSettings,
  redisOperatorSettings,
} from "../components/kv/settings.ts";
import { settings as meilisearchSettings } from "../components/meilisearch/settings.ts";
import { settings as natsSettings } from "../components/nats/settings.ts";
import {
  minioOperatorSettings,
  minioSettings,
  settings as objectStorageSettings,
  seaweedfsOperatorSettings,
} from "../components/object-storage/settings.ts";

const INJECTION_PAYLOADS = [
  "valid\n---\napiVersion: v1\nkind: Pod",
  "valid\n  evil: true",
  "valid'$(id)'",
  'valid"$(id)"',
  "valid`id`",
  "valid; rm -rf /",
  "valid: injected",
];

describe("@moonrake/plugins component settings validation", () => {
  it("accepts all valid Kubernetes CPU and memory/storage quantities", () => {
    for (const cpu of ["100m", "250m", "500m", "1000m", "0.5", "1", "2"]) {
      assert.equal(databaseSettings.safeParse({ cpu }).success, true, cpu);
      assert.equal(keycloakSettings.safeParse({ cpu }).success, true, cpu);
      assert.equal(clickhouseSettings.safeParse({ cpu }).success, true, cpu);
      assert.equal(appSettings.safeParse({ cpu }).success, true, cpu);
    }

    for (const qty of [
      "100Ki",
      "256Mi",
      "512Mi",
      "1Gi",
      "1.5Gi",
      "10Gi",
      "512M",
      "2G",
      "1Ti",
    ]) {
      assert.equal(
        databaseSettings.safeParse({ memory: qty, storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        keycloakSettings.safeParse({ memory: qty }).success,
        true,
        qty,
      );
      assert.equal(
        clickhouseSettings.safeParse({ memory: qty, storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        kvSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        redisOperatorSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        objectStorageSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        minioSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        meilisearchSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(
        natsSettings.safeParse({ storageSize: qty }).success,
        true,
        qty,
      );
      assert.equal(appSettings.safeParse({ memory: qty }).success, true, qty);
    }
  });

  it("accepts valid PostgreSQL shared_buffers, identifiers, regions, tags, and hostnames", () => {
    for (const sharedBuffers of [
      "128MB",
      "256MB",
      "1GB",
      "16384kB",
      "4096B",
      "1TB",
    ]) {
      assert.equal(
        cnpgSettings.safeParse({ sharedBuffers }).success,
        true,
        sharedBuffers,
      );
    }

    for (const id of ["app", "postgres", "default", "my_db_1", "_internal"]) {
      assert.equal(
        cnpgSettings.safeParse({ database: id, username: id }).success,
        true,
        id,
      );
      assert.equal(
        altinitySettings.safeParse({ database: id, username: id }).success,
        true,
        id,
      );
    }

    for (const region of [
      "us-east-1",
      "eu-west-1",
      "ap-southeast-2",
      "local",
    ]) {
      assert.equal(
        seaweedfsOperatorSettings.safeParse({ region }).success,
        true,
        region,
      );
      assert.equal(
        minioOperatorSettings.safeParse({ region }).success,
        true,
        region,
      );
    }

    for (const version of [
      "3.85",
      "1.13",
      "v1.2.3-rc.1",
      "RELEASE.2025-04-22T22-12-26Z",
    ]) {
      assert.equal(
        objectStorageSettings.safeParse({ version }).success,
        true,
        version,
      );
      assert.equal(
        meilisearchSettings.safeParse({ version }).success,
        true,
        version,
      );
    }

    for (const hostname of [
      "",
      "localhost",
      "auth.example.com",
      "my-auth-1.sub.example.co.uk",
    ]) {
      assert.equal(
        keycloakOperatorSettings.safeParse({ hostname }).success,
        true,
        hostname,
      );
      assert.equal(
        objectStorageSettings.safeParse({ publicDomain: hostname }).success,
        true,
        hostname,
      );
      assert.equal(
        minioOperatorSettings.safeParse({ publicDomain: hostname }).success,
        true,
        hostname,
      );
    }

    assert.equal(
      keycloakOperatorSettings.safeParse({
        databaseUrl:
          "postgresql://kc_user:s3cr%40t@db.internal:5432/keycloak?sslmode=require",
        adminUser: "kc-admin",
      }).success,
      true,
    );
    assert.equal(
      keycloakOperatorSettings.safeParse({
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Moonrake varRef syntax
        databaseUrl: "${{ database.DATABASE_URL }}",
      }).success,
      true,
    );
  });

  it("rejects YAML and shell injection payloads across object-storage settings", () => {
    for (const payload of INJECTION_PAYLOADS) {
      assert.equal(
        minioOperatorSettings.safeParse({ region: payload }).success,
        false,
        `minio region should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        seaweedfsOperatorSettings.safeParse({ region: payload }).success,
        false,
        `seaweedfs region should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        seaweedfsOperatorSettings.safeParse({ version: payload }).success,
        false,
        `seaweedfs version should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        minioOperatorSettings.safeParse({ storageSize: payload }).success,
        false,
        `minio storageSize should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        minioOperatorSettings.safeParse({ publicDomain: payload }).success,
        false,
        `minio publicDomain should reject ${JSON.stringify(payload)}`,
      );
    }
    assert.equal(
      minioOperatorSettings.safeParse({ region: "us-east-1'; id #" }).success,
      false,
    );
    assert.equal(
      seaweedfsOperatorSettings.safeParse({ version: "-leading-dash" }).success,
      false,
    );
  });

  it("rejects YAML and shell injection payloads across keycloak settings", () => {
    for (const payload of INJECTION_PAYLOADS) {
      assert.equal(
        keycloakOperatorSettings.safeParse({ hostname: payload }).success,
        false,
        `hostname should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        keycloakOperatorSettings.safeParse({ cpu: payload }).success,
        false,
        `cpu should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        keycloakOperatorSettings.safeParse({ memory: payload }).success,
        false,
        `memory should reject ${JSON.stringify(payload)}`,
      );
      assert.equal(
        keycloakOperatorSettings.safeParse({ adminUser: payload }).success,
        false,
        `adminUser should reject ${JSON.stringify(payload)}`,
      );
    }
    assert.equal(
      keycloakOperatorSettings.safeParse({
        databaseUrl: "postgresql://u:p@h/d\n---\nkind: Pod",
      }).success,
      false,
    );
  });

  it("rejects YAML injection payloads across database, clickhouse, kv, meilisearch, and nats settings", () => {
    for (const payload of INJECTION_PAYLOADS) {
      assert.equal(
        cnpgSettings.safeParse({ database: payload }).success,
        false,
      );
      assert.equal(
        cnpgSettings.safeParse({ username: payload }).success,
        false,
      );
      assert.equal(
        cnpgSettings.safeParse({ storageSize: payload }).success,
        false,
      );
      assert.equal(cnpgSettings.safeParse({ cpu: payload }).success, false);
      assert.equal(cnpgSettings.safeParse({ memory: payload }).success, false);
      assert.equal(
        cnpgSettings.safeParse({ sharedBuffers: payload }).success,
        false,
      );

      assert.equal(
        clickhouseOperatorSettings.safeParse({ database: payload }).success,
        false,
      );
      assert.equal(
        clickhouseOperatorSettings.safeParse({ username: payload }).success,
        false,
      );
      assert.equal(
        clickhouseOperatorSettings.safeParse({ storageSize: payload }).success,
        false,
      );
      assert.equal(
        clickhouseOperatorSettings.safeParse({ cpu: payload }).success,
        false,
      );
      assert.equal(
        clickhouseOperatorSettings.safeParse({ memory: payload }).success,
        false,
      );

      assert.equal(
        redisOperatorSettings.safeParse({ storageSize: payload }).success,
        false,
      );
      assert.equal(
        meilisearchSettings.safeParse({ version: payload }).success,
        false,
      );
      assert.equal(
        natsSettings.safeParse({ storageSize: payload }).success,
        false,
      );
    }

    // Prevent path/key injection into Altinity ClickHouse users map ("<username>/password")
    assert.equal(
      altinitySettings.safeParse({ username: "admin/networks/ip" }).success,
      false,
    );
    assert.equal(
      cnpgSettings.safeParse({ sharedBuffers: "0MB" }).success,
      false,
    );
  });
});
