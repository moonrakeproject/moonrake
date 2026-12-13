import assert from "node:assert/strict";
import test from "node:test";
import { safeRedirect } from "../src/lib/safe-redirect.ts";

test("safeRedirect preserves valid relative paths with query and hash", () => {
  assert.equal(safeRedirect("/"), "/");
  assert.equal(safeRedirect("/projects/my-app"), "/projects/my-app");
  assert.equal(
    safeRedirect("/projects/my-app?env=prod&tab=logs#section"),
    "/projects/my-app?env=prod&tab=logs#section",
  );
  assert.equal(
    safeRedirect("/projects/my-app/env/../prod"),
    "/projects/my-app/prod",
  );
});

test("safeRedirect rejects null, empty, and non-root-relative values", () => {
  assert.equal(safeRedirect(null), "/");
  assert.equal(safeRedirect(""), "/");
  assert.equal(safeRedirect("projects/my-app"), "/");
  assert.equal(safeRedirect(" /projects"), "/");
});

test("safeRedirect rejects protocol-relative, backslash, and dot-segment open redirects", () => {
  assert.equal(safeRedirect("//evil.com"), "/");
  assert.equal(safeRedirect("//evil.com/path"), "/");
  assert.equal(safeRedirect("/\\evil.com"), "/");
  assert.equal(safeRedirect("/\\evil.com/path"), "/");
  assert.equal(safeRedirect("/.//evil.com"), "/");
  assert.equal(safeRedirect("/..//evil.com"), "/");
  assert.equal(safeRedirect("/a/..//evil.com"), "/");
});

test("safeRedirect rejects ASCII tab, newline, carriage return, and other control characters", () => {
  assert.equal(safeRedirect("/\t/evil.com"), "/");
  assert.equal(safeRedirect("/\n/evil.com"), "/");
  assert.equal(safeRedirect("/\r/evil.com"), "/");
  assert.equal(safeRedirect("/\t\\evil.com"), "/");
  assert.equal(safeRedirect("/\x00/foo"), "/");
  assert.equal(safeRedirect("/foo\nbar"), "/");
  assert.equal(safeRedirect("/foo\r\nbar"), "/");
  assert.equal(safeRedirect("/foo\x1fbar"), "/");
  assert.equal(safeRedirect("/foo\x7fbar"), "/");
});

test("safeRedirect rejects external schemes and URLs", () => {
  assert.equal(safeRedirect("https://evil.com"), "/");
  assert.equal(safeRedirect("http://moonrake.local/projects"), "/");
  assert.equal(safeRedirect("javascript:alert(1)"), "/");
  assert.equal(safeRedirect("data:text/html,<script>alert(1)</script>"), "/");
});
