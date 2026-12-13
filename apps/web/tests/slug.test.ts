import assert from "node:assert/strict";
import test from "node:test";
import { slug } from "../src/lib/slug.ts";

test("slug.derive normalizes display names into valid DNS-1035 slugs", () => {
  assert.equal(slug.derive({ name: "My Project" }), "my-project");
  assert.equal(slug.derive({ name: "Café API v2!" }), "cafe-api-v2");
  assert.equal(slug.derive({ name: "123 Primary DB" }), "primary-db");
  assert.equal(slug.derive({ name: "  ---Hello___World---  " }), "hello-world");
  assert.equal(slug.derive({ name: "🚀" }), "");
});

test("slug.derive trims trailing hyphens after applying maxLength", () => {
  const derived = slug.derive({
    name: `${"a".repeat(60)} b`,
    kind: "project",
  });
  assert.equal(derived.length, 60);
  assert.equal(derived.endsWith("-"), false);
});

test("slug.validate enforces format, reserved project names, namespace budget, and conflicts", () => {
  assert.equal(slug.validate({ value: "" }), "Slug is required");
  assert.match(slug.validate({ value: "1abc" }) ?? "", /lowercase letter/);
  assert.match(slug.validate({ value: "abc-" }) ?? "", /end with/);

  assert.match(
    slug.validate({ value: "kube-system", kind: "project" }) ?? "",
    /reserved/,
  );
  assert.match(
    slug.validate({ value: "moonrake", kind: "project" }) ?? "",
    /reserved/,
  );
  assert.equal(slug.validate({ value: "moonrake", kind: "component" }), null);

  assert.match(
    slug.validate({
      value: "a".repeat(15),
      kind: "environment",
      projectSlug: "p".repeat(50),
    }) ?? "",
    /At most 12 characters/,
  );

  assert.match(
    slug.validate({
      value: "postgres",
      kind: "component",
      existing: ["api", "Postgres"],
    }) ?? "",
    /already in use/,
  );

  assert.equal(
    slug.validate({
      value: "postgres-read",
      kind: "component",
      existing: ["api", "postgres"],
    }),
    null,
  );
});

test("slug.isConflictError detects 409 status or CONFLICT code", () => {
  assert.equal(slug.isConflictError({ status: 409 }), true);
  assert.equal(slug.isConflictError({ code: "CONFLICT" }), true);
  assert.equal(slug.isConflictError({ status: 400, code: "BAD_REQUEST" }), false);
  assert.equal(slug.isConflictError(new Error("boom")), false);
  assert.equal(slug.isConflictError(null), false);
});
