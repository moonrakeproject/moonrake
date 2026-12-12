import { createHash, createHmac } from "node:crypto";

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
  readonly fetchFn?: typeof fetch;
  readonly signal?: AbortSignal;
}

export interface SignRequestArgs {
  readonly method: string;
  readonly url: URL;
  readonly region: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly now?: Date;
}

export interface SignedRequestHeaders {
  readonly headers: Record<string, string>;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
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

export interface S3ClientErrorArgs {
  readonly message: string;
  readonly status: number;
  readonly code?: string;
}

export class S3ClientError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(args: S3ClientErrorArgs) {
    super(args.message);
    this.name = "S3ClientError";
    this.status = args.status;
    this.code = args.code;
  }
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
}

function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeCanonicalPath(pathname: string): string {
  if (pathname.length === 0 || pathname === "/") {
    return "/";
  }
  const normalized = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return normalized
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<readonly [string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  pairs.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  // YYYY-MM-DDTHH:mm:ss.sssZ -> YYYYMMDDTHHMMSSZ
  const dateStamp = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}`;
  const timeStamp = `${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

function signRequest(args: SignRequestArgs): SignedRequestHeaders {
  const now = args.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = sha256Hex(args.body ?? new Uint8Array(0));
  const method = args.method.toUpperCase();

  const headerMap = new Map<string, string>();
  if (args.headers !== undefined) {
    for (const [rawKey, rawVal] of Object.entries(args.headers)) {
      headerMap.set(rawKey.toLowerCase(), rawVal.trim().replace(/\s+/g, " "));
    }
  }
  headerMap.set("host", args.url.host);
  headerMap.set("x-amz-content-sha256", payloadHash);
  headerMap.set("x-amz-date", amzDate);

  const sortedNames = [...headerMap.keys()].sort();
  const canonicalHeaders = `${sortedNames
    .map((name) => `${name}:${headerMap.get(name) ?? ""}`)
    .join("\n")}\n`;
  const signedHeaders = sortedNames.join(";");

  const canonicalUri = encodeCanonicalPath(args.url.pathname);
  const canonicalQuery = buildCanonicalQueryString(args.url.searchParams);

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${args.region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${args.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, args.region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization = `AWS4-HMAC-SHA256 Credential=${args.accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const outHeaders: Record<string, string> = {};
  for (const [key, value] of headerMap.entries()) {
    if (key === "host") continue;
    outHeaders[key] = value;
  }
  outHeaders["authorization"] = authorization;

  return {
    headers: outHeaders,
    canonicalRequest,
    stringToSign,
    signature,
  };
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlTag(xml: string, tag: string): string | undefined {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`);
  const match = re.exec(xml);
  if (!match || match[1] === undefined) {
    return undefined;
  }
  return unescapeXml(match[1]);
}

function extractXmlBlocks(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g");
  const blocks: string[] = [];
  let match = re.exec(xml);
  while (match !== null) {
    if (match[1] !== undefined) {
      blocks.push(match[1]);
    }
    match = re.exec(xml);
  }
  return blocks;
}

function encodeObjectPath(bucket: string, key?: string): string {
  const encodedBucket = encodeRfc3986(bucket);
  if (key === undefined || key.length === 0) {
    return `/${encodedBucket}`;
  }
  const encodedKey = key
    .split("/")
    .map((part) => encodeRfc3986(part))
    .join("/");
  return `/${encodedBucket}/${encodedKey}`;
}

function toArrayBufferBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(bytes.byteLength);
  const view = new Uint8Array(buf);
  view.set(bytes);
  return view;
}

function parseS3Error(xml: string, status: number): S3ClientError {
  const code = extractXmlTag(xml, "Code");
  const message =
    extractXmlTag(xml, "Message") ??
    (xml.trim().length > 0
      ? xml.trim()
      : `S3 request failed with status ${status}`);
  return new S3ClientError({ message, status, code });
}

function create(args: CreateS3ClientArgs): S3Client {
  const baseEndpoint = args.endpoint.replace(/\/+$/, "");
  const fetchFn = args.fetchFn ?? fetch;

  const send = async (reqArgs: {
    method: string;
    path: string;
    query?: Readonly<Record<string, string | undefined>>;
    headers?: Readonly<Record<string, string>>;
    body?: Uint8Array;
  }): Promise<Response> => {
    const url = new URL(`${baseEndpoint}${reqArgs.path}`);
    if (reqArgs.query !== undefined) {
      for (const [k, v] of Object.entries(reqArgs.query)) {
        if (v !== undefined) {
          url.searchParams.set(k, v);
        }
      }
    }

    const signed = signRequest({
      method: reqArgs.method,
      url,
      region: args.region,
      accessKeyId: args.accessKeyId,
      secretAccessKey: args.secretAccessKey,
      headers: reqArgs.headers,
      body: reqArgs.body,
    });

    const response = await fetchFn(url.toString(), {
      method: reqArgs.method,
      headers: signed.headers,
      body:
        reqArgs.body !== undefined
          ? toArrayBufferBytes(reqArgs.body)
          : undefined,
      signal: args.signal,
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw parseS3Error(errorText, response.status);
    }

    return response;
  };

  const listBuckets = async (): Promise<ListBucketsResult> => {
    const res = await send({ method: "GET", path: "/" });
    const xml = await res.text();
    const bucketBlocks = extractXmlBlocks(xml, "Bucket");
    const buckets: S3Bucket[] = [];
    for (const block of bucketBlocks) {
      const name = extractXmlTag(block, "Name");
      if (!name) continue;
      const creationDate = extractXmlTag(block, "CreationDate") ?? "";
      buckets.push({ name, creationDate });
    }
    return { buckets };
  };

  const createBucket = async (
    bucketArgs: BucketArgs,
  ): Promise<{ readonly bucket: string; readonly created: true }> => {
    await send({
      method: "PUT",
      path: encodeObjectPath(bucketArgs.bucket),
    });
    return { bucket: bucketArgs.bucket, created: true };
  };

  const deleteBucket = async (
    bucketArgs: BucketArgs,
  ): Promise<{ readonly bucket: string; readonly deleted: true }> => {
    await send({
      method: "DELETE",
      path: encodeObjectPath(bucketArgs.bucket),
    });
    return { bucket: bucketArgs.bucket, deleted: true };
  };

  const listObjects = async (
    listArgs: ListObjectsArgs,
  ): Promise<ListObjectsResult> => {
    const prefix = listArgs.prefix ?? "";
    const delimiter = listArgs.delimiter ?? "/";
    const res = await send({
      method: "GET",
      path: encodeObjectPath(listArgs.bucket),
      query: {
        "list-type": "2",
        prefix: prefix.length > 0 ? prefix : undefined,
        delimiter: delimiter.length > 0 ? delimiter : undefined,
        "max-keys":
          listArgs.maxKeys !== undefined ? String(listArgs.maxKeys) : undefined,
        "continuation-token": listArgs.continuationToken,
      },
    });
    const xml = await res.text();

    const objects: S3ObjectEntry[] = [];
    for (const block of extractXmlBlocks(xml, "Contents")) {
      const key = extractXmlTag(block, "Key");
      if (!key) continue;
      const sizeRaw = extractXmlTag(block, "Size") ?? "0";
      const size = Number.parseInt(sizeRaw, 10);
      const lastModified = extractXmlTag(block, "LastModified") ?? "";
      const etag = (extractXmlTag(block, "ETag") ?? "").replace(/^"|"$/g, "");
      objects.push({
        key,
        size: Number.isFinite(size) ? size : 0,
        lastModified,
        etag,
      });
    }

    const prefixes: string[] = [];
    for (const block of extractXmlBlocks(xml, "CommonPrefixes")) {
      const p = extractXmlTag(block, "Prefix");
      if (p) {
        prefixes.push(p);
      }
    }

    const isTruncated =
      (extractXmlTag(xml, "IsTruncated") ?? "false").toLowerCase() === "true";
    const nextContinuationToken = extractXmlTag(xml, "NextContinuationToken");

    return {
      bucket: listArgs.bucket,
      prefix,
      delimiter,
      objects,
      prefixes,
      isTruncated,
      ...(nextContinuationToken !== undefined ? { nextContinuationToken } : {}),
    };
  };

  const putObject = async (
    putArgs: PutObjectArgs,
  ): Promise<PutObjectResult> => {
    const contentType = putArgs.contentType ?? "application/octet-stream";
    const res = await send({
      method: "PUT",
      path: encodeObjectPath(putArgs.bucket, putArgs.key),
      headers: {
        "content-type": contentType,
      },
      body: putArgs.body,
    });
    const etag = (res.headers.get("etag") ?? "").replace(/^"|"$/g, "");
    return {
      bucket: putArgs.bucket,
      key: putArgs.key,
      etag,
      size: putArgs.body.byteLength,
    };
  };

  const getObjectStream = async (
    getArgs: ObjectKeyArgs,
  ): Promise<GetObjectStreamResult> => {
    const res = await send({
      method: "GET",
      path: encodeObjectPath(getArgs.bucket, getArgs.key),
    });

    const contentType =
      res.headers.get("content-type") ?? "application/octet-stream";
    const lengthHeader = res.headers.get("content-length");
    const parsedLength =
      lengthHeader !== null ? Number.parseInt(lengthHeader, 10) : undefined;
    const contentLength =
      parsedLength !== undefined && Number.isFinite(parsedLength)
        ? parsedLength
        : undefined;
    const etag = (res.headers.get("etag") ?? "").replace(/^"|"$/g, "");

    const bodyStream = res.body;
    const stream: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        if (bodyStream === null) {
          const fallback = new Uint8Array(await res.arrayBuffer());
          if (fallback.byteLength > 0) {
            yield fallback;
          }
          return;
        }
        const reader = bodyStream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value !== undefined && value.byteLength > 0) {
              yield value;
            }
          }
        } finally {
          reader.releaseLock();
        }
      },
    };

    return {
      contentType,
      ...(contentLength !== undefined ? { contentLength } : {}),
      etag,
      stream,
    };
  };

  const deleteObject = async (
    delArgs: ObjectKeyArgs,
  ): Promise<{
    readonly bucket: string;
    readonly key: string;
    readonly deleted: true;
  }> => {
    await send({
      method: "DELETE",
      path: encodeObjectPath(delArgs.bucket, delArgs.key),
    });
    return {
      bucket: delArgs.bucket,
      key: delArgs.key,
      deleted: true,
    };
  };

  return {
    listBuckets,
    createBucket,
    deleteBucket,
    listObjects,
    putObject,
    getObjectStream,
    deleteObject,
  };
}

export const s3Client = {
  create,
  signRequest,
};
