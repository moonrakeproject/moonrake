import assert from "node:assert/strict";
import { createDecipheriv, createECDH, hkdfSync } from "node:crypto";
import { describe, it } from "node:test";
import { secretSeal } from "../src/lib/seal.ts";

describe("secretSeal (Web Crypto <-> Go stdlib wire format)", () => {
  it("formats canonical scope AAD strings matching Go driver.SecretScope.AAD", () => {
    assert.equal(
      secretSeal.buildScopeAAD({
        scope: { level: "project", project: "billing" },
        key: "STRIPE_KEY",
      }),
      "v1/default/project/billing/STRIPE_KEY",
    );
    assert.equal(
      secretSeal.buildScopeAAD({
        scope: { level: "environment", project: "billing", env: "prod" },
        key: "STRIPE_KEY",
      }),
      "v1/default/env/billing/prod/STRIPE_KEY",
    );
    assert.equal(
      secretSeal.buildScopeAAD({
        scope: {
          level: "instance",
          project: "billing",
          env: "prod",
          instance: "api",
        },
        key: "WORKER_KEY",
      }),
      "v1/default/instance/billing/prod/api/WORKER_KEY",
    );
    assert.equal(
      secretSeal.buildScopeAAD({
        scope: { level: "store", store: "payments-shared" },
        key: "SENTRY_DSN",
      }),
      "v1/store/payments-shared/SENTRY_DSN",
    );
  });

  it("seals values decryptable by standard ECDH P-256 + HKDF-SHA256 + AES-256-GCM", async () => {
    const recipient = createECDH("prime256v1");
    recipient.generateKeys();
    const recipientPubRaw = recipient.getPublicKey();

    const scope = {
      level: "environment" as const,
      project: "billing",
      env: "prod",
    };
    const sealed = await secretSeal.sealValue({
      publicKey: {
        keyId: "k1",
        algorithm: secretSeal.ALGORITHM_P256_AES_GCM,
        publicKey: recipientPubRaw.toString("base64"),
      },
      scope,
      key: "STRIPE_SECRET_KEY",
      value: "sk_live_roundtrip_123",
    });

    const parts = sealed.split(":");
    assert.equal(parts.length, 5);
    assert.equal(parts[0], "v1");
    assert.equal(parts[1], "k1");

    const ephPub = Buffer.from(parts[2] ?? "", "base64");
    const nonce = Buffer.from(parts[3] ?? "", "base64");
    const ctWithTag = Buffer.from(parts[4] ?? "", "base64");
    assert.equal(ephPub.length, 65);
    assert.equal(nonce.length, 12);

    const shared = recipient.computeSecret(ephPub);
    const salt = Buffer.concat([ephPub, recipientPubRaw]);
    const aesKey = Buffer.from(
      hkdfSync("sha256", shared, salt, Buffer.from("moonrake-seal-v1"), 32),
    );

    const ct = ctWithTag.subarray(0, ctWithTag.length - 16);
    const tag = ctWithTag.subarray(ctWithTag.length - 16);
    const decipher = createDecipheriv("aes-256-gcm", aesKey, nonce);
    decipher.setAAD(
      Buffer.from(
        secretSeal.buildScopeAAD({ scope, key: "STRIPE_SECRET_KEY" }),
      ),
    );
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ct), decipher.final()]);
    assert.equal(plain.toString("utf8"), "sk_live_roundtrip_123");

    // Wrong AAD must fail GCM auth.
    const badDecipher = createDecipheriv("aes-256-gcm", aesKey, nonce);
    badDecipher.setAAD(
      Buffer.from("v1/default/env/other-project/prod/STRIPE_SECRET_KEY"),
    );
    badDecipher.setAuthTag(tag);
    assert.throws(() => {
      badDecipher.update(ct);
      badDecipher.final();
    });
  });
});
