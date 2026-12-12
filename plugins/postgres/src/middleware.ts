import { postgres } from "./component.ts";
import {
  type K8sJobsClient,
  type K8sJobsClientFactory,
  k8sJobs,
} from "./k8s_jobs.ts";
import { type PgQueryResult, type PgRunner, pgClient } from "./pg_client.ts";

export interface RunPgQueryArgs {
  readonly sql: string;
  readonly params?: readonly unknown[];
  readonly readOnly: boolean;
}

export interface PostgresMiddlewareArgs {
  readonly pgRunner?: PgRunner;
  readonly jobsClient?: K8sJobsClient;
  readonly jobsClientFactory?: K8sJobsClientFactory;
}

export function createPostgresMiddleware(args: PostgresMiddlewareArgs = {}) {
  const runner = args.pgRunner ?? pgClient.createDefaultRunner();
  const explicitJobsClient = args.jobsClient;
  const resolveJobsClient: K8sJobsClientFactory =
    args.jobsClientFactory ??
    (explicitJobsClient !== undefined
      ? () => explicitJobsClient
      : () => k8sJobs.getClient());

  const withPg = postgres.use(async ({ ctx, next }) => {
    const query = (queryArgs: RunPgQueryArgs): Promise<PgQueryResult> =>
      runner.query({
        connection: ctx.connection,
        sql: queryArgs.sql,
        params: queryArgs.params,
        readOnly: queryArgs.readOnly,
        signal: ctx.signal,
      });

    return next({ pg: { query } });
  });

  const withK8sJobs = postgres.use(async ({ next }) =>
    next({ jobs: resolveJobsClient() }),
  );

  return { withPg, withK8sJobs };
}

export type WithPg = ReturnType<typeof createPostgresMiddleware>["withPg"];
export type WithK8sJobs = ReturnType<
  typeof createPostgresMiddleware
>["withK8sJobs"];
