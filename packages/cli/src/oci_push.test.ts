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

interface MockFetchCall {
  url: string;
  method: string;
  authorization?: string;
  redirect?: RequestInit["redirect"];
}

function readFetchUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function readHeader(
  headers: RequestInit["headers"] | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  return new Headers(headers).get(name) ?? undefined;
}

describe("pushArtifact URL validation and protocol downgrade protection", () => {
  it("rejects malformed, non-HTTP(S), and HTTPS-to-HTTP downgraded WWW-Authenticate realm URLs without sending credentials", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");

    try {
      const cases: ReadonlyArray<{
        name: string;
        realm: string;
        expectedError: RegExp;
      }> = [
        {
          name: "malformed realm",
          realm: "://not-a-valid-url",
          expectedError: /Invalid WWW-Authenticate realm URL/i,
        },
        {
          name: "relative realm",
          realm: "/token",
          expectedError: /Invalid WWW-Authenticate realm URL/i,
        },
        {
          name: "file scheme realm",
          realm: "file:///etc/passwd",
          expectedError: /Unsupported protocol "file:"/i,
        },
        {
          name: "javascript scheme realm",
          realm: "javascript:alert(1)",
          expectedError: /Unsupported protocol "javascript:"/i,
        },
        {
          name: "HTTPS to HTTP downgrade realm",
          realm: "http://auth.example.com/token",
          expectedError:
            /Refusing insecure HTTP downgrade for OCI registry WWW-Authenticate realm URL "http:\/\/auth\.example\.com"/i,
        },
      ];

      for (const tc of cases) {
        const calls: MockFetchCall[] = [];
        const fetchFn: typeof fetch = async (input, init) => {
          const url = readFetchUrl(input);
          calls.push({
            url,
            method: init?.method ?? "GET",
            authorization: readHeader(init?.headers, "authorization"),
            redirect: init?.redirect,
          });
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate": `Bearer realm="${tc.realm}",service="registry.example.com",scope="repository:org/plugin:pull,push"`,
            },
          });
        };

        await assert.rejects(
          () =>
            pushArtifact({
              ref: "registry.example.com/org/plugin:v1.0.0",
              configBytes: Buffer.from('{"name":"test"}', "utf8"),
              layers: [],
              username: "alice",
              password: "super-secret-password",
              dockerConfigPath: missingDockerConfig,
              fetchFn,
            }),
          (err: unknown) => {
            assert.ok(err instanceof CliError, `${tc.name}: expected CliError`);
            assert.match(err.message, tc.expectedError);
            return true;
          },
          tc.name,
        );

        assert.equal(
          calls.length,
          1,
          `${tc.name}: should never request token endpoint`,
        );
        assert.equal(
          calls[0]?.authorization,
          undefined,
          `${tc.name}: should never send credentials on initial unauthenticated request`,
        );
      }
    } finally {
      temp.cleanup();
    }
  });

  it("rejects malformed, empty, non-HTTP(S), and HTTPS-to-HTTP downgraded blob upload Location headers", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");

    try {
      const cases: ReadonlyArray<{
        name: string;
        location: string;
        expectedError: RegExp;
      }> = [
        {
          name: "malformed Location",
          location: "http://:invalid",
          expectedError: /Invalid blob upload Location URL/i,
        },
        {
          name: "whitespace Location",
          location: "   ",
          expectedError: /did not return a Location header/i,
        },
        {
          name: "file scheme Location",
          location: "file:///tmp/upload",
          expectedError: /Unsupported protocol "file:"/i,
        },
        {
          name: "javascript scheme Location",
          location: "javascript:alert(1)",
          expectedError: /Unsupported protocol "javascript:"/i,
        },
        {
          name: "HTTPS to HTTP downgrade Location",
          location: "http://storage.example.com/v2/org/plugin/blobs/uploads/1",
          expectedError:
            /Refusing insecure HTTP downgrade for OCI registry blob upload Location URL "http:\/\/storage\.example\.com"/i,
        },
      ];

      for (const tc of cases) {
        const calls: MockFetchCall[] = [];
        const fetchFn: typeof fetch = async (input, init) => {
          const url = readFetchUrl(input);
          const method = init?.method ?? "GET";
          calls.push({
            url,
            method,
            authorization: readHeader(init?.headers, "authorization"),
            redirect: init?.redirect,
          });
          if (method === "HEAD") {
            return new Response(null, { status: 404 });
          }
          if (method === "POST") {
            return new Response(null, {
              status: 202,
              headers: { Location: tc.location },
            });
          }
          throw new Error(`Unexpected request: ${method} ${url}`);
        };

        await assert.rejects(
          () =>
            pushArtifact({
              ref: "registry.example.com/org/plugin:v1.0.0",
              configBytes: Buffer.from('{"name":"test"}', "utf8"),
              layers: [],
              dockerConfigPath: missingDockerConfig,
              fetchFn,
            }),
          (err: unknown) => {
            assert.ok(err instanceof CliError, `${tc.name}: expected CliError`);
            assert.match(err.message, tc.expectedError);
            return true;
          },
          tc.name,
        );

        assert.deepEqual(
          calls.map((c) => c.method),
          ["HEAD", "POST"],
          `${tc.name}: should never issue PUT to invalid or downgraded Location`,
        );
      }
    } finally {
      temp.cleanup();
    }
  });

  it("blocks HTTP 3xx protocol downgrades during token exchange and blob uploads and strips Authorization across origins", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");

    try {
      // 1. Token exchange 302 downgrade: https -> http
      const tokenDowngradeCalls: MockFetchCall[] = [];
      const tokenDowngradeFetch: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        tokenDowngradeCalls.push({
          url,
          method,
          authorization: readHeader(init?.headers, "authorization"),
          redirect: init?.redirect,
        });
        if (url.startsWith("https://registry.example.com/")) {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer realm="https://auth.example.com/token",service="registry.example.com"',
            },
          });
        }
        if (url.startsWith("https://auth.example.com/token")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "http://auth.example.com/token" },
          });
        }
        throw new Error(`Unexpected downgraded request: ${method} ${url}`);
      };

      await assert.rejects(
        () =>
          pushArtifact({
            ref: "registry.example.com/org/plugin:v1.0.0",
            configBytes: Buffer.from('{"name":"test"}', "utf8"),
            layers: [],
            username: "alice",
            password: "secret",
            dockerConfigPath: missingDockerConfig,
            fetchFn: tokenDowngradeFetch,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(
            err.message,
            /Refusing insecure HTTP downgrade for OCI registry redirect Location URL/i,
          );
          return true;
        },
      );
      assert.equal(tokenDowngradeCalls.length, 2);
      assert.equal(tokenDowngradeCalls[1]?.redirect, "manual");

      // 2. Blob PUT 307 downgrade: https -> http
      const putDowngradeCalls: MockFetchCall[] = [];
      const putDowngradeFetch: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        putDowngradeCalls.push({
          url,
          method,
          authorization: readHeader(init?.headers, "authorization"),
          redirect: init?.redirect,
        });
        if (method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        if (method === "POST") {
          return new Response(null, {
            status: 202,
            headers: { Location: "https://storage.example.com/upload/1" },
          });
        }
        if (
          method === "PUT" &&
          new URL(url).origin === "https://storage.example.com"
        ) {
          return new Response(null, {
            status: 307,
            headers: { Location: "http://storage.example.com/upload/1" },
          });
        }
        throw new Error(`Unexpected downgraded request: ${method} ${url}`);
      };

      await assert.rejects(
        () =>
          pushArtifact({
            ref: "registry.example.com/org/plugin:v1.0.0",
            configBytes: Buffer.from('{"name":"test"}', "utf8"),
            layers: [],
            dockerConfigPath: missingDockerConfig,
            fetchFn: putDowngradeFetch,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(
            err.message,
            /Refusing insecure HTTP downgrade for OCI registry redirect Location URL/i,
          );
          return true;
        },
      );
      assert.equal(putDowngradeCalls.length, 3);

      // 3. Token exchange 302 cross-origin HTTPS strips Authorization header
      const crossOriginCalls: MockFetchCall[] = [];
      const crossOriginFetch: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        const auth = readHeader(init?.headers, "authorization");
        crossOriginCalls.push({
          url,
          method,
          authorization: auth,
          redirect: init?.redirect,
        });
        if (url.startsWith("https://registry.example.com/") && !auth) {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer realm="https://auth.example.com/token",service="registry.example.com"',
            },
          });
        }
        if (url.startsWith("https://auth.example.com/token")) {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://auth2.example.com/token" },
          });
        }
        if (url.startsWith("https://auth2.example.com/token")) {
          return new Response(JSON.stringify({ token: "tok-123" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "HEAD") {
          return new Response(null, { status: 200 });
        }
        if (method === "PUT") {
          return new Response(null, { status: 201 });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      };

      await pushArtifact({
        ref: "registry.example.com/org/plugin:v1.0.0",
        configBytes: Buffer.from('{"name":"test"}', "utf8"),
        layers: [],
        username: "alice",
        password: "secret",
        dockerConfigPath: missingDockerConfig,
        fetchFn: crossOriginFetch,
      });

      const auth1Call = crossOriginCalls.find((c) =>
        c.url.startsWith("https://auth.example.com/token"),
      );
      const auth2Call = crossOriginCalls.find((c) =>
        c.url.startsWith("https://auth2.example.com/token"),
      );
      assert.ok(auth1Call?.authorization?.startsWith("Basic "));
      assert.equal(auth2Call?.authorization, undefined);
    } finally {
      temp.cleanup();
    }
  });

  it("allows legitimate HTTPS-to-HTTPS and insecure HTTP-to-HTTP registry flows while still blocking non-HTTP(S) schemes", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");

    try {
      // 1. Legitimate HTTPS flow with Bearer auth, relative Location, and cross-origin HTTPS Location
      const httpsCalls: MockFetchCall[] = [];
      let uploadCount = 0;
      const httpsFetch: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        const auth = readHeader(init?.headers, "authorization");
        httpsCalls.push({ url, method, authorization: auth });

        if (url.startsWith("https://registry.example.com/") && !auth) {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer realm="https://auth.example.com/token",service="registry.example.com",scope="repository:org/plugin:pull,push"',
            },
          });
        }
        if (url.startsWith("https://auth.example.com/token")) {
          return new Response(JSON.stringify({ token: "https-bearer-token" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        if (method === "POST") {
          uploadCount += 1;
          const location =
            uploadCount === 1
              ? "/v2/org/plugin/blobs/uploads/config-upload"
              : "https://storage.example.com/upload/layer-1?sig=ok";
          return new Response(null, {
            status: 202,
            headers: { Location: location },
          });
        }
        if (method === "PUT") {
          return new Response(null, {
            status: 201,
            headers: { "docker-content-digest": "sha256:manifest-digest" },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      };

      const httpsResult = await pushArtifact({
        ref: "registry.example.com/org/plugin:v1.0.0",
        configBytes: Buffer.from('{"name":"test"}', "utf8"),
        layers: [
          {
            mediaType: MEDIA_TYPE_UI,
            data: Buffer.from("ui-bytes", "utf8"),
          },
        ],
        username: "alice",
        password: "secret",
        dockerConfigPath: missingDockerConfig,
        fetchFn: httpsFetch,
      });

      assert.equal(httpsResult.digest, "sha256:manifest-digest");
      const sameOriginPut = httpsCalls.find(
        (c) =>
          c.method === "PUT" &&
          c.url.startsWith(
            "https://registry.example.com/v2/org/plugin/blobs/uploads/config-upload",
          ),
      );
      const crossOriginPut = httpsCalls.find(
        (c) =>
          c.method === "PUT" &&
          c.url.startsWith("https://storage.example.com/upload/layer-1"),
      );
      assert.equal(sameOriginPut?.authorization, "Bearer https-bearer-token");
      assert.equal(crossOriginPut?.authorization, undefined);

      // 2. Legitimate insecure local HTTP registry flow (http -> http)
      const httpFetch: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        const auth = readHeader(init?.headers, "authorization");

        if (url.startsWith("http://127.0.0.1:5000/v2/") && !auth) {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer realm="http://127.0.0.1:5000/token",service="local-registry"',
            },
          });
        }
        if (url.startsWith("http://127.0.0.1:5000/token")) {
          return new Response(JSON.stringify({ token: "local-token" }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        if (method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        if (method === "POST") {
          return new Response(null, {
            status: 202,
            headers: {
              Location: "http://127.0.0.1:5000/v2/org/plugin/blobs/uploads/1",
            },
          });
        }
        if (method === "PUT") {
          return new Response(null, { status: 201 });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      };

      const httpResult = await pushArtifact({
        ref: "127.0.0.1:5000/org/plugin:v1.0.0",
        configBytes: Buffer.from('{"name":"local"}', "utf8"),
        layers: [],
        username: "local-user",
        password: "local-password",
        dockerConfigPath: missingDockerConfig,
        fetchFn: httpFetch,
      });
      assert.equal(httpResult.ref, "127.0.0.1:5000/org/plugin:v1.0.0");

      // 3. Insecure HTTP registry still rejects non-HTTP(S) schemes
      await assert.rejects(
        () =>
          pushArtifact({
            ref: "127.0.0.1:5000/org/plugin:v1.0.0",
            configBytes: Buffer.from('{"name":"local"}', "utf8"),
            layers: [],
            dockerConfigPath: missingDockerConfig,
            fetchFn: async (_input, init) => {
              if (init?.method === "HEAD") {
                return new Response(null, { status: 404 });
              }
              return new Response(null, {
                status: 202,
                headers: { Location: "file:///etc/passwd" },
              });
            },
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /Unsupported protocol "file:"/i);
          return true;
        },
      );
    } finally {
      temp.cleanup();
    }
  });

  it("rejects excessive redirect loops from the registry", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");

    try {
      await assert.rejects(
        () =>
          pushArtifact({
            ref: "registry.example.com/org/plugin:v1.0.0",
            configBytes: Buffer.from('{"name":"test"}', "utf8"),
            layers: [],
            dockerConfigPath: missingDockerConfig,
            fetchFn: async () =>
              new Response(null, {
                status: 307,
                headers: { Location: "https://registry.example.com/loop" },
              }),
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /Too many redirects/i);
          return true;
        },
      );
    } finally {
      temp.cleanup();
    }
  });

  it("does not trust 401 WWW-Authenticate challenges returned after a cross-origin redirect", async () => {
    const temp = createTempConfigDir();
    const missingDockerConfig = join(temp.dir, "missing-config.json");
    const calls: MockFetchCall[] = [];

    try {
      const fetchFn: typeof fetch = async (input, init) => {
        const url = readFetchUrl(input);
        const method = init?.method ?? "GET";
        calls.push({
          url,
          method,
          authorization: readHeader(init?.headers, "authorization"),
        });
        if (method === "HEAD") {
          return new Response(null, { status: 404 });
        }
        if (
          method === "POST" &&
          url.startsWith("https://registry.example.com/")
        ) {
          return new Response(null, {
            status: 307,
            headers: { Location: "https://other.example.com/uploads" },
          });
        }
        if (url === "https://other.example.com/uploads") {
          return new Response(null, {
            status: 401,
            headers: {
              "WWW-Authenticate":
                'Bearer realm="https://attacker.example.com/steal"',
            },
          });
        }
        throw new Error(`Unexpected request: ${method} ${url}`);
      };

      await assert.rejects(
        () =>
          pushArtifact({
            ref: "registry.example.com/org/plugin:v1.0.0",
            configBytes: Buffer.from('{"name":"test"}', "utf8"),
            layers: [],
            username: "alice",
            password: "secret",
            dockerConfigPath: missingDockerConfig,
            fetchFn,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /Failed to initiate blob upload.*401/i);
          return true;
        },
      );

      assert.equal(
        calls.some((c) => new URL(c.url).hostname === "attacker.example.com"),
        false,
        "must not follow WWW-Authenticate realm from a redirected foreign origin",
      );
    } finally {
      temp.cleanup();
    }
  });
});
