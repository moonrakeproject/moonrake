import assert from "node:assert/strict";
import type { SpawnOptions } from "node:child_process";
import { describe, it } from "node:test";
import { type BrowserOpenChildProcess, browserOpen } from "./cli.ts";

interface RecordedSpawnCall {
  command: string;
  args: readonly string[];
  options: SpawnOptions;
  errorHandlers: Array<(err: Error) => void>;
  unrefCount: number;
}

function createFakeSpawn(): {
  calls: RecordedSpawnCall[];
  spawnFn: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => BrowserOpenChildProcess;
} {
  const calls: RecordedSpawnCall[] = [];
  const spawnFn = (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ): BrowserOpenChildProcess => {
    const record: RecordedSpawnCall = {
      command,
      args,
      options,
      errorHandlers: [],
      unrefCount: 0,
    };
    calls.push(record);
    return {
      on(_event: "error", listener: (err: Error) => void) {
        record.errorHandlers.push(listener);
        return this;
      },
      unref() {
        record.unrefCount += 1;
      },
    };
  };
  return { calls, spawnFn };
}

describe("browserOpen", () => {
  it("uses rundll32.exe with windowsHide on win32 and preserves ampersand query params", () => {
    const authUrl = "https://example.com/auth?a=1&state=xyz&challenge=abc";
    const spec = browserOpen.buildCommand({
      url: authUrl,
      platform: "win32",
    });

    assert.deepEqual(spec, {
      command: "rundll32.exe",
      args: ["url.dll,FileProtocolHandler", authUrl],
      options: {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    });
    assert.notEqual(spec?.command, "cmd");
    assert.equal(spec?.options.shell, undefined);
  });

  it("spawns rundll32.exe directly on win32 for URLs with shell metacharacters", () => {
    const url = "http://127.0.0.1:8080/start?port=51234&state=a&calc.exe";
    const { calls, spawnFn } = createFakeSpawn();

    const opened = browserOpen.open({
      url,
      platform: "win32",
      spawnFn,
    });

    assert.equal(opened, true);
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.ok(call);
    assert.equal(call.command, "rundll32.exe");
    assert.deepEqual(call.args, ["url.dll,FileProtocolHandler", url]);
    assert.deepEqual(call.options, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    assert.equal(call.errorHandlers.length, 1);
    assert.doesNotThrow(() => {
      call.errorHandlers[0]?.(new Error("spawn ENOENT"));
    });
    assert.equal(call.unrefCount, 1);
  });

  it("uses open on darwin and xdg-open on linux", () => {
    const url = "https://example.com/auth?a=1&state=xyz&challenge=abc";

    const darwinSpec = browserOpen.buildCommand({
      url,
      platform: "darwin",
    });
    assert.deepEqual(darwinSpec, {
      command: "open",
      args: [url],
      options: {
        detached: true,
        stdio: "ignore",
      },
    });

    const linuxSpec = browserOpen.buildCommand({
      url,
      platform: "linux",
    });
    assert.deepEqual(linuxSpec, {
      command: "xdg-open",
      args: [url],
      options: {
        detached: true,
        stdio: "ignore",
      },
    });
  });

  it("normalizes uppercase http and https URLs via URL parser", () => {
    const spec = browserOpen.buildCommand({
      url: "HTTPS://EXAMPLE.COM/auth?state=1&challenge=2",
      platform: "win32",
    });

    assert.deepEqual(spec, {
      command: "rundll32.exe",
      args: [
        "url.dll,FileProtocolHandler",
        "https://example.com/auth?state=1&challenge=2",
      ],
      options: {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      },
    });
  });

  it("rejects non-http(s) schemes and malformed URLs without spawning", () => {
    const rejectedUrls = [
      "javascript:alert(1)",
      "file:///C:/Windows/System32/calc.exe",
      "cmd:/c calc.exe",
      "ms-msdt:/id PCWDiagnostic",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "",
      "not-a-url",
      "://missing-scheme",
      "http://",
    ];

    const platforms: readonly NodeJS.Platform[] = ["win32", "darwin", "linux"];

    for (const platform of platforms) {
      for (const url of rejectedUrls) {
        assert.equal(
          browserOpen.buildCommand({ url, platform }),
          undefined,
          `expected buildCommand to reject "${url}" on ${platform}`,
        );

        const { calls, spawnFn } = createFakeSpawn();
        const opened = browserOpen.open({ url, platform, spawnFn });
        assert.equal(
          opened,
          false,
          `expected open to return false for "${url}" on ${platform}`,
        );
        assert.equal(
          calls.length,
          0,
          `expected no spawn for "${url}" on ${platform}`,
        );
      }
    }
  });
});
