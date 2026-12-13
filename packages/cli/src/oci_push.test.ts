import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  MEDIA_TYPE_UI,
  pushArtifact,
  resolveRegistryCredentials,
} from "./oci_push.ts";
import { createTempConfigDir, startMockServer } from "./test_helpers.ts";
import { CliError } from "./types.ts";

describe("resolveRegistryCredentials", () => {
  it("uses GITHUB_TOKEN for ghcr.io (case-insensitive and explicit :443) with username precedence", () => {
    const temp = createTempConfigDir();
    try {
      const missingDockerConfig = join(temp.dir, "missing-config.json");

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "ghcr.io",
          username: "explicit-user",
          env: {
            GITHUB_TOKEN: "ghp_secret_token",
            GITHUB_ACTOR: "octocat",
          },
          dockerConfigPath: missingDockerConfig,
        }),
        {
          username: "explicit-user",
          password: "ghp_secret_token",
        },
      );

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "GHCR.IO",
          env: {
            GITHUB_TOKEN: "  ghp_secret_token  ",
            GITHUB_ACTOR: "octocat",
          },
          dockerConfigPath: missingDockerConfig,
        }),
        {
          username: "octocat",
          password: "ghp_secret_token",
        },
      );

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "ghcr.io:443",
          env: {
            GITHUB_TOKEN: "ghp_secret_token",
          },
          dockerConfigPath: missingDockerConfig,
        }),
        {
          username: "x-access-token",
          password: "ghp_secret_token",
        },
      );
    } finally {
      temp.cleanup();
    }
  });

  it("never falls back to GITHUB_TOKEN for non-GHCR registries even when username is provided", () => {
    const temp = createTempConfigDir();
    try {
      const missingDockerConfig = join(temp.dir, "missing-config.json");
      const nonGhcrRegistries = [
        "registry.example.com",
        "docker.io",
        "evil-ghcr.io",
        "ghcr.io.evil.com",
        "sub.ghcr.io",
        "ghcr.io:80",
        "ghcr.io:5000",
        "127.0.0.1:5000",
      ];

      for (const registry of nonGhcrRegistries) {
        assert.equal(
          resolveRegistryCredentials({
            registry,
            env: {
              GITHUB_TOKEN: "ghp_secret_token",
              GITHUB_ACTOR: "octocat",
            },
            dockerConfigPath: missingDockerConfig,
          }),
          undefined,
          `expected no GITHUB_TOKEN fallback for ${registry}`,
        );

        assert.equal(
          resolveRegistryCredentials({
            registry,
            username: "third-party-user",
            env: {
              GITHUB_TOKEN: "ghp_secret_token",
              GITHUB_ACTOR: "octocat",
            },
            dockerConfigPath: missingDockerConfig,
          }),
          undefined,
          `expected no GITHUB_TOKEN fallback for ${registry} with explicit username`,
        );
      }
    } finally {
      temp.cleanup();
    }
  });

  it("continues using explicit password and Docker config credentials for non-GHCR registries", () => {
    const temp = createTempConfigDir();
    try {
      const dockerConfigPath = join(temp.dir, "config.json");
      const encoded = Buffer.from("docker-user:docker-pass", "utf8").toString(
        "base64",
      );
      writeFileSync(
        dockerConfigPath,
        JSON.stringify({
          auths: {
            "registry.example.com": { auth: encoded },
          },
        }),
        "utf8",
      );

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "registry.example.com",
          username: "cli-user",
          password: "cli-password",
          env: { GITHUB_TOKEN: "ghp_secret_token" },
          dockerConfigPath,
        }),
        {
          username: "cli-user",
          password: "cli-password",
        },
      );

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "registry.example.com",
          password: "cli-password",
          env: { GITHUB_TOKEN: "ghp_secret_token" },
          dockerConfigPath,
        }),
        {
          username: "x-access-token",
          password: "cli-password",
        },
      );

      assert.deepEqual(
        resolveRegistryCredentials({
          registry: "registry.example.com",
          username: "cli-user",
          env: { GITHUB_TOKEN: "ghp_secret_token" },
          dockerConfigPath,
        }),
        {
          username: "docker-user",
          password: "docker-pass",
        },
      );
    } finally {
      temp.cleanup();
    }
  });
});

describe("pushArtifact credential scoping", () => {
  it("does not leak GITHUB_TOKEN to a non-GHCR registry when --username is passed without --password", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");
    const authHeaders: Array<string | undefined> = [];

    const server = await startMockServer((req, res) => {
      authHeaders.push(req.headers.authorization);
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="third-party"');
      res.end();
    });

    try {
      const host = new URL(server.url).host;
      await assert.rejects(
        () =>
          pushArtifact({
            ref: `${host}/org/plugin:v1.0.0`,
            configBytes: Buffer.from('{"name":"test"}', "utf8"),
            layers: [
              {
                mediaType: MEDIA_TYPE_UI,
                data: Buffer.from("ui", "utf8"),
              },
            ],
            username: "third-party-user",
            env: {
              GITHUB_TOKEN: "ghp_do_not_leak",
              GITHUB_ACTOR: "octocat",
            },
            dockerConfigPath: missingDockerConfig,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /requires authentication/i);
          return true;
        },
      );

      assert.deepEqual(authHeaders, [undefined]);
    } finally {
      await server.close();
      temp.cleanup();
    }
  });
});
