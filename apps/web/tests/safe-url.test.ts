import assert from "node:assert/strict";
import test from "node:test";
import { externalUrl } from "../src/lib/safe-url.ts";

test("externalUrl.parse accepts valid http and https URLs", () => {
  assert.equal(
    externalUrl.parse("https://app.example.com"),
    "https://app.example.com/",
  );
  assert.equal(
    externalUrl.parse("http://localhost:8080/health?ok=1#top"),
    "http://localhost:8080/health?ok=1#top",
  );
  assert.equal(
    externalUrl.parse("https://github.com/moonrake/moonrake/commit/abc1234"),
    "https://github.com/moonrake/moonrake/commit/abc1234",
  );
  assert.equal(
    externalUrl.parse("HTTPS://App.Example.com/Path"),
    "https://app.example.com/Path",
  );
  assert.equal(
    externalUrl.parse("  https://app.example.com/trimmed  "),
    "https://app.example.com/trimmed",
  );
});

test("externalUrl.parse rejects dangerous and non-http(s) schemes", () => {
  assert.equal(externalUrl.parse("javascript:alert(1)"), null);
  assert.equal(externalUrl.parse("JAVASCRIPT:alert(1)"), null);
  assert.equal(externalUrl.parse("  javascript:alert(1)"), null);
  assert.equal(externalUrl.parse("java\tscript:alert(1)"), null);
  assert.equal(
    externalUrl.parse("data:text/html,<script>alert(1)</script>"),
    null,
  );
  assert.equal(externalUrl.parse("vbscript:msgbox(1)"), null);
  assert.equal(externalUrl.parse("file:///etc/passwd"), null);
  assert.equal(externalUrl.parse("ftp://files.example.com/archive.tar"), null);
  assert.equal(externalUrl.parse("mailto:admin@example.com"), null);
  assert.equal(externalUrl.parse("blob:https://example.com/1234"), null);
});

test("externalUrl.parse rejects relative, protocol-relative, and authority-less URLs", () => {
  assert.equal(externalUrl.parse("//evil.com"), null);
  assert.equal(externalUrl.parse("//evil.com/path"), null);
  assert.equal(externalUrl.parse("/relative/path"), null);
  assert.equal(externalUrl.parse("relative/path"), null);
  assert.equal(externalUrl.parse("example.com"), null);
  assert.equal(externalUrl.parse("http:example.com"), null);
  assert.equal(externalUrl.parse("https:example.com"), null);
  assert.equal(externalUrl.parse("https:///evil.com"), null);
  assert.equal(externalUrl.parse("https://\\evil.com"), null);
});

test("externalUrl.parse rejects empty, null, undefined, whitespace, control chars, and malformed URLs", () => {
  assert.equal(externalUrl.parse(null), null);
  assert.equal(externalUrl.parse(undefined), null);
  assert.equal(externalUrl.parse(""), null);
  assert.equal(externalUrl.parse("   "), null);
  assert.equal(externalUrl.parse("\t\n\r"), null);
  assert.equal(externalUrl.parse("\nhttps://example.com"), null);
  assert.equal(externalUrl.parse("https://example.com/\r\nfoo"), null);
  assert.equal(externalUrl.parse("https://example.com/\x00foo"), null);
  assert.equal(externalUrl.parse("https://example.com/\x7ffoo"), null);
  assert.equal(externalUrl.parse("http://"), null);
  assert.equal(externalUrl.parse("https://"), null);
  assert.equal(externalUrl.parse("https://:8080"), null);
  assert.equal(externalUrl.parse("https://[invalid"), null);
});

test("externalUrl.format returns safe href and scheme-less host display", () => {
  assert.deepEqual(externalUrl.format("https://app.example.com"), {
    href: "https://app.example.com/",
    host: "app.example.com",
  });
  assert.deepEqual(externalUrl.format("http://localhost:3000/api"), {
    href: "http://localhost:3000/api",
    host: "localhost:3000/api",
  });
  assert.deepEqual(externalUrl.format("  HTTPS://App.Example.com/v1  "), {
    href: "https://app.example.com/v1",
    host: "App.Example.com/v1",
  });
});

test("externalUrl.format returns null for unsafe or invalid values", () => {
  assert.equal(externalUrl.format("javascript:alert(1)"), null);
  assert.equal(externalUrl.format("data:text/html,hi"), null);
  assert.equal(externalUrl.format("vbscript:msgbox(1)"), null);
  assert.equal(externalUrl.format("file:///etc/passwd"), null);
  assert.equal(externalUrl.format("//evil.com"), null);
  assert.equal(externalUrl.format("   "), null);
  assert.equal(externalUrl.format(""), null);
  assert.equal(externalUrl.format(null), null);
  assert.equal(externalUrl.format(undefined), null);
});
