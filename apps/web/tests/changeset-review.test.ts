import assert from "node:assert/strict";
import test from "node:test";
import {
  changesetReview,
  type ReviewItem,
} from "../src/components/changeset/review-model.ts";

function makeItem(
  partial: Partial<ReviewItem> & Pick<ReviewItem, "key" | "change" | "rows">,
): ReviewItem {
  return {
    counts: changesetReview.countDiffRows(partial.rows),
    ...partial,
  };
}

test("classifyDiffRow distinguishes added, removed, and modified rows", () => {
  assert.equal(
    changesetReview.classifyDiffRow({ field: "NEW_VAR", after: "true" }),
    "added",
  );
  assert.equal(
    changesetReview.classifyDiffRow({
      field: "OLD_VAR",
      before: "1200",
      after: "(removed)",
    }),
    "removed",
  );
  assert.equal(
    changesetReview.classifyDiffRow({
      field: "secret",
      before: "keys: A, B",
      after: "(deleted)",
    }),
    "removed",
  );
  assert.equal(
    changesetReview.classifyDiffRow({
      field: "API_URL",
      before: "https://old.example.com",
      after: "https://new.example.com",
    }),
    "modified",
  );
  assert.equal(
    changesetReview.classifyDiffRow({
      field: "STRIPE_SECRET_KEY",
      before: "••••••••",
      after: "••••••••",
      masked: true,
    }),
    "modified",
  );
});

test("summarizeItems tallies counts by operation, kind, and total diff rows", () => {
  const items: ReviewItem[] = [
    makeItem({
      key: "component:api",
      change: { kind: "component", name: "api", operation: "create" },
      rows: [
        { field: "image", after: "ghcr.io/org/api:1.0" },
        { field: "port", after: "8080" },
      ],
    }),
    makeItem({
      key: "environment:production",
      change: { kind: "environment", name: "production", operation: "update" },
      rows: [
        { field: "LOG_LEVEL", before: "info", after: "warn" },
        { field: "OLD_FLAG", before: "1", after: "(removed)" },
      ],
    }),
    makeItem({
      key: "secret:smtp-relay",
      change: { kind: "secret", name: "smtp-relay", operation: "delete" },
      rows: [{ field: "secret", before: "keys: PASS", after: "(deleted)" }],
    }),
  ];

  const summary = changesetReview.summarizeItems(items);
  assert.deepEqual(summary, {
    total: 3,
    byOp: { create: 1, update: 1, delete: 1 },
    byKind: {
      component: 1,
      instance: 0,
      environment: 1,
      secret: 1,
      instanceSecret: 0,
    },
    totalRows: 5,
  });
});

test("filterItems filters by kind and matches headers or specific diff rows without leaking masked values", () => {
  const items: ReviewItem[] = [
    makeItem({
      key: "environment:production",
      change: {
        kind: "environment",
        name: "production",
        operation: "update",
        actor: "alice",
      },
      rows: [
        { field: "API_BASE_URL", before: "old", after: "https://v2.test" },
        { field: "FEATURE_FLAG", after: "true" },
      ],
    }),
    makeItem({
      key: "secret:stripe-api",
      change: {
        kind: "secret",
        name: "stripe-api",
        operation: "update",
        actor: "bob",
      },
      rows: [
        {
          field: "STRIPE_KEY",
          after: "••••••••",
          masked: true,
        },
      ],
    }),
  ];

  // Kind filter
  const onlySecrets = changesetReview.filterItems({
    items,
    kind: "secret",
    query: "",
  });
  assert.deepEqual(
    onlySecrets.map((i) => i.key),
    ["secret:stripe-api"],
  );

  // Field-level query narrows rows inside the matching item
  const fieldMatch = changesetReview.filterItems({
    items,
    kind: "all",
    query: "FEATURE_FLAG",
  });
  assert.equal(fieldMatch.length, 1);
  assert.deepEqual(
    fieldMatch[0]?.rows.map((r) => r.field),
    ["FEATURE_FLAG"],
  );

  // Header match preserves all rows of the item
  const headerMatch = changesetReview.filterItems({
    items,
    kind: "all",
    query: "alice",
  });
  assert.equal(headerMatch.length, 1);
  assert.equal(headerMatch[0]?.rows.length, 2);

  // Masked placeholder dots are not matched via after
  const maskedMatch = changesetReview.filterItems({
    items,
    kind: "all",
    query: "••••",
  });
  assert.equal(maskedMatch.length, 0);
});
