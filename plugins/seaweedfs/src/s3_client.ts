import {
  S3Client as AwsS3Client,
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from "@aws-sdk/client-s3";

export interface S3Bucket {
  readonly name: string;
  readonly creationDate: string;
}

export interface S3ObjectEntry {
  readonly key: string;
  readonly size: number;
  readonly lastModified: string;
  readonly etag: string;
}

export interface ListBucketsResult {
  readonly buckets: readonly S3Bucket[];
}

export interface ListObjectsResult {
  readonly bucket: string;
  readonly prefix: string;
  readonly delimiter: string;
  readonly objects: readonly S3ObjectEntry[];
  readonly prefixes: readonly string[];
  readonly isTruncated: boolean;
  readonly nextContinuationToken?: string;
}

export interface PutObjectResult {
  readonly bucket: string;
  readonly key: string;
  readonly etag: string;
  readonly size: number;
}

export interface GetObjectStreamResult {
  readonly contentType: string;
  readonly contentLength?: number;
  readonly etag: string;
  readonly stream: AsyncIterable<Uint8Array>;
}

export interface CreateS3ClientArgs {
  readonly endpoint: string;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly signal?: AbortSignal;
}

export interface BucketArgs {
  readonly bucket: string;
}

export interface ListObjectsArgs {
  readonly bucket: string;
  readonly prefix?: string;
  readonly delimiter?: string;
  readonly maxKeys?: number;
  readonly continuationToken?: string;
}

export interface PutObjectArgs {
  readonly bucket: string;
  readonly key: string;
  readonly body: Uint8Array;
  readonly contentType?: string;
}

export interface ObjectKeyArgs {
  readonly bucket: string;
  readonly key: string;
}

export interface S3Client {
  readonly listBuckets: () => Promise<ListBucketsResult>;
  readonly createBucket: (
    args: BucketArgs,
  ) => Promise<{ readonly bucket: string; readonly created: true }>;
  readonly deleteBucket: (
    args: BucketArgs,
  ) => Promise<{ readonly bucket: string; readonly deleted: true }>;
  readonly listObjects: (args: ListObjectsArgs) => Promise<ListObjectsResult>;
  readonly putObject: (args: PutObjectArgs) => Promise<PutObjectResult>;
  readonly getObjectStream: (
    args: ObjectKeyArgs,
  ) => Promise<GetObjectStreamResult>;
  readonly deleteObject: (args: ObjectKeyArgs) => Promise<{
    readonly bucket: string;
    readonly key: string;
    readonly deleted: true;
  }>;
  readonly destroy: () => void;
}

function stripQuotes(value: string | undefined): string {
  return (value ?? "").replace(/^"|"$/g, "");
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    Symbol.asyncIterator in value &&
    typeof value[Symbol.asyncIterator] === "function"
  );
}

function toUint8Array(chunk: unknown): Uint8Array | undefined {
  if (chunk instanceof Uint8Array) {
    return chunk.byteLength > 0 ? chunk : undefined;
  }
  if (typeof chunk === "string" && chunk.length > 0) {
    return Buffer.from(chunk, "utf8");
  }
  return undefined;
}

async function* streamBodyChunks(body: unknown): AsyncIterable<Uint8Array> {
  if (body === undefined || body === null) {
    return;
  }
  if (isAsyncIterable(body)) {
    for await (const rawChunk of body) {
      const bytes = toUint8Array(rawChunk);
      if (bytes !== undefined) {
        yield bytes;
      }
    }
    return;
  }
  if (
    typeof body === "object" &&
    "transformToByteArray" in body &&
    typeof body.transformToByteArray === "function"
  ) {
    const bytes: unknown = await body.transformToByteArray();
    const normalized = toUint8Array(bytes);
    if (normalized !== undefined) {
      yield normalized;
    }
  }
}

function create(args: CreateS3ClientArgs): S3Client {
  const client = new AwsS3Client({
    endpoint: args.endpoint.replace(/\/+$/, ""),
    region: args.region,
    forcePathStyle: true,
    requestChecksumCalculation: "WHEN_REQUIRED",
    responseChecksumValidation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: args.accessKeyId,
      secretAccessKey: args.secretAccessKey,
    },
  });

  const requestOptions =
    args.signal !== undefined ? { abortSignal: args.signal } : undefined;

  const listBuckets = async (): Promise<ListBucketsResult> => {
    const res = await client.send(new ListBucketsCommand({}), requestOptions);
    const buckets: S3Bucket[] = [];
    for (const bucket of res.Buckets ?? []) {
      if (!bucket.Name) continue;
      buckets.push({
        name: bucket.Name,
        creationDate: bucket.CreationDate?.toISOString() ?? "",
      });
    }
    return { buckets };
  };

  const createBucket = async (
    bucketArgs: BucketArgs,
  ): Promise<{ readonly bucket: string; readonly created: true }> => {
    await client.send(
      new CreateBucketCommand({ Bucket: bucketArgs.bucket }),
      requestOptions,
    );
    return { bucket: bucketArgs.bucket, created: true };
  };

  const deleteBucket = async (
    bucketArgs: BucketArgs,
  ): Promise<{ readonly bucket: string; readonly deleted: true }> => {
    await client.send(
      new DeleteBucketCommand({ Bucket: bucketArgs.bucket }),
      requestOptions,
    );
    return { bucket: bucketArgs.bucket, deleted: true };
  };

  const listObjects = async (
    listArgs: ListObjectsArgs,
  ): Promise<ListObjectsResult> => {
    const prefix = listArgs.prefix ?? "";
    const delimiter = listArgs.delimiter ?? "/";
    const res = await client.send(
      new ListObjectsV2Command({
        Bucket: listArgs.bucket,
        ...(prefix.length > 0 ? { Prefix: prefix } : {}),
        ...(delimiter.length > 0 ? { Delimiter: delimiter } : {}),
        ...(listArgs.maxKeys !== undefined
          ? { MaxKeys: listArgs.maxKeys }
          : {}),
        ...(listArgs.continuationToken !== undefined
          ? { ContinuationToken: listArgs.continuationToken }
          : {}),
      }),
      requestOptions,
    );

    const objects: S3ObjectEntry[] = [];
    for (const item of res.Contents ?? []) {
      if (!item.Key) continue;
      objects.push({
        key: item.Key,
        size: item.Size ?? 0,
        lastModified: item.LastModified?.toISOString() ?? "",
        etag: stripQuotes(item.ETag),
      });
    }

    const prefixes: string[] = [];
    for (const entry of res.CommonPrefixes ?? []) {
      if (entry.Prefix) {
        prefixes.push(entry.Prefix);
      }
    }

    return {
      bucket: listArgs.bucket,
      prefix,
      delimiter,
      objects,
      prefixes,
      isTruncated: res.IsTruncated ?? false,
      ...(res.NextContinuationToken !== undefined
        ? { nextContinuationToken: res.NextContinuationToken }
        : {}),
    };
  };

  const putObject = async (
    putArgs: PutObjectArgs,
  ): Promise<PutObjectResult> => {
    const contentType = putArgs.contentType ?? "application/octet-stream";
    const res = await client.send(
      new PutObjectCommand({
        Bucket: putArgs.bucket,
        Key: putArgs.key,
        Body: putArgs.body,
        ContentType: contentType,
      }),
      requestOptions,
    );
    return {
      bucket: putArgs.bucket,
      key: putArgs.key,
      etag: stripQuotes(res.ETag),
      size: putArgs.body.byteLength,
    };
  };

  const getObjectStream = async (
    getArgs: ObjectKeyArgs,
  ): Promise<GetObjectStreamResult> => {
    const res = await client.send(
      new GetObjectCommand({
        Bucket: getArgs.bucket,
        Key: getArgs.key,
      }),
      requestOptions,
    );
    return {
      contentType: res.ContentType ?? "application/octet-stream",
      ...(res.ContentLength !== undefined
        ? { contentLength: res.ContentLength }
        : {}),
      etag: stripQuotes(res.ETag),
      stream: streamBodyChunks(res.Body),
    };
  };

  const deleteObject = async (
    delArgs: ObjectKeyArgs,
  ): Promise<{
    readonly bucket: string;
    readonly key: string;
    readonly deleted: true;
  }> => {
    await client.send(
      new DeleteObjectCommand({
        Bucket: delArgs.bucket,
        Key: delArgs.key,
      }),
      requestOptions,
    );
    return {
      bucket: delArgs.bucket,
      key: delArgs.key,
      deleted: true,
    };
  };

  const destroy = (): void => {
    client.destroy();
  };

  return {
    listBuckets,
    createBucket,
    deleteBucket,
    listObjects,
    putObject,
    getObjectStream,
    deleteObject,
    destroy,
  };
}

export const s3Client = {
  create,
};
