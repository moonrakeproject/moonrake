import { z } from "zod";
import { clickhouseClient } from "../../clickhouse_client.ts";
import { clickhouse } from "../../component.ts";
import { queryResultSchema } from "./query.ts";

export const execute = clickhouse.mutation
  .role("editor")
  .displayName("Execute SQL Statement")
  .description("Execute a mutating DDL or DML SQL statement against ClickHouse")
  .input(
    z.object({
      sql: z.string().min(1).describe("SQL statement to execute"),
      database: z.string().optional().describe("Optional target database"),
    }),
  )
  .output(queryResultSchema)
  .handler(async ({ ctx, input }) =>
    clickhouseClient.execute({
      connection: ctx.connection,
      client: ctx.client,
      sql: input.sql,
      database: input.database,
      signal: ctx.signal,
    }),
  );
