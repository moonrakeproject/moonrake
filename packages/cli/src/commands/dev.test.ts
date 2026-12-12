import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { describe, it } from "node:test";
import { runCli } from "../cli.ts";
import type { BuiltPluginManifest } from "../plugin_loader.ts";
import {
  createCapturedRuntime,
  createTempConfigDir,
  startMockServer,
} from "../test_helpers.ts";
import { isRecord } from "../types.ts";
import { devCommand } from "./dev.ts";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  if (payload.length < 126) {
    const header = Buffer.alloc(2);
    header[0] = 0x81; // FIN + text opcode
    header[1] = payload.length;
    return Buffer.concat([header, payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function encodeWsCloseFrame(code?: number, reason?: string): Buffer {
  if (code === undefined) {
    return Buffer.from([0x88, 0x00]);
  }
  const reasonBytes = Buffer.from(reason ?? "", "utf8");
  const payload = Buffer.alloc(2 + reasonBytes.length);
  payload.writeUInt16BE(code, 0);
  reasonBytes.copy(payload, 2);
  const header = Buffer.from([0x88, payload.length]);
  return Buffer.concat([header, payload]);
}

interface DecodedWsFrame {
  opcode: number;
  payload: Buffer;
  consumed: number;
}

function tryDecodeClientFrame(buf: Buffer): DecodedWsFrame | undefined {
  if (buf.length < 2) return undefined;
  const first = buf[0] ?? 0;
  const second = buf[1] ?? 0;
  const opcode = first & 0x0f;
  const masked = (second & 0x80) !== 0;
  let len = second & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }

  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) {
    return undefined;
  }

  const payload = Buffer.alloc(len);
  if (masked) {
    const maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
    for (let i = 0; i < len; i++) {
      payload[i] = (buf[offset + i] ?? 0) ^ (maskKey[i % 4] ?? 0);
    }
  } else {
    buf.copy(payload, 0, offset, offset + len);
  }

  return {
    opcode,
    payload,
    consumed: offset + len,
  };
}

interface MockTunnelServerHandle {
  url: string;
  getUpgradeRequest: () => IncomingMessage | undefined;
  sendJson: (payload: Record<string, unknown>) => void;
  nextMessage: () => Promise<Record<string, unknown>>;
  close: () => Promise<void>;
}

async function startMockTunnelServer(options?: {
  onRegister?: (msg: Record<string, unknown>, socket: Duplex) => void;
}): Promise<MockTunnelServerHandle> {
  let upgradeReq: IncomingMessage | undefined;
  let activeSocket: Duplex | undefined;
  const messageQueue: Record<string, unknown>[] = [];
  const waiters: Array<(msg: Record<string, unknown>) => void> = [];

  const pushMessage = (msg: Record<string, unknown>): void => {
    const waiter = waiters.shift();
    if (waiter) {
      waiter(msg);
    } else {
      messageQueue.push(msg);
    }
  };

  const server: Server = createServer((_req, res) => {
    res.statusCode = 426;
    res.end("Upgrade Required");
  });

  server.on("upgrade", (req, socket) => {
    upgradeReq = req;
    activeSocket = socket;
    const key = req.headers["sec-websocket-key"] ?? "";
    const accept = createHash("sha1")
      .update(`${key}${WS_GUID}`)
      .digest("base64");

    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    let buffer: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (true) {
        const frame = tryDecodeClientFrame(buffer);
        if (!frame) break;
        buffer = buffer.subarray(frame.consumed);
        if (frame.opcode === 0x08) {
          // Close frame
          if (!socket.writableEnded && !socket.destroyed) {
            socket.write(encodeWsCloseFrame());
            socket.end();
          }
          return;
        }
        if (frame.opcode === 0x01) {
          const parsed: unknown = JSON.parse(frame.payload.toString("utf8"));
          if (isRecord(parsed)) {
            pushMessage(parsed);
            if (parsed["type"] === "register") {
              if (options?.onRegister) {
                options.onRegister(parsed, socket);
              } else if (!socket.writableEnded && !socket.destroyed) {
                socket.write(
                  encodeWsTextFrame(
                    JSON.stringify({
                      type: "registered",
                      plugin: parsed["plugin"],
                    }),
                  ),
                );
              }
            }
          }
        }
      }
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Mock WebSocket server failed to bind.");
  }

  return {
    url: `http://127.0.0.1:${addr.port}`,
    getUpgradeRequest: () => upgradeReq,
    sendJson: (payload) => {
      if (!activeSocket) {
        throw new Error("No WebSocket client connected.");
      }
      activeSocket.write(encodeWsTextFrame(JSON.stringify(payload)));
    },
    nextMessage: () => {
      const queued = messageQueue.shift();
      if (queued) {
        return Promise.resolve(queued);
      }
      return new Promise((resolvePromise) => {
        waiters.push(resolvePromise);
      });
    },
    close: async () => {
      activeSocket?.destroy();
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}

function encodeConnectFrame(
  flags: number,
  json: Record<string, unknown>,
): Buffer {
  const body = Buffer.from(JSON.stringify(json), "utf8");
  const header = Buffer.alloc(5);
  header[0] = flags;
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

describe("dev command tunnel bridge", () => {
  it("registers plugin manifest and multiplexes http_request, unary action_request (with port-forward rewrite), and streaming action_request", async () => {
    const devToken = "local-dev-secret-123";
    const uiMock = await startMockServer((req, res) => {
      if (req.pathname === "/entry.js") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/javascript; charset=utf-8");
        res.end('export default [{ id: "overview", title: "Overview" }];');
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });

    const backendMock = await startMockServer((req, res) => {
      assert.equal(req.headers["x-moonrake-plugin-token"], devToken);

      if (req.pathname === "/moonrake.plugin.v1.PluginService/InvokeAction") {
        const body = req.jsonBody;
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            resultJson: JSON.stringify({
              echo: body,
            }),
          }),
        );
        return;
      }

      if (req.pathname === "/moonrake.plugin.v1.PluginService/StreamAction") {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/connect+json");
        const frame1 = encodeConnectFrame(0, {
          event: "progress",
          dataJson: JSON.stringify({ step: 1 }),
        });
        const frame2 = encodeConnectFrame(0, {
          event: "progress",
          dataJson: JSON.stringify({ step: 2 }),
        });
        const endFrame = encodeConnectFrame(2, {});
        res.end(Buffer.concat([frame1, frame2, endFrame]));
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    const tunnelMock = await startMockTunnelServer();

    const manifest: BuiltPluginManifest = {
      schemaVersion: 1,
      name: "demo-plugin",
      displayName: "Demo Plugin",
      version: "0.1.0",
      pluginApiVersion: "1.0",
      uiEntry: "entry.js",
      componentTypes: [],
      panels: [
        {
          id: "overview",
          title: "Overview",
          componentTypes: ["*"],
        },
      ],
      actions: [
        {
          id: "ping",
          displayName: "Ping",
          componentTypes: ["*"],
          role: "viewer",
          mutating: false,
          streaming: false,
        },
      ],
    };

    try {
      const bridge = await devCommand.createDevTunnelBridge({
        serverUrl: tunnelMock.url,
        accessToken: "user-bearer-token",
        manifest,
        uiOrigin: uiMock.url,
        backendOrigin: backendMock.url,
        backendToken: devToken,
        portForward: { host: "127.0.0.1", port: 15432 },
      });

      // 1. Verify upgrade path and Authorization header
      const upgradeReq = tunnelMock.getUpgradeRequest();
      assert.ok(upgradeReq);
      assert.equal(upgradeReq.url, "/api/dev/plugins/tunnel");
      assert.equal(
        upgradeReq.headers.authorization,
        "Bearer user-bearer-token",
      );

      // 2. Verify initial register frame
      const registerMsg = await tunnelMock.nextMessage();
      assert.equal(registerMsg["type"], "register");
      assert.equal(registerMsg["plugin"], "demo-plugin");
      assert.deepEqual(registerMsg["manifest"], manifest);

      // 3. Proxy http_request -> http_response to local UI server (entry.js)
      tunnelMock.sendJson({
        type: "http_request",
        id: "req-http-1",
        method: "GET",
        path: "/entry.js",
      });
      const httpResp = await tunnelMock.nextMessage();
      assert.equal(httpResp["type"], "http_response");
      assert.equal(httpResp["id"], "req-http-1");
      assert.equal(httpResp["status"], 200);
      assert.equal(
        httpResp["body"],
        'export default [{ id: "overview", title: "Overview" }];',
      );
      assert.equal(
        Buffer.from(String(httpResp["bodyBase64"]), "base64").toString("utf8"),
        'export default [{ id: "overview", title: "Overview" }];',
      );

      // 4. Proxy unary action_request -> action_response with HOST/PORT rewritten for port-forward
      tunnelMock.sendJson({
        type: "action_request",
        id: "req-act-1",
        action: "ping",
        streaming: false,
        payloadJson: JSON.stringify({ hello: "world" }),
        context: {
          project: "acme",
          environment: "dev",
          component: "pg",
          componentType: "database",
          outputs: {
            HOST: "pg.acme-dev.svc.cluster.local",
            PORT: "5432",
          },
        },
      });
      const actionResp = await tunnelMock.nextMessage();
      assert.equal(actionResp["type"], "action_response");
      assert.equal(actionResp["id"], "req-act-1");
      const parsedResult = JSON.parse(String(actionResp["resultJson"]));
      assert.equal(parsedResult.echo.action, "ping");
      assert.equal(parsedResult.echo.context.outputs.HOST, "127.0.0.1");
      assert.equal(parsedResult.echo.context.outputs.PORT, "15432");

      // 5. Proxy streaming action_request -> action_event + action_event + action_done
      tunnelMock.sendJson({
        type: "action_request",
        id: "req-stream-1",
        action: "tail",
        streaming: true,
        payloadJson: "{}",
        context: { component: "pg", componentType: "database" },
      });
      const ev1 = await tunnelMock.nextMessage();
      assert.equal(ev1["type"], "action_event");
      assert.equal(ev1["id"], "req-stream-1");
      assert.equal(ev1["event"], "progress");
      assert.deepEqual(JSON.parse(String(ev1["dataJson"])), { step: 1 });

      const ev2 = await tunnelMock.nextMessage();
      assert.equal(ev2["type"], "action_event");
      assert.equal(ev2["id"], "req-stream-1");
      assert.deepEqual(JSON.parse(String(ev2["dataJson"])), { step: 2 });

      const doneMsg = await tunnelMock.nextMessage();
      assert.equal(doneMsg["type"], "action_done");
      assert.equal(doneMsg["id"], "req-stream-1");

      await bridge.close();
    } finally {
      await tunnelMock.close();
      await backendMock.close();
      await uiMock.close();
    }
  });

  it("rejects when tunnel server refuses registration or times out before sending registered", async () => {
    const manifest: BuiltPluginManifest = {
      schemaVersion: 1,
      name: "demo-plugin",
      displayName: "Demo Plugin",
      version: "0.1.0",
      pluginApiVersion: "1.0",
      componentTypes: [],
      panels: [],
      actions: [],
    };

    const rejectTunnel = await startMockTunnelServer({
      onRegister: (_msg, socket) => {
        socket.write(encodeWsCloseFrame(1008, "invalid plugin manifest"));
        socket.end();
      },
    });
    try {
      await assert.rejects(
        () =>
          devCommand.createDevTunnelBridge({
            serverUrl: rejectTunnel.url,
            accessToken: "token",
            manifest,
            uiOrigin: "http://127.0.0.1:1",
            backendOrigin: "http://127.0.0.1:1",
            backendToken: "t",
          }),
        /invalid plugin manifest/,
      );
    } finally {
      await rejectTunnel.close();
    }

    const silentTunnel = await startMockTunnelServer({
      onRegister: () => {
        // Intentionally never send "registered"
      },
    });
    try {
      await assert.rejects(
        () =>
          devCommand.createDevTunnelBridge({
            serverUrl: silentTunnel.url,
            accessToken: "token",
            manifest,
            uiOrigin: "http://127.0.0.1:1",
            backendOrigin: "http://127.0.0.1:1",
            backendToken: "t",
            registerTimeoutMs: 100,
          }),
        /Timed out waiting for dev tunnel registration confirmation/,
      );
    } finally {
      await silentTunnel.close();
    }
  });

  it("aborts active streaming requests when the tunnel disconnects and validates ports strictly", async () => {
    const manifest: BuiltPluginManifest = {
      schemaVersion: 1,
      name: "stream-cancel-plugin",
      displayName: "Stream Cancel",
      version: "0.1.0",
      pluginApiVersion: "1.0",
      componentTypes: [],
      panels: [],
      actions: [],
    };

    let streamSignal: AbortSignal | undefined;
    let streamStartedResolve: (() => void) | undefined;
    const streamStarted = new Promise<void>((r) => {
      streamStartedResolve = r;
    });

    const tunnelMock = await startMockTunnelServer();
    try {
      const bridge = await devCommand.createDevTunnelBridge({
        serverUrl: tunnelMock.url,
        accessToken: "token",
        manifest,
        uiOrigin: "http://127.0.0.1:1",
        backendOrigin: "http://127.0.0.1:1",
        backendToken: "dev-tok",
        fetchFn: (_input, init) => {
          streamSignal = init?.signal ?? undefined;
          streamStartedResolve?.();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        },
      });

      await tunnelMock.nextMessage(); // register
      tunnelMock.sendJson({
        type: "action_request",
        id: "req-stream-abort",
        action: "tail",
        streaming: true,
        payloadJson: "{}",
      });

      await streamStarted;
      assert.ok(streamSignal);
      assert.equal(streamSignal.aborted, false);

      await bridge.close();
      assert.equal(streamSignal.aborted, true);
    } finally {
      await tunnelMock.close();
    }

    // Strict integer port parsing rejects trailing garbage like "8080abc"
    const temp = createTempConfigDir();
    try {
      const cap = createCapturedRuntime({ configDir: temp.dir, cwd: temp.dir });
      const exitCode = await runCli({
        argv: ["dev", "--backend-port", "8080abc"],
        runtime: cap.runtime,
      });
      assert.equal(exitCode, 1);
      assert.match(cap.getStderr(), /Invalid "--backend-port" port "8080abc"/);
    } finally {
      temp.cleanup();
    }
  });
});
