import type { SealingKey } from "./api/types.ts";

const VERSION_V1 = "v1";
const ALGORITHM_P256_AES_GCM = "ECDH-P256-HKDF-SHA256-AES256GCM";
const HKDF_INFO = "moonrake-seal-v1";
const NONCE_BYTES = 12;
const DEFAULT_STORE = "default";

export type SecretSealScope =
  | { level: "project"; project: string; store?: string }
  | { level: "environment"; project: string; env: string; store?: string }
  | {
      level: "instance";
      project: string;
      env: string;
      instance: string;
      store?: string;
    }
  | { level: "store"; store: string };

export interface BuildScopeAADArgs {
  scope: SecretSealScope;
  key: string;
}

export interface SealValueArgs {
  publicKey: SealingKey;
  scope: SecretSealScope;
  key: string;
  value: string;
}

export interface SealEntriesArgs {
  publicKey: SealingKey;
  scope: SecretSealScope;
  values: Readonly<Record<string, string>>;
}

function buildScopeAAD({ scope, key }: BuildScopeAADArgs): string {
  const store =
    scope.store && scope.store.length > 0 ? scope.store : DEFAULT_STORE;
  switch (scope.level) {
    case "store":
      return `v1/store/${scope.store}/${key}`;
    case "project":
      return `v1/${store}/project/${scope.project}/${key}`;
    case "environment":
      return `v1/${store}/env/${scope.project}/${scope.env}/${key}`;
    case "instance":
      return `v1/${store}/instance/${scope.project}/${scope.env}/${scope.instance}/${key}`;
  }
}

function isSupported(): boolean {
  return (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.subtle !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  );
}

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(binary);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(a.length + b.length));
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function sealValue({
  publicKey,
  scope,
  key,
  value,
}: SealValueArgs): Promise<string> {
  if (!isSupported()) {
    throw new Error("Web Crypto API is not available in this browser context");
  }
  if (publicKey.algorithm && publicKey.algorithm !== ALGORITHM_P256_AES_GCM) {
    throw new Error(`Unsupported sealing algorithm: ${publicKey.algorithm}`);
  }

  const subtle = globalThis.crypto.subtle;
  const recipientRaw = decodeBase64(publicKey.publicKey);
  const recipientPub = await subtle.importKey(
    "raw",
    recipientRaw,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const ephemeral = await subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const ephPubRaw = new Uint8Array(
    await subtle.exportKey("raw", ephemeral.publicKey),
  );
  const sharedBits = await subtle.deriveBits(
    { name: "ECDH", public: recipientPub },
    ephemeral.privateKey,
    256,
  );

  const ikmKey = await subtle.importKey("raw", sharedBits, "HKDF", false, [
    "deriveKey",
  ]);
  const encoder = new TextEncoder();
  const salt = concatBytes(ephPubRaw, recipientRaw);
  const info = encoder.encode(HKDF_INFO);

  const aesKey = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt, info },
    ikmKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );

  const nonce = new Uint8Array(new ArrayBuffer(NONCE_BYTES));
  globalThis.crypto.getRandomValues(nonce);

  const aad = encoder.encode(buildScopeAAD({ scope, key }));
  const plaintext = encoder.encode(value);
  const ciphertext = new Uint8Array(
    await subtle.encrypt(
      { name: "AES-GCM", iv: nonce, additionalData: aad },
      aesKey,
      plaintext,
    ),
  );

  return [
    VERSION_V1,
    publicKey.keyId,
    encodeBase64(ephPubRaw),
    encodeBase64(nonce),
    encodeBase64(ciphertext),
  ].join(":");
}

async function sealEntries({
  publicKey,
  scope,
  values,
}: SealEntriesArgs): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = await sealValue({ publicKey, scope, key: k, value: v });
  }
  return out;
}

export const secretSeal = {
  ALGORITHM_P256_AES_GCM,
  buildScopeAAD,
  isSupported,
  sealValue,
  sealEntries,
};
