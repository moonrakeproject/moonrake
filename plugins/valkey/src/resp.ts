import * as net from "node:net";

export interface RespMap {
  readonly [key: string]: RespValue;
}

export type RespValue =
  | string
  | number
  | boolean
  | null
  | readonly RespValue[]
  | RespMap;

export class RespError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RespError";
  }
}

export interface RespStreamEntry {
  readonly id: string;
  readonly fields: Readonly<Record<string, string>>;
}

export interface RespZSetMember {
  readonly member: string;
  readonly score: number;
}

export interface RespScanResult {
  readonly cursor: string;
  readonly keys: readonly string[];
}

export interface RespScanArgs {
  readonly cursor?: string;
  readonly pattern?: string;
  readonly count?: number;
}

export interface RespSetArgs {
  readonly key: string;
  readonly value: string;
  readonly ttlSeconds?: number;
}

export interface CreateRespClientArgs {
  readonly host: string;
  readonly port: number;
  readonly password?: string;
  readonly connectTimeoutMs?: number;
  readonly commandTimeoutMs?: number;
  readonly createConnection?: (args: {
    host: string;
    port: number;
  }) => net.Socket;
}

export interface RespClient {
  readonly send: (...args: readonly string[]) => Promise<RespValue>;
  readonly auth: (password: string) => Promise<void>;
  readonly ping: () => Promise<string>;
  readonly scan: (args?: RespScanArgs) => Promise<RespScanResult>;
  readonly type: (key: string) => Promise<string>;
  readonly ttl: (key: string) => Promise<number>;
  readonly get: (key: string) => Promise<string | null>;
  readonly set: (args: RespSetArgs) => Promise<void>;
  readonly del: (keys: readonly string[]) => Promise<number>;
  readonly hgetall: (key: string) => Promise<Record<string, string>>;
  readonly hset: (
    key: string,
    entries: Readonly<Record<string, string>>,
  ) => Promise<number>;
  readonly lrange: (
    key: string,
    start?: number,
    stop?: number,
  ) => Promise<readonly string[]>;
  readonly rpush: (key: string, values: readonly string[]) => Promise<number>;
  readonly smembers: (key: string) => Promise<readonly string[]>;
  readonly sadd: (key: string, members: readonly string[]) => Promise<number>;
  readonly zrangeWithScores: (
    key: string,
    start?: number,
    stop?: number,
  ) => Promise<readonly RespZSetMember[]>;
  readonly zadd: (
    key: string,
    members: readonly RespZSetMember[],
  ) => Promise<number>;
  readonly xrange: (
    key: string,
    start?: string,
    end?: string,
    count?: number,
  ) => Promise<readonly RespStreamEntry[]>;
  readonly dbsize: () => Promise<number>;
  readonly info: (section?: string) => Promise<string>;
  readonly close: () => Promise<void>;
}

const CRLF = Buffer.from("\r\n", "utf8");

function encodeCommand(args: readonly string[]): Buffer {
  const parts: Buffer[] = [Buffer.from(`*${args.length}\r\n`, "utf8")];
  for (const arg of args) {
    const data = Buffer.from(arg, "utf8");
    parts.push(Buffer.from(`$${data.length}\r\n`, "utf8"), data, CRLF);
  }
  return Buffer.concat(parts);
}

interface ParseFrameResult {
  readonly value: RespValue;
  readonly isError: boolean;
  readonly nextOffset: number;
}

function findCrlf(buf: Buffer, offset: number): number {
  for (let i = offset; i < buf.length - 1; i++) {
    if (buf[i] === 0x0d && buf[i + 1] === 0x0a) {
      return i;
    }
  }
  return -1;
}

function parseFrame(buf: Buffer, offset: number): ParseFrameResult | null {
  if (offset >= buf.length) {
    return null;
  }
  const prefixByte = buf[offset];
  if (prefixByte === undefined) {
    return null;
  }
  const prefix = String.fromCharCode(prefixByte);
  const lineEnd = findCrlf(buf, offset + 1);
  if (lineEnd === -1) {
    return null;
  }
  const line = buf.subarray(offset + 1, lineEnd).toString("utf8");
  const afterLine = lineEnd + 2;

  switch (prefix) {
    case "+":
      return { value: line, isError: false, nextOffset: afterLine };

    case "-":
      return { value: line, isError: true, nextOffset: afterLine };

    case ":": {
      const num = Number.parseInt(line, 10);
      return {
        value: Number.isNaN(num) ? 0 : num,
        isError: false,
        nextOffset: afterLine,
      };
    }

    case "_":
      return { value: null, isError: false, nextOffset: afterLine };

    case "#":
      return { value: line === "t", isError: false, nextOffset: afterLine };

    case ",": {
      const num =
        line === "inf"
          ? Number.POSITIVE_INFINITY
          : line === "-inf"
            ? Number.NEGATIVE_INFINITY
            : Number.parseFloat(line);
      return { value: num, isError: false, nextOffset: afterLine };
    }

    case "(":
      return { value: line, isError: false, nextOffset: afterLine };

    case "$":
    case "!":
    case "=": {
      const length = Number.parseInt(line, 10);
      if (Number.isNaN(length)) {
        throw new RespError(`Invalid RESP bulk length: "${line}"`);
      }
      if (length < 0) {
        return { value: null, isError: false, nextOffset: afterLine };
      }
      const endOfPayload = afterLine + length;
      if (buf.length < endOfPayload + 2) {
        return null;
      }
      let payload = buf.subarray(afterLine, endOfPayload).toString("utf8");
      if (prefix === "=" && payload.length >= 4 && payload[3] === ":") {
        payload = payload.slice(4);
      }
      return {
        value: payload,
        isError: prefix === "!",
        nextOffset: endOfPayload + 2,
      };
    }

    case "*":
    case "~":
    case ">": {
      const count = Number.parseInt(line, 10);
      if (Number.isNaN(count)) {
        throw new RespError(`Invalid RESP array length: "${line}"`);
      }
      if (count < 0) {
        return { value: null, isError: false, nextOffset: afterLine };
      }
      const items: RespValue[] = [];
      let cursor = afterLine;
      for (let i = 0; i < count; i++) {
        const elem = parseFrame(buf, cursor);
        if (elem === null) {
          return null;
        }
        items.push(elem.value);
        cursor = elem.nextOffset;
      }
      return { value: items, isError: false, nextOffset: cursor };
    }

    case "%": {
      const pairs = Number.parseInt(line, 10);
      if (Number.isNaN(pairs)) {
        throw new RespError(`Invalid RESP map length: "${line}"`);
      }
      if (pairs < 0) {
        return { value: null, isError: false, nextOffset: afterLine };
      }
      const mapObj: Record<string, RespValue> = {};
      let cursor = afterLine;
      for (let i = 0; i < pairs; i++) {
        const keyFrame = parseFrame(buf, cursor);
        if (keyFrame === null) {
          return null;
        }
        const valFrame = parseFrame(buf, keyFrame.nextOffset);
        if (valFrame === null) {
          return null;
        }
        mapObj[String(keyFrame.value ?? "")] = valFrame.value;
        cursor = valFrame.nextOffset;
      }
      return { value: mapObj, isError: false, nextOffset: cursor };
    }

    default:
      throw new RespError(`Unsupported RESP type prefix "${prefix}"`);
  }
}

export interface RespParser {
  readonly push: (chunk: Buffer) => readonly {
    readonly value: RespValue;
    readonly isError: boolean;
  }[];
}

function createParser(): RespParser {
  let buffer: Buffer = Buffer.alloc(0);

  return {
    push(chunk: Buffer) {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      const frames: { value: RespValue; isError: boolean }[] = [];
      let offset = 0;
      while (offset < buffer.length) {
        const parsed = parseFrame(buffer, offset);
        if (parsed === null) {
          break;
        }
        frames.push({ value: parsed.value, isError: parsed.isError });
        offset = parsed.nextOffset;
      }
      buffer =
        offset === 0
          ? buffer
          : offset >= buffer.length
            ? Buffer.alloc(0)
            : Buffer.from(buffer.subarray(offset));
      return frames;
    },
  };
}

function isPlainRecord(value: unknown): value is Record<string, RespValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringValue(value: RespValue): string {
  if (value === null) {
    return "";
  }
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return JSON.stringify(value);
}

function toNumberValue(value: RespValue): number {
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function toStringArray(value: RespValue): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.map((item) => toStringValue(item));
}

function toStringRecord(value: RespValue): Record<string, string> {
  if (isPlainRecord(value)) {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = toStringValue(v);
    }
    return out;
  }
  if (Array.isArray(value)) {
    const out: Record<string, string> = {};
    for (let i = 0; i + 1 < value.length; i += 2) {
      const k = value[i];
      const v = value[i + 1];
      if (k !== undefined && v !== undefined) {
        out[toStringValue(k)] = toStringValue(v);
      }
    }
    return out;
  }
  return {};
}

interface PendingCommand {
  readonly resolve: (value: RespValue) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

async function createClient(args: CreateRespClientArgs): Promise<RespClient> {
  const connectTimeoutMs = args.connectTimeoutMs ?? 5000;
  const commandTimeoutMs = args.commandTimeoutMs ?? 10000;

  const socket = args.createConnection
    ? args.createConnection({ host: args.host, port: args.port })
    : net.createConnection({ host: args.host, port: args.port });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new RespError(
          `Timed out connecting to Valkey at ${args.host}:${args.port}`,
        ),
      );
    }, connectTimeoutMs);

    const onConnect = () => {
      clearTimeout(timer);
      socket.off("error", onError);
      resolve();
    };
    const onError = (err: Error) => {
      clearTimeout(timer);
      socket.off("connect", onConnect);
      reject(err);
    };

    if (socket.readyState === "open") {
      clearTimeout(timer);
      resolve();
      return;
    }

    socket.once("connect", onConnect);
    socket.once("error", onError);
  });

  const parser = createParser();
  const queue: PendingCommand[] = [];
  let closed = false;
  let fatalError: Error | null = null;

  const failAll = (err: Error): void => {
    fatalError = err;
    while (queue.length > 0) {
      const pending = queue.shift();
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(err);
      }
    }
  };

  socket.on("data", (chunk: Buffer) => {
    try {
      const frames = parser.push(chunk);
      for (const frame of frames) {
        const pending = queue.shift();
        if (!pending) {
          continue;
        }
        clearTimeout(pending.timer);
        if (frame.isError) {
          pending.reject(new RespError(toStringValue(frame.value)));
        } else {
          pending.resolve(frame.value);
        }
      }
    } catch (err) {
      failAll(err instanceof Error ? err : new RespError(String(err)));
      socket.destroy();
    }
  });

  socket.on("error", (err) => {
    failAll(err);
  });

  socket.on("close", () => {
    closed = true;
    if (queue.length > 0) {
      failAll(new RespError("Valkey connection closed unexpectedly"));
    }
  });

  const send = (...cmdArgs: readonly string[]): Promise<RespValue> => {
    if (closed || fatalError !== null) {
      return Promise.reject(
        fatalError ?? new RespError("Valkey connection is closed"),
      );
    }
    return new Promise<RespValue>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = queue.findIndex((item) => item.resolve === resolve);
        if (idx !== -1) {
          queue.splice(idx, 1);
        }
        reject(new RespError(`Valkey command "${cmdArgs[0] ?? ""}" timed out`));
      }, commandTimeoutMs);

      queue.push({ resolve, reject, timer });
      socket.write(encodeCommand(cmdArgs));
    });
  };

  const client: RespClient = {
    send,

    async auth(password: string) {
      await send("AUTH", password);
    },

    async ping() {
      return toStringValue(await send("PING"));
    },

    async scan(scanArgs: RespScanArgs = {}) {
      const cursor = scanArgs.cursor ?? "0";
      const pattern = scanArgs.pattern ?? "*";
      const count = scanArgs.count ?? 50;
      const reply = await send(
        "SCAN",
        cursor,
        "MATCH",
        pattern,
        "COUNT",
        String(count),
      );
      if (!Array.isArray(reply) || reply.length < 2) {
        return { cursor: "0", keys: [] };
      }
      return {
        cursor: toStringValue(reply[0] ?? "0"),
        keys: toStringArray(reply[1] ?? []),
      };
    },

    async type(key: string) {
      return toStringValue(await send("TYPE", key));
    },

    async ttl(key: string) {
      return toNumberValue(await send("TTL", key));
    },

    async get(key: string) {
      const reply = await send("GET", key);
      return reply === null ? null : toStringValue(reply);
    },

    async set(setArgs: RespSetArgs) {
      if (setArgs.ttlSeconds !== undefined && setArgs.ttlSeconds > 0) {
        await send(
          "SET",
          setArgs.key,
          setArgs.value,
          "EX",
          String(setArgs.ttlSeconds),
        );
      } else {
        await send("SET", setArgs.key, setArgs.value);
      }
    },

    async del(keys: readonly string[]) {
      if (keys.length === 0) {
        return 0;
      }
      return toNumberValue(await send("DEL", ...keys));
    },

    async hgetall(key: string) {
      return toStringRecord(await send("HGETALL", key));
    },

    async hset(key: string, entries: Readonly<Record<string, string>>) {
      const flat: string[] = [];
      for (const [field, val] of Object.entries(entries)) {
        flat.push(field, val);
      }
      if (flat.length === 0) {
        return 0;
      }
      return toNumberValue(await send("HSET", key, ...flat));
    },

    async lrange(key: string, start = 0, stop = 199) {
      return toStringArray(
        await send("LRANGE", key, String(start), String(stop)),
      );
    },

    async rpush(key: string, values: readonly string[]) {
      if (values.length === 0) {
        return 0;
      }
      return toNumberValue(await send("RPUSH", key, ...values));
    },

    async smembers(key: string) {
      return toStringArray(await send("SMEMBERS", key));
    },

    async sadd(key: string, members: readonly string[]) {
      if (members.length === 0) {
        return 0;
      }
      return toNumberValue(await send("SADD", key, ...members));
    },

    async zrangeWithScores(key: string, start = 0, stop = 199) {
      const reply = await send(
        "ZRANGE",
        key,
        String(start),
        String(stop),
        "WITHSCORES",
      );
      if (!Array.isArray(reply)) {
        return [];
      }
      const out: RespZSetMember[] = [];
      for (let i = 0; i < reply.length; i++) {
        const entry = reply[i];
        if (Array.isArray(entry) && entry.length >= 2) {
          out.push({
            member: toStringValue(entry[0] ?? ""),
            score: toNumberValue(entry[1] ?? 0),
          });
        } else if (i + 1 < reply.length) {
          out.push({
            member: toStringValue(entry ?? ""),
            score: toNumberValue(reply[i + 1] ?? 0),
          });
          i += 1;
        }
      }
      return out;
    },

    async zadd(key: string, members: readonly RespZSetMember[]) {
      if (members.length === 0) {
        return 0;
      }
      const flat: string[] = [];
      for (const item of members) {
        flat.push(String(item.score), item.member);
      }
      return toNumberValue(await send("ZADD", key, ...flat));
    },

    async xrange(key: string, start = "-", end = "+", count = 100) {
      const reply = await send(
        "XRANGE",
        key,
        start,
        end,
        "COUNT",
        String(count),
      );
      if (!Array.isArray(reply)) {
        return [];
      }
      const out: RespStreamEntry[] = [];
      for (const item of reply) {
        if (!Array.isArray(item) || item.length < 2) {
          continue;
        }
        out.push({
          id: toStringValue(item[0] ?? ""),
          fields: toStringRecord(item[1] ?? []),
        });
      }
      return out;
    },

    async dbsize() {
      return toNumberValue(await send("DBSIZE"));
    },

    async info(section?: string) {
      const reply =
        section !== undefined && section.length > 0
          ? await send("INFO", section)
          : await send("INFO");
      return toStringValue(reply);
    },

    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve) => {
        socket.once("close", () => resolve());
        socket.end();
        socket.destroy();
      });
    },
  };

  if (args.password && args.password.length > 0) {
    try {
      await client.auth(args.password);
    } catch (err) {
      await client.close();
      throw err;
    }
  }

  return client;
}

export type RespClientFactory = (
  args: CreateRespClientArgs,
) => Promise<RespClient>;

let defaultClientFactory: RespClientFactory = createClient;

function setClientFactory(factory: RespClientFactory): void {
  defaultClientFactory = factory;
}

function getClientFactory(): RespClientFactory {
  return defaultClientFactory;
}

async function withClient<T>(
  args: CreateRespClientArgs,
  fn: (client: RespClient) => Promise<T>,
): Promise<T> {
  const client = await defaultClientFactory(args);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

export const resp = {
  encodeCommand,
  createParser,
  createClient,
  withClient,
  setClientFactory,
  getClientFactory,
};
