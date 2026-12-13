import assert from "node:assert/strict";
import test from "node:test";
import { extensionHelpers } from "../src/extensions/helpers.ts";
import type { MoonrakeExtension } from "../src/extensions/types.ts";

test("collectRoutes returns empty list when no extensions are provided", () => {
  assert.deepEqual(extensionHelpers.collectRoutes([]), []);
});

test("collectRoutes flattens routes across extensions in order", () => {
  const extensions: readonly MoonrakeExtension[] = [
    {
      id: "approvals",
      routes: [{ path: "/admin/approvals", element: null }],
    },
    {
      id: "audit",
      routes: [{ path: "/admin/audit", element: null, container: "wide" }],
    },
  ];
  const routes = extensionHelpers.collectRoutes(extensions);
  assert.equal(routes.length, 2);
  assert.equal(routes[0]?.path, "/admin/approvals");
  assert.equal(routes[1]?.path, "/admin/audit");
  assert.equal(routes[1]?.container, "wide");
});

test("collectSidebarItems filters by section and passes features context", () => {
  const extensions: readonly MoonrakeExtension[] = [
    {
      id: "ee",
      sidebarItems: ({ features }) => [
        ...(features["audit"]
          ? [
              {
                id: "audit",
                section: "manage",
                title: "Audit Log",
                url: "/admin/audit",
                icon: null,
              },
            ]
          : []),
        {
          id: "approvals",
          section: "project",
          title: "Approvals",
          url: "/projects/demo/approvals",
          icon: null,
        },
      ],
    },
  ];

  const baseCtx = {
    pathname: "/projects",
    canGlobal: () => true,
    features: { audit: true },
  };

  const manage = extensionHelpers.collectSidebarItems(
    extensions,
    "manage",
    baseCtx,
  );
  assert.equal(manage.length, 1);
  assert.equal(manage[0]?.title, "Audit Log");

  const manageDisabled = extensionHelpers.collectSidebarItems(
    extensions,
    "manage",
    { ...baseCtx, features: {} },
  );
  assert.equal(manageDisabled.length, 0);

  const projectItems = extensionHelpers.collectSidebarItems(
    extensions,
    "project",
    baseCtx,
  );
  assert.equal(projectItems.length, 1);
  assert.equal(projectItems[0]?.title, "Approvals");
});
