import { PluginError } from "@moonrake/plugin";

export interface PgConnectionConfig {
  readonly connectionString?: string;
  readonly host?: string;
  readonly port?: number;
  readonly database?: string;
  readonly user?: string;
  readonly password?: string;
}

export interface ResolvePgConnectionArgs {
  readonly serviceHost: string;
  readonly settings: {
    readonly database?: string;
    readonly username?: string;
  };
  readonly outputs: Readonly<Record<string, string | undefined>>;
}

export interface PgQueryArgs {
  readonly connection: PgConnectionConfig;
  readonly sql: string;
  readonly params?: readonly unknown[];
  readonly readOnly: boolean;
  readonly signal?: AbortSignal;
}

export interface PgQueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Record<string, unknown>[];
  readonly rowCount: number;
  readonly durationMs: number;
  readonly command: string;
}

export interface PgRunner {
  readonly query: (args: PgQueryArgs) => Promise<PgQueryResult>;
}

interface RawPgField {
  readonly name: string;
}

interface RawPgQueryResult {
  readonly fields?: readonly RawPgField[];
  readonly rows?: readonly unknown[];
  readonly rowCount?: number | null;
  readonly command?: string;
}

interface RawPgClientInstance {
  connect(): Promise<void>;
  query(text: string, values?: readonly unknown[]): Promise<RawPgQueryResult>;
  end(): Promise<void>;
}

type RawPgClientConstructor = new (
  config: Record<string, unknown>,
) => RawPgClientInstance;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPgClientConstructor(
  value: unknown,
): value is RawPgClientConstructor {
  return typeof value === "function";
}

function quoteIdentifier(identifier: string): string {
  if (identifier.length === 0) {
    throw new PluginError("BAD_REQUEST", "SQL identifier must not be empty");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function resolveConnectionConfig(
  args: ResolvePgConnectionArgs,
): PgConnectionConfig {
  const databaseUrl = args.outputs["DATABASE_URL"];
  if (databaseUrl && databaseUrl.trim().length > 0) {
    return { connectionString: databaseUrl };
  }

  const host = args.outputs["PGHOST"] || args.serviceHost || "127.0.0.1";
  const portRaw = args.outputs["PGPORT"] ?? "5432";
  const parsedPort = Number.parseInt(portRaw, 10);
  const port =
    Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : 5432;

  const database =
    args.outputs["PGDATABASE"] ?? args.settings.database ?? "postgres";
  const user = args.outputs["PGUSER"] ?? args.settings.username ?? "postgres";
  const password = args.outputs["PGPASSWORD"] ?? "";

  return { host, port, database, user, password };
}

function normalizeRows(
  rawRows: readonly unknown[] | undefined,
): Record<string, unknown>[] {
  if (!rawRows) {
    return [];
  }
  const normalized: Record<string, unknown>[] = [];
  for (const row of rawRows) {
    if (isPlainRecord(row)) {
      normalized.push({ ...row });
    }
  }
  return normalized;
}

async function loadPgClientConstructor(): Promise<RawPgClientConstructor> {
  const mod: unknown = await import("pg");
  if (isPlainRecord(mod)) {
    if (isPgClientConstructor(mod["Client"])) {
      return mod["Client"];
    }
    const defaultExport = mod["default"];
    if (
      isPlainRecord(defaultExport) &&
      isPgClientConstructor(defaultExport["Client"])
    ) {
      return defaultExport["Client"];
    }
  }
  throw new PluginError(
    "INTERNAL",
    "Unable to load pg.Client constructor from the 'pg' package",
  );
}

function createDefaultRunner(): PgRunner {
  const query = async (args: PgQueryArgs): Promise<PgQueryResult> => {
    const ClientCtor = await loadPgClientConstructor();
    const clientConfig: Record<string, unknown> = args.connection
      .connectionString
      ? { connectionString: args.connection.connectionString }
      : {
          host: args.connection.host,
          port: args.connection.port,
          database: args.connection.database,
          user: args.connection.user,
          password: args.connection.password,
        };

    const client = new ClientCtor(clientConfig);
    try {
      await client.connect();
    } catch (err) {
      await client.end().catch(() => undefined);
      throw PluginError.fromError(err, "Failed to connect to PostgreSQL");
    }

    const start = performance.now();
    try {
      if (args.readOnly) {
        await client.query("BEGIN TRANSACTION READ ONLY");
      }
      const res = await client.query(args.sql, args.params);
      if (args.readOnly) {
        await client.query("COMMIT");
      }
      const durationMs = Math.round((performance.now() - start) * 100) / 100;
      const columns = (res.fields ?? []).map((f) => f.name);
      const rows = normalizeRows(res.rows);
      const rowCount =
        typeof res.rowCount === "number" ? res.rowCount : rows.length;

      return {
        columns,
        rows,
        rowCount,
        durationMs,
        command: res.command ?? "",
      };
    } catch (err) {
      if (args.readOnly) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      throw PluginError.fromError(err, "PostgreSQL query failed");
    } finally {
      await client.end().catch(() => undefined);
    }
  };

  return { query };
}

export const pgClient = {
  quoteIdentifier,
  resolveConnectionConfig,
  createDefaultRunner,
};
