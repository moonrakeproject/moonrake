import assert from "node:assert/strict";
import test from "node:test";
import { variablesEnv } from "../src/pages/projects/variables/env-format.ts";

test("mergeUnifiedVariables merges project and environment rows and tracks overrides", () => {
  const rows = variablesEnv.mergeUnifiedVariables({
    projectVars: [
      { name: "LOG_LEVEL", value: "info" },
      { name: "APP_NAME", value: "moonrake" },
    ],
    envVarRows: [
      {
        envVar: { name: "LOG_LEVEL", value: "debug" },
        stagedState: "modified",
      },
      {
        envVar: { name: "API_URL", value: "https://staging.example.com" },
        stagedState: "added",
      },
    ],
  });

  assert.deepEqual(rows, [
    {
      name: "API_URL",
      value: "https://staging.example.com",
      scope: "environment",
      stagedState: "added",
      overridesProject: false,
      projectValue: undefined,
    },
    {
      name: "APP_NAME",
      value: "moonrake",
      scope: "project",
      overridesProject: false,
    },
    {
      name: "LOG_LEVEL",
      value: "debug",
      scope: "environment",
      stagedState: "modified",
      overridesProject: true,
      projectValue: "info",
    },
  ]);
});

test("parseDotEnv handles comments, blank lines, export prefix, quotes, escapes, and duplicates", () => {
  const raw = [
    "# Database configuration",
    "",
    "export DATABASE_HOST=localhost",
    'WITH_QUOTES="say \\"hi\\" \\\\ bye"',
    'MULTILINE="line1\\nline2"',
    "SINGLE_QUOTED='keeps \\n literal'",
    "DATABASE_HOST=db.internal",
    "WITH_EQUALS=a=b=c",
    "MALFORMED_LINE_WITHOUT_EQUALS",
    "  TRIMMED_KEY = value  ",
  ].join("\n");

  const parsed = variablesEnv.parseDotEnv(raw);

  assert.deepEqual(parsed, [
    { name: "DATABASE_HOST", value: "db.internal" },
    { name: "WITH_QUOTES", value: 'say "hi" \\ bye' },
    { name: "MULTILINE", value: "line1\nline2" },
    { name: "SINGLE_QUOTED", value: "keeps \\n literal" },
    { name: "WITH_EQUALS", value: "a=b=c" },
    { name: "TRIMMED_KEY", value: "value" },
  ]);
});

test("upsertEnvVars updates existing keys in place and appends new keys", () => {
  const result = variablesEnv.upsertEnvVars({
    current: [
      { name: "A", value: "1" },
      { name: "B", value: "2" },
    ],
    incoming: [
      { name: "B", value: "20" },
      { name: "C", value: "30" },
      { name: "  ", value: "ignored" },
    ],
  });

  assert.deepEqual(result, [
    { name: "A", value: "1" },
    { name: "B", value: "20" },
    { name: "C", value: "30" },
  ]);
});

test("orderWithRecent keeps base items in order and appends session-added items at the bottom in insertion order", () => {
  const items = [
    { id: "AAA_NEW" },
    { id: "API_URL" },
    { id: "BBB_NEW" },
    { id: "LOG_LEVEL" },
  ];

  const ordered = variablesEnv.orderWithRecent({
    items,
    recentKeys: ["BBB_NEW", "AAA_NEW"],
    getKey: (item) => item.id,
  });

  assert.deepEqual(
    ordered.map((item) => item.id),
    ["API_URL", "LOG_LEVEL", "BBB_NEW", "AAA_NEW"],
  );
});

test("mergeUnifiedSecrets merges project and environment secrets and flags overrides", () => {
  const rows = variablesEnv.mergeUnifiedSecrets({
    projectSecrets: [
      { key: "STRIPE_KEY", scope: "project" },
      { key: "SENTRY_DSN", scope: "project" },
    ],
    envSecretRows: [
      {
        secretKey: { key: "STRIPE_KEY", scope: "environment" },
        stagedOp: "update",
      },
      {
        secretKey: { key: "WEBHOOK_SECRET", scope: "environment" },
        stagedOp: "create",
      },
    ],
  });

  assert.deepEqual(rows, [
    {
      key: "SENTRY_DSN",
      scope: "project",
      overridesProject: false,
      overridesStore: undefined,
      updatedAt: undefined,
    },
    {
      key: "STRIPE_KEY",
      scope: "environment",
      stagedOp: "update",
      overridesProject: true,
      overridesStore: undefined,
      updatedAt: undefined,
    },
    {
      key: "WEBHOOK_SECRET",
      scope: "environment",
      stagedOp: "create",
      overridesProject: false,
      overridesStore: undefined,
      updatedAt: undefined,
    },
  ]);
});

test("mergeUnifiedSecrets includes shared stores, flags overridesStore and ambiguousStores", () => {
  const rows = variablesEnv.mergeUnifiedSecrets({
    projectSecrets: [{ key: "SENTRY_DSN", scope: "project" }],
    envSecretRows: [
      {
        secretKey: { key: "STRIPE_KEY", scope: "environment" },
      },
    ],
    sharedSecrets: [
      { key: "STRIPE_KEY", store: "payments", storeDisplayName: "Payments" },
      { key: "SENTRY_DSN", store: "platform" },
      { key: "SHARED_ONLY", store: "platform", storeDisplayName: "Platform" },
      { key: "DUPE_KEY", store: "payments" },
      { key: "DUPE_KEY", store: "platform" },
    ],
  });

  assert.deepEqual(rows, [
    {
      key: "DUPE_KEY",
      scope: "store",
      store: "payments",
      storeDisplayName: undefined,
      overridesProject: false,
      ambiguousStores: ["payments", "platform"],
      updatedAt: undefined,
    },
    {
      key: "SENTRY_DSN",
      scope: "project",
      overridesProject: false,
      overridesStore: "platform",
      updatedAt: undefined,
    },
    {
      key: "SHARED_ONLY",
      scope: "store",
      store: "platform",
      storeDisplayName: "Platform",
      overridesProject: false,
      ambiguousStores: undefined,
      updatedAt: undefined,
    },
    {
      key: "STRIPE_KEY",
      scope: "environment",
      stagedOp: undefined,
      overridesProject: false,
      overridesStore: "payments",
      updatedAt: undefined,
    },
  ]);
});
