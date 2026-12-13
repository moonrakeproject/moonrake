import assert from "node:assert/strict";
import test from "node:test";
import {
  notifyUnauthorized,
  requestJSON,
  requestVoid,
  setUnauthorizedHandler,
} from "../src/lib/api/client.ts";
import { ApiError } from "../src/lib/api/errors.ts";

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function mockFetch(t: test.TestContext, impl: typeof globalThis.fetch): void {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = originalFetch;
    setUnauthorizedHandler(undefined);
  });
}

test("401 outside /auth invokes the registered unauthorized handler and throws ApiError", async (t) => {
  mockFetch(t, async () =>
    jsonResponse({ code: "UNAUTHORIZED", message: "session expired" }, 401),
  );

  let calls = 0;
  setUnauthorizedHandler(() => {
    calls += 1;
  });

  await assert.rejects(
    () => requestJSON("/projects"),
    (err: unknown) => {
      assert.ok(err instanceof ApiError);
      assert.equal(err.status, 401);
      assert.equal(err.code, "UNAUTHORIZED");
      return true;
    },
  );
  assert.equal(calls, 1);
});

test("401 under /auth/ does not invoke the unauthorized handler", async (t) => {
  mockFetch(t, async () =>
    jsonResponse({ code: "UNAUTHORIZED", message: "not signed in" }, 401),
  );

  let calls = 0;
  setUnauthorizedHandler(() => {
    calls += 1;
  });

  await assert.rejects(() => requestJSON("/auth/me"), ApiError);
  await assert.rejects(() => requestJSON("/auth/providers"), ApiError);
  assert.equal(calls, 0);
});

test("setUnauthorizedHandler(undefined) unregisters the callback for subsequent 401s", async (t) => {
  mockFetch(t, async () =>
    jsonResponse({ code: "UNAUTHORIZED", message: "session expired" }, 401),
  );

  let calls = 0;
  setUnauthorizedHandler(() => {
    calls += 1;
  });

  notifyUnauthorized();
  assert.equal(calls, 1);

  setUnauthorizedHandler(undefined);

  notifyUnauthorized();
  await assert.rejects(() => requestJSON("/projects"), ApiError);
  await assert.rejects(() => requestVoid("/plugins"), ApiError);
  assert.equal(calls, 1);
});

test("returned cleanup function unregisters its handler without clobbering a newer handler", async (t) => {
  mockFetch(t, async () =>
    jsonResponse({ code: "UNAUTHORIZED", message: "session expired" }, 401),
  );

  let firstCalls = 0;
  let secondCalls = 0;

  const unregisterFirst = setUnauthorizedHandler(() => {
    firstCalls += 1;
  });

  // Cleanup clears the active handler when no replacement was registered.
  unregisterFirst();
  await assert.rejects(() => requestJSON("/projects"), ApiError);
  assert.equal(firstCalls, 0);

  // Overlapping registration: stale cleanup from an earlier mount must not clear the newer handler.
  const unregisterOld = setUnauthorizedHandler(() => {
    firstCalls += 1;
  });
  const unregisterNew = setUnauthorizedHandler(() => {
    secondCalls += 1;
  });

  unregisterOld();
  await assert.rejects(() => requestJSON("/projects"), ApiError);
  assert.equal(firstCalls, 0);
  assert.equal(secondCalls, 1);

  // Active cleanup clears the newer handler.
  unregisterNew();
  await assert.rejects(() => requestJSON("/projects"), ApiError);
  assert.equal(secondCalls, 1);
});

test("self-unregistering handler handles concurrent in-flight 401 responses only once", async (t) => {
  const resolvers: Array<() => void> = [];
  mockFetch(
    t,
    () =>
      new Promise<Response>((resolve) => {
        resolvers.push(() => {
          resolve(
            jsonResponse(
              { code: "UNAUTHORIZED", message: "session expired" },
              401,
            ),
          );
        });
      }),
  );

  let calls = 0;
  const unregister = setUnauthorizedHandler(() => {
    unregister();
    calls += 1;
  });

  const first = requestJSON("/projects");
  const second = requestJSON("/plugins");
  const third = requestVoid("/registries");

  assert.equal(resolvers.length, 3);
  for (const resolve of resolvers) {
    resolve();
  }

  const results = await Promise.allSettled([first, second, third]);
  for (const result of results) {
    assert.equal(result.status, "rejected");
  }
  assert.equal(calls, 1);
});
