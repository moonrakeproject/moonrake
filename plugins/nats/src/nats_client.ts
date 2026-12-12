import { PluginError } from "@moonrake/plugin";

export interface NatsConnectionConfig {
  readonly server: string;
  readonly user?: string;
  readonly password?: string;
}

export interface ResolveNatsConnectionArgs {
  readonly serviceHost: string;
  readonly settings: {
    readonly username?: string;
  };
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

export interface NatsStreamSummary {
  readonly name: string;
  readonly subjects: readonly string[];
  readonly messages: number;
  readonly bytes: number;
  readonly consumers: number;
  readonly retention: string;
  readonly storage: string;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly created: string;
}

export interface NatsConsumerSummary {
  readonly name: string;
  readonly stream: string;
  readonly durableName: string;
  readonly filterSubject: string;
  readonly ackPolicy: string;
  readonly deliverPolicy: string;
  readonly numPending: number;
  readonly numAckPending: number;
  readonly numRedelivered: number;
  readonly created: string;
}

export interface CreateNatsStreamArgs {
  readonly name: string;
  readonly subjects: readonly string[];
  readonly retention: "limits" | "interest" | "workqueue";
  readonly storage: "file" | "memory";
  readonly maxMsgs?: number;
  readonly maxBytes?: number;
}

export interface PublishNatsMessageArgs {
  readonly subject: string;
  readonly payload: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface NatsReceivedMessage {
  readonly subject: string;
  readonly payload: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timestamp: string;
}

export interface NatsSubscriptionHandle
  extends AsyncIterable<NatsReceivedMessage> {
  readonly unsubscribe: () => void;
}

export interface NatsClient {
  readonly listStreams: () => Promise<readonly NatsStreamSummary[]>;
  readonly listConsumers: (
    stream: string,
  ) => Promise<readonly NatsConsumerSummary[]>;
  readonly createStream: (
    args: CreateNatsStreamArgs,
  ) => Promise<NatsStreamSummary>;
  readonly publish: (
    args: PublishNatsMessageArgs,
  ) => Promise<{ readonly bytes: number }>;
  readonly subscribe: (subject: string) => NatsSubscriptionHandle;
  readonly close: () => Promise<void>;
}

export interface NatsConnector {
  readonly connect: (config: NatsConnectionConfig) => Promise<NatsClient>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  fallback = "",
): string {
  const val = obj[key];
  return typeof val === "string" ? val : fallback;
}

function readNumber(obj: Record<string, unknown>, key: string): number {
  const val = obj[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function readStringArray(obj: Record<string, unknown>, key: string): string[] {
  const val = obj[key];
  if (!Array.isArray(val)) return [];
  const out: string[] = [];
  for (const item of val) {
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" && value !== null && Symbol.asyncIterator in value
  );
}

function resolveConnectionConfig(
  args: ResolveNatsConnectionArgs,
): NatsConnectionConfig {
  const natsUrl = args.outputs["NATS_URL"];
  if (natsUrl && natsUrl.trim().length > 0) {
    try {
      const parsed = new URL(natsUrl);
      const user = parsed.username
        ? decodeURIComponent(parsed.username)
        : args.outputs["NATS_USER"];
      const password = parsed.password
        ? decodeURIComponent(parsed.password)
        : args.outputs["NATS_PASSWORD"];
      const port = parsed.port || "4222";
      return {
        server: `nats://${parsed.hostname}:${port}`,
        ...(user ? { user } : {}),
        ...(password ? { password } : {}),
      };
    } catch {
      return { server: natsUrl };
    }
  }

  const host = args.outputs["NATS_HOST"] || args.serviceHost || "127.0.0.1";
  const port = args.outputs["NATS_PORT"] ?? "4222";
  const user = args.outputs["NATS_USER"] ?? args.settings.username;
  const password = args.outputs["NATS_PASSWORD"];

  return {
    server: `nats://${host}:${port}`,
    ...(user ? { user } : {}),
    ...(password ? { password } : {}),
  };
}

function parseStreamInfo(raw: unknown): NatsStreamSummary {
  if (!isPlainRecord(raw)) {
    return {
      name: "",
      subjects: [],
      messages: 0,
      bytes: 0,
      consumers: 0,
      retention: "limits",
      storage: "file",
      firstSeq: 0,
      lastSeq: 0,
      created: "",
    };
  }
  const config = isPlainRecord(raw["config"]) ? raw["config"] : {};
  const state = isPlainRecord(raw["state"]) ? raw["state"] : {};

  return {
    name: readString(config, "name"),
    subjects: readStringArray(config, "subjects"),
    messages: readNumber(state, "messages"),
    bytes: readNumber(state, "bytes"),
    consumers: readNumber(state, "consumer_count"),
    retention: readString(config, "retention", "limits"),
    storage: readString(config, "storage", "file"),
    firstSeq: readNumber(state, "first_seq"),
    lastSeq: readNumber(state, "last_seq"),
    created: readString(raw, "created"),
  };
}

function parseConsumerInfo(
  raw: unknown,
  fallbackStream: string,
): NatsConsumerSummary {
  if (!isPlainRecord(raw)) {
    return {
      name: "",
      stream: fallbackStream,
      durableName: "",
      filterSubject: "",
      ackPolicy: "explicit",
      deliverPolicy: "all",
      numPending: 0,
      numAckPending: 0,
      numRedelivered: 0,
      created: "",
    };
  }
  const config = isPlainRecord(raw["config"]) ? raw["config"] : {};

  return {
    name: readString(raw, "name"),
    stream: readString(raw, "stream_name", fallbackStream),
    durableName: readString(config, "durable_name"),
    filterSubject: readString(config, "filter_subject"),
    ackPolicy: readString(config, "ack_policy", "explicit"),
    deliverPolicy: readString(config, "deliver_policy", "all"),
    numPending: readNumber(raw, "num_pending"),
    numAckPending: readNumber(raw, "num_ack_pending"),
    numRedelivered: readNumber(raw, "num_redelivered"),
    created: readString(raw, "created"),
  };
}

function extractMsgHeaders(rawHeaders: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (
    typeof rawHeaders === "object" &&
    rawHeaders !== null &&
    Symbol.iterator in rawHeaders
  ) {
    const iterFn = Object.getOwnPropertyDescriptor(
      Object.getPrototypeOf(rawHeaders),
      Symbol.iterator,
    )?.value;
    if (typeof iterFn === "function") {
      const iterable = Reflect.apply(iterFn, rawHeaders, []);
      if (isPlainRecord(iterable) && typeof iterable["next"] === "function") {
        let step = Reflect.apply(iterable["next"], iterable, []);
        while (isPlainRecord(step) && !step["done"]) {
          const entry = step["value"];
          if (Array.isArray(entry) && typeof entry[0] === "string") {
            const val = entry[1];
            if (Array.isArray(val)) {
              out[entry[0]] = val.map((v) => String(v)).join(", ");
            } else if (val !== undefined) {
              out[entry[0]] = String(val);
            }
          }
          step = Reflect.apply(iterable["next"], iterable, []);
        }
      }
    }
  }
  return out;
}

function createDefaultConnector(): NatsConnector {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  const connect = async (config: NatsConnectionConfig): Promise<NatsClient> => {
    const mod: unknown = await import("nats");
    if (!isPlainRecord(mod) || typeof mod["connect"] !== "function") {
      throw new PluginError(
        "INTERNAL",
        "Unable to load connect() from the 'nats' package",
      );
    }

    const connectFn = mod["connect"];
    const headersFn =
      typeof mod["headers"] === "function" ? mod["headers"] : undefined;

    let ncRaw: unknown;
    try {
      ncRaw = await Reflect.apply(connectFn, undefined, [
        {
          servers: config.server,
          ...(config.user ? { user: config.user } : {}),
          ...(config.password ? { pass: config.password } : {}),
        },
      ]);
    } catch (err) {
      throw PluginError.fromError(err, "Failed to connect to NATS");
    }

    if (!isPlainRecord(ncRaw)) {
      throw new PluginError(
        "INTERNAL",
        "NATS connect() returned an invalid connection object",
      );
    }

    const getJsm = async (): Promise<Record<string, unknown>> => {
      const fn = ncRaw["jetstreamManager"];
      if (typeof fn !== "function") {
        throw new PluginError(
          "INTERNAL",
          "NATS connection does not support jetstreamManager()",
        );
      }
      const jsm: unknown = await Reflect.apply(fn, ncRaw, []);
      if (!isPlainRecord(jsm)) {
        throw new PluginError(
          "INTERNAL",
          "Invalid JetStreamManager returned by NATS client",
        );
      }
      return jsm;
    };

    const listStreams = async (): Promise<readonly NatsStreamSummary[]> => {
      try {
        const jsm = await getJsm();
        const streamsApi = jsm["streams"];
        if (
          !isPlainRecord(streamsApi) ||
          typeof streamsApi["list"] !== "function"
        ) {
          return [];
        }
        const lister: unknown = Reflect.apply(
          streamsApi["list"],
          streamsApi,
          [],
        );
        const results: NatsStreamSummary[] = [];
        if (isAsyncIterable(lister)) {
          for await (const info of lister) {
            results.push(parseStreamInfo(info));
          }
        }
        results.sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        return results;
      } catch (err) {
        throw PluginError.fromError(err, "Failed to list NATS streams");
      }
    };

    const listConsumers = async (
      stream: string,
    ): Promise<readonly NatsConsumerSummary[]> => {
      try {
        const jsm = await getJsm();
        const consumersApi = jsm["consumers"];
        if (
          !isPlainRecord(consumersApi) ||
          typeof consumersApi["list"] !== "function"
        ) {
          return [];
        }
        const lister: unknown = Reflect.apply(
          consumersApi["list"],
          consumersApi,
          [stream],
        );
        const results: NatsConsumerSummary[] = [];
        if (isAsyncIterable(lister)) {
          for await (const info of lister) {
            results.push(parseConsumerInfo(info, stream));
          }
        }
        results.sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );
        return results;
      } catch (err) {
        throw PluginError.fromError(
          err,
          `Failed to list consumers for stream "${stream}"`,
        );
      }
    };

    const createStream = async (
      args: CreateNatsStreamArgs,
    ): Promise<NatsStreamSummary> => {
      try {
        const jsm = await getJsm();
        const streamsApi = jsm["streams"];
        if (
          !isPlainRecord(streamsApi) ||
          typeof streamsApi["add"] !== "function"
        ) {
          throw new PluginError(
            "INTERNAL",
            "JetStream streams.add() is unavailable",
          );
        }
        const payload: Record<string, unknown> = {
          name: args.name,
          subjects: [...args.subjects],
          retention: args.retention,
          storage: args.storage,
          ...(args.maxMsgs !== undefined ? { max_msgs: args.maxMsgs } : {}),
          ...(args.maxBytes !== undefined ? { max_bytes: args.maxBytes } : {}),
        };
        const created: unknown = await Reflect.apply(
          streamsApi["add"],
          streamsApi,
          [payload],
        );
        return parseStreamInfo(created);
      } catch (err) {
        throw PluginError.fromError(
          err,
          `Failed to create stream "${args.name}"`,
        );
      }
    };

    const publish = async (
      args: PublishNatsMessageArgs,
    ): Promise<{ readonly bytes: number }> => {
      try {
        const publishFn = ncRaw["publish"];
        if (typeof publishFn !== "function") {
          throw new PluginError(
            "INTERNAL",
            "NATS connection does not support publish()",
          );
        }
        const bytes = encoder.encode(args.payload);
        let opts: Record<string, unknown> | undefined;
        if (args.headers && Object.keys(args.headers).length > 0 && headersFn) {
          const hdrs: unknown = Reflect.apply(headersFn, undefined, []);
          if (isPlainRecord(hdrs) && typeof hdrs["set"] === "function") {
            for (const [k, v] of Object.entries(args.headers)) {
              Reflect.apply(hdrs["set"], hdrs, [k, v]);
            }
            opts = { headers: hdrs };
          }
        }
        Reflect.apply(publishFn, ncRaw, [args.subject, bytes, opts]);
        if (typeof ncRaw["flush"] === "function") {
          await Reflect.apply(ncRaw["flush"], ncRaw, []);
        }
        return { bytes: bytes.byteLength };
      } catch (err) {
        throw PluginError.fromError(
          err,
          `Failed to publish message to "${args.subject}"`,
        );
      }
    };

    const subscribe = (subject: string): NatsSubscriptionHandle => {
      const subscribeFn = ncRaw["subscribe"];
      if (typeof subscribeFn !== "function") {
        throw new PluginError(
          "INTERNAL",
          "NATS connection does not support subscribe()",
        );
      }
      let subRaw: unknown;
      try {
        subRaw = Reflect.apply(subscribeFn, ncRaw, [subject]);
      } catch (err) {
        throw PluginError.fromError(err, `Failed to subscribe to "${subject}"`);
      }
      const unsubscribe = (): void => {
        if (
          isPlainRecord(subRaw) &&
          typeof subRaw["unsubscribe"] === "function"
        ) {
          Reflect.apply(subRaw["unsubscribe"], subRaw, []);
        }
      };

      const iterator = async function* (): AsyncGenerator<NatsReceivedMessage> {
        if (!isAsyncIterable(subRaw)) {
          return;
        }
        for await (const msg of subRaw) {
          if (!isPlainRecord(msg)) continue;
          const msgSubject = readString(msg, "subject", subject);
          const rawData = msg["data"];
          const payload =
            rawData instanceof Uint8Array
              ? decoder.decode(rawData)
              : typeof rawData === "string"
                ? rawData
                : "";
          yield {
            subject: msgSubject,
            payload,
            headers: extractMsgHeaders(msg["headers"]),
            timestamp: new Date().toISOString(),
          };
        }
      };

      return {
        unsubscribe,
        [Symbol.asyncIterator]: iterator,
      };
    };

    const close = async (): Promise<void> => {
      if (typeof ncRaw["close"] === "function") {
        await Reflect.apply(ncRaw["close"], ncRaw, []);
      }
    };

    return {
      listStreams,
      listConsumers,
      createStream,
      publish,
      subscribe,
      close,
    };
  };

  return { connect };
}

export const natsClient = {
  resolveConnectionConfig,
  createDefaultConnector,
};
