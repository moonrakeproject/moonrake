import assert from "node:assert/strict";
import test from "node:test";
import { timeAgo } from "../src/components/component/drawer/time.ts";

const FIXED_NOW = Date.parse("2026-06-15T12:00:00.000Z");

function isoOffset(offsetMs: number): string {
  return new Date(FIXED_NOW - offsetMs).toISOString();
}

test("timeAgo returns empty string for invalid or empty timestamps", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(""), "");
  assert.equal(timeAgo("not-a-timestamp"), "");
});

test("timeAgo returns 'just now' for timestamps under 60 seconds ago", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(isoOffset(0)), "just now");
  assert.equal(timeAgo(isoOffset(1_000)), "just now");
  assert.equal(timeAgo(isoOffset(59_999)), "just now");
});

test("timeAgo clamps future timestamps to 0s and returns 'just now'", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(isoOffset(-60_000)), "just now");
  assert.equal(timeAgo(isoOffset(-86_400_000)), "just now");
});

test("timeAgo formats minutes between 1m and 59m", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(isoOffset(60_000)), "1m ago");
  assert.equal(timeAgo(isoOffset(5 * 60_000 + 45_000)), "5m ago");
  assert.equal(timeAgo(isoOffset(59 * 60_000 + 59_000)), "59m ago");
});

test("timeAgo formats hours between 1h and 23h", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(isoOffset(60 * 60_000)), "1h ago");
  assert.equal(timeAgo(isoOffset(12 * 60 * 60_000 + 30 * 60_000)), "12h ago");
  assert.equal(timeAgo(isoOffset(23 * 60 * 60_000 + 59 * 60_000)), "23h ago");
});

test("timeAgo formats days for 24h and older", (t) => {
  t.mock.method(Date, "now", () => FIXED_NOW);

  assert.equal(timeAgo(isoOffset(24 * 60 * 60_000)), "1d ago");
  assert.equal(timeAgo(isoOffset(7 * 24 * 60 * 60_000)), "7d ago");
  assert.equal(timeAgo(isoOffset(365 * 24 * 60 * 60_000)), "365d ago");
});
