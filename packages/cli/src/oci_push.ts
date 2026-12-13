import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CliError, isRecord, readString } from "./types.ts";

export const OCI_MANIFEST_MEDIA_TYPE =
  "application/vnd.oci.image.manifest.v1+json";
export const MEDIA_TYPE_MANIFEST =
  "application/vnd.moonrake.plugin.manifest.v1+json";
export const MEDIA_TYPE_UI = "application/vnd.moonrake.plugin.ui.v1+tar+gzip";
export const MEDIA_TYPE_MIGRATIONS =
  "application/vnd.moonrake.plugin.migrations.v1+tar+gzip";
export const MEDIA_TYPE_RUNTIME_BUNDLE =
  "application/vnd.moonrake.plugin.runtime.v1+tar+gzip";
export const ANNOTATION_RUNTIME_NAME = "org.moonrake.runtime";

export interface ParsedOciRef {
  raw: string;
  scheme: "http" | "https";
  registry: string;
  repository: string;
  tag: string;
}

export interface ParseOciRefArgs {
  ref: string;
  insecure?: boolean;
}

export interface OciDescriptor {
  mediaType: string;
  digest: string;
  size: number;
  annotations?: Record<string, string>;
}

export interface OciLayerBlob {
  mediaType: string;
  data: Buffer;
  annotations?: Record<string, string>;
}

export interface OciImageManifest {
  schemaVersion: 2;
  mediaType: string;
  artifactType: string;
  config: OciDescriptor;
  layers: OciDescriptor[];
  annotations?: Record<string, string>;
}

export interface RegistryCredentials {
  username: string;
  password: string;
}

export interface ResolveCredentialsArgs {
  registry: string;
  username?: string;
  password?: string;
  env?: Record<string, string | undefined>;
  dockerConfigPath?: string;
}

export interface PushArtifactArgs {
  ref: string;
  configBytes: Buffer;
  layers: readonly OciLayerBlob[];
  annotations?: Record<string, string>;
  username?: string;
  password?: string;
  insecure?: boolean;
  env?: Record<string, string | undefined>;
  dockerConfigPath?: string;
  fetchFn?: typeof fetch;
}

export interface PushArtifactResult {
  ref: string;
  digest: string;
  manifestSize: number;
  manifest: OciImageManifest;
}

export function sha256Digest(data: Buffer): string {
  return `sha256:${createHash("sha256").update(data).digest("hex")}`;
}

function isLocalRegistry(registry: string): boolean {
  const lower = registry.toLowerCase();
  return (
    lower === "localhost" ||
    lower.startsWith("localhost:") ||
    lower === "127.0.0.1" ||
    lower.startsWith("127.0.0.1:") ||
    lower.startsWith("[::1]")
  );
}

export function parseOciRef(args: ParseOciRefArgs): ParsedOciRef {
  const raw = args.ref.trim();
  if (raw.length === 0 || /\s/.test(raw)) {
    throw new CliError(
      `Invalid OCI reference "${args.ref}": must be non-empty without whitespace.`,
    );
  }
  if (raw.includes("@")) {
    throw new CliError(
      `Invalid push OCI reference "${args.ref}": push target must use an explicit version tag (e.g. :v1.0.0), not a digest.`,
    );
  }

  let normalized = raw;
  let explicitScheme: "http" | "https" | undefined;
  if (normalized.startsWith("http://")) {
    explicitScheme = "http";
    normalized = normalized.slice("http://".length);
  } else if (normalized.startsWith("https://")) {
    explicitScheme = "https";
    normalized = normalized.slice("https://".length);
  }

  const firstSlash = normalized.indexOf("/");
  if (firstSlash <= 0) {
    throw new CliError(
      `Invalid OCI reference "${args.ref}": expected "<registry>/<repository>:<tag>".`,
    );
  }

  const registry = normalized.slice(0, firstSlash);
  const repoAndTag = normalized.slice(firstSlash + 1);
  const lastColon = repoAndTag.lastIndexOf(":");
  if (lastColon <= 0) {
    throw new CliError(
      `Invalid OCI reference "${args.ref}": must specify an explicit version tag (e.g. ":v1.0.0").`,
    );
  }

  const repository = repoAndTag.slice(0, lastColon);
  const tag = repoAndTag.slice(lastColon + 1);
  if (tag.length === 0 || tag === "latest") {
    throw new CliError(
      `Invalid OCI reference "${args.ref}": mutable ":latest" tag is forbidden. Use an explicit version tag such as ":v1.0.0".`,
    );
  }

  const scheme: "http" | "https" =
    explicitScheme ??
    (args.insecure || isLocalRegistry(registry) ? "http" : "https");

  return {
    raw,
    scheme,
    registry,
    repository,
    tag,
  };
}

function readDockerConfigCredentials(
  registry: string,
  dockerConfigPath: string,
): RegistryCredentials | undefined {
  if (!existsSync(dockerConfigPath)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(readFileSync(dockerConfigPath, "utf8"));
    if (!isRecord(parsed)) {
      return undefined;
    }
    const auths = parsed["auths"];
    if (!isRecord(auths)) {
      return undefined;
    }

    const candidates = [
      registry,
      `https://${registry}`,
      `https://${registry}/v1/`,
      `https://${registry}/v2/`,
      `http://${registry}`,
    ];
    for (const key of candidates) {
      const entry = auths[key];
      if (!isRecord(entry)) {
        continue;
      }
      const authEncoded = readString(entry, "auth");
      if (authEncoded) {
        const decoded = Buffer.from(authEncoded, "base64").toString("utf8");
        const colonIdx = decoded.indexOf(":");
        if (colonIdx > 0) {
          return {
            username: decoded.slice(0, colonIdx),
            password: decoded.slice(colonIdx + 1),
          };
        }
      }
      const username = readString(entry, "username");
      const password = readString(entry, "password");
      if (username && password) {
        return { username, password };
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function isGhcrRegistry(registry: string): boolean {
  const lower = registry.trim().toLowerCase();
  return lower === "ghcr.io" || lower === "ghcr.io:443";
}

export function resolveRegistryCredentials(
  args: ResolveCredentialsArgs,
): RegistryCredentials | undefined {
  const env = args.env ?? process.env;

  if (args.username && args.password) {
    return { username: args.username, password: args.password };
  }
  if (args.password && !args.username) {
    return { username: "x-access-token", password: args.password };
  }

  const ghToken = env["GITHUB_TOKEN"]?.trim();
  if (ghToken && ghToken.length > 0 && isGhcrRegistry(args.registry)) {
    return {
      username: args.username ?? env["GITHUB_ACTOR"] ?? "x-access-token",
      password: ghToken,
    };
  }

  const dockerConfigPath =
    args.dockerConfigPath ??
    (env["DOCKER_CONFIG"]
      ? join(env["DOCKER_CONFIG"], "config.json")
      : join(homedir(), ".docker", "config.json"));

  return readDockerConfigCredentials(args.registry, dockerConfigPath);
}

interface BearerChallenge {
  realm: string;
  service?: string;
  scope?: string;
}

function parseBearerChallenge(header: string): BearerChallenge | undefined {
  const trimmed = header.trim();
  if (!trimmed.toLowerCase().startsWith("bearer ")) {
    return undefined;
  }
  const rest = trimmed.slice(7);
  const params: Record<string, string> = {};
  const regex = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  let match = regex.exec(rest);
  while (match !== null) {
    const key = match[1];
    const value = match[2] ?? match[3] ?? "";
    if (key) {
      params[key.toLowerCase()] = value;
    }
    match = regex.exec(rest);
  }
  const realm = params["realm"];
  if (!realm) {
    return undefined;
  }
  return {
    realm,
    service: params["service"],
    scope: params["scope"],
  };
}

function encodeBasicAuth(creds: RegistryCredentials): string {
  return `Basic ${Buffer.from(`${creds.username}:${creds.password}`, "utf8").toString("base64")}`;
}

export function buildOciImageManifest(args: {
  configBytes: Buffer;
  layers: readonly OciLayerBlob[];
  annotations?: Record<string, string>;
}): OciImageManifest {
  const configDescriptor: OciDescriptor = {
    mediaType: MEDIA_TYPE_MANIFEST,
    digest: sha256Digest(args.configBytes),
    size: args.configBytes.length,
  };

  const layerDescriptors: OciDescriptor[] = args.layers.map((layer) => ({
    mediaType: layer.mediaType,
    digest: sha256Digest(layer.data),
    size: layer.data.length,
    ...(layer.annotations && Object.keys(layer.annotations).length > 0
      ? { annotations: { ...layer.annotations } }
      : {}),
  }));

  return {
    schemaVersion: 2,
    mediaType: OCI_MANIFEST_MEDIA_TYPE,
    artifactType: MEDIA_TYPE_MANIFEST,
    config: configDescriptor,
    layers: layerDescriptors,
    ...(args.annotations && Object.keys(args.annotations).length > 0
      ? { annotations: { ...args.annotations } }
      : {}),
  };
}

export async function pushArtifact(
  args: PushArtifactArgs,
): Promise<PushArtifactResult> {
  const parsed = parseOciRef({ ref: args.ref, insecure: args.insecure });
  const fetchFn = args.fetchFn ?? fetch;
  const creds = resolveRegistryCredentials({
    registry: parsed.registry,
    username: args.username,
    password: args.password,
    env: args.env,
    dockerConfigPath: args.dockerConfigPath,
  });

  const baseUrl = `${parsed.scheme}://${parsed.registry}`;
  const registryOrigin = new URL(baseUrl).origin;
  let cachedAuthHeader: string | undefined;

  const exchangeBearerToken = async (
    challenge: BearerChallenge,
  ): Promise<string> => {
    const tokenUrl = new URL(challenge.realm);
    if (challenge.service) {
      tokenUrl.searchParams.set("service", challenge.service);
    }
    if (challenge.scope) {
      tokenUrl.searchParams.set("scope", challenge.scope);
    }
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (creds) {
      headers["Authorization"] = encodeBasicAuth(creds);
    }
    const res = await fetchFn(tokenUrl.toString(), {
      method: "GET",
      headers,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new CliError(
        `OCI registry token exchange failed (${res.status}): ${body || res.statusText}`,
      );
    }
    const payload: unknown = await res.json();
    if (!isRecord(payload)) {
      throw new CliError("Invalid token response from OCI registry.");
    }
    const token =
      readString(payload, "token") ?? readString(payload, "access_token");
    if (!token) {
      throw new CliError(
        "OCI registry token response did not include a token.",
      );
    }
    return `Bearer ${token}`;
  };

  const registryFetch = async (
    url: string,
    init: {
      method: string;
      headers?: Record<string, string>;
      body?: Buffer;
    },
  ): Promise<Response> => {
    const isSameOrigin = new URL(url).origin === registryOrigin;
    const buildHeaders = (authHeader?: string): Record<string, string> => {
      const headers: Record<string, string> = { ...(init.headers ?? {}) };
      if (isSameOrigin && authHeader) {
        headers["Authorization"] = authHeader;
      }
      return headers;
    };

    const bodyPayload =
      init.body !== undefined ? new Uint8Array(init.body) : undefined;
    let res = await fetchFn(url, {
      method: init.method,
      headers: buildHeaders(cachedAuthHeader),
      body: bodyPayload,
    });

    if (res.status === 401 && isSameOrigin) {
      const wwwAuth = res.headers.get("www-authenticate") ?? "";
      const bearer = parseBearerChallenge(wwwAuth);
      if (bearer) {
        cachedAuthHeader = await exchangeBearerToken(bearer);
      } else if (creds) {
        cachedAuthHeader = encodeBasicAuth(creds);
      } else {
        throw new CliError(
          `Registry ${parsed.registry} requires authentication. Pass "--username" and "--password", set GITHUB_TOKEN, or log in with Docker.`,
        );
      }
      res = await fetchFn(url, {
        method: init.method,
        headers: buildHeaders(cachedAuthHeader),
        body: bodyPayload,
      });
    }

    return res;
  };

  const uploadBlob = async (data: Buffer, digest: string): Promise<void> => {
    const headUrl = `${baseUrl}/v2/${parsed.repository}/blobs/${digest}`;
    const headRes = await registryFetch(headUrl, { method: "HEAD" });
    if (headRes.status === 200) {
      return;
    }

    const startUrl = `${baseUrl}/v2/${parsed.repository}/blobs/uploads/`;
    const startRes = await registryFetch(startUrl, { method: "POST" });
    if (startRes.status !== 202 && startRes.status !== 201) {
      const text = await startRes.text().catch(() => "");
      throw new CliError(
        `Failed to initiate blob upload to ${parsed.registry} (${startRes.status}): ${text || startRes.statusText}`,
      );
    }

    const location = startRes.headers.get("location");
    if (!location) {
      throw new CliError(
        `OCI registry ${parsed.registry} did not return a Location header for blob upload.`,
      );
    }
    const uploadUrl = new URL(location, baseUrl);
    uploadUrl.searchParams.set("digest", digest);

    const putHeaders: Record<string, string> = {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(data.length),
    };
    const putRes =
      uploadUrl.origin === registryOrigin
        ? await registryFetch(uploadUrl.toString(), {
            method: "PUT",
            headers: putHeaders,
            body: data,
          })
        : await fetchFn(uploadUrl.toString(), {
            method: "PUT",
            headers: putHeaders,
            body: new Uint8Array(data),
          });
    if (putRes.status !== 201 && putRes.status !== 200) {
      const text = await putRes.text().catch(() => "");
      throw new CliError(
        `Failed to upload blob ${digest} to ${parsed.registry} (${putRes.status}): ${text || putRes.statusText}`,
      );
    }
  };

  const manifest = buildOciImageManifest({
    configBytes: args.configBytes,
    layers: args.layers,
    ...(args.annotations ? { annotations: args.annotations } : {}),
  });

  // 1. Upload config blob (plugin manifest.json)
  await uploadBlob(args.configBytes, manifest.config.digest);

  // 2. Upload all layer blobs
  for (let i = 0; i < args.layers.length; i++) {
    const layer = args.layers[i];
    const descriptor = manifest.layers[i];
    if (!layer || !descriptor) {
      continue;
    }
    await uploadBlob(layer.data, descriptor.digest);
  }

  // 3. Push OCI 1.1 manifest
  const manifestBytes = Buffer.from(JSON.stringify(manifest), "utf8");
  const manifestDigest = sha256Digest(manifestBytes);
  const manifestUrl = `${baseUrl}/v2/${parsed.repository}/manifests/${parsed.tag}`;
  const manifestRes = await registryFetch(manifestUrl, {
    method: "PUT",
    headers: {
      "Content-Type": OCI_MANIFEST_MEDIA_TYPE,
      "Content-Length": String(manifestBytes.length),
    },
    body: manifestBytes,
  });
  if (manifestRes.status !== 201 && manifestRes.status !== 200) {
    const text = await manifestRes.text().catch(() => "");
    throw new CliError(
      `Failed to push OCI manifest to ${args.ref} (${manifestRes.status}): ${text || manifestRes.statusText}`,
    );
  }

  const returnedDigest =
    manifestRes.headers.get("docker-content-digest")?.trim() || manifestDigest;

  return {
    ref: args.ref,
    digest: returnedDigest,
    manifestSize: manifestBytes.length,
    manifest,
  };
}

export const ociPush = {
  sha256Digest,
  parseOciRef,
  resolveRegistryCredentials,
  buildOciImageManifest,
  pushArtifact,
};
