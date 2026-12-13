import { readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { CliError } from "./types.ts";

const TAR_BLOCK_SIZE = 512;
export const MAX_GUNZIP_BYTES = 128 * 1024 * 1024;

export interface TarEntryInput {
  path: string;
  content: Buffer | string;
  mode?: number;
}

export interface CreateTarGzArgs {
  entries: readonly TarEntryInput[];
}

export interface PackDirectoryArgs {
  dir: string;
  prefix?: string;
}

export interface ReadTarGzArgs {
  data: Buffer;
  maxOutputLength?: number;
}

function normalizeArchivePath(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (normalized.length === 0 || normalized.includes("\0")) {
    throw new CliError(`Invalid archive path "${rawPath}".`);
  }
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (seg === "..") {
      throw new CliError(
        `Archive path "${rawPath}" must not contain parent directory traversal ("..").`,
      );
    }
  }
  const cleaned = posix.normalize(normalized);
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("../")) {
    throw new CliError(`Invalid archive path "${rawPath}".`);
  }
  return cleaned;
}

function splitUstarName(entryPath: string): { name: string; prefix: string } {
  const nameBuf = Buffer.from(entryPath, "utf8");
  if (nameBuf.length <= 100) {
    return { name: entryPath, prefix: "" };
  }
  const parts = entryPath.split("/");
  for (let splitAt = parts.length - 1; splitAt > 0; splitAt--) {
    const prefix = parts.slice(0, splitAt).join("/");
    const name = parts.slice(splitAt).join("/");
    if (
      Buffer.byteLength(name, "utf8") <= 100 &&
      Buffer.byteLength(prefix, "utf8") <= 155
    ) {
      return { name, prefix };
    }
  }
  throw new CliError(
    `Archive path "${entryPath}" exceeds POSIX ustar maximum length.`,
  );
}

function writeOctal(
  buf: Buffer,
  offset: number,
  length: number,
  value: number,
): void {
  const octal = value.toString(8).padStart(length - 1, "0");
  buf.write(octal.slice(-(length - 1)), offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function buildUstarHeader(
  entryPath: string,
  size: number,
  mode: number,
): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  const { name, prefix } = splitUstarName(entryPath);

  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0); // deterministic mtime (epoch 0)

  // Checksum field filled with spaces prior to calculation.
  header.fill(0x20, 148, 156);

  // Typeflag '0' (regular file)
  header[156] = 0x30;

  // POSIX ustar magic & version
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");

  if (prefix.length > 0) {
    header.write(prefix, 345, 155, "utf8");
  }

  let checksum = 0;
  for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
    checksum += header[i] ?? 0;
  }
  const checksumStr = checksum.toString(8).padStart(6, "0");
  header.write(checksumStr, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

export function createTarGz(args: CreateTarGzArgs): Buffer {
  const normalizedEntries = args.entries.map((entry) => ({
    path: normalizeArchivePath(entry.path),
    data: Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8"),
    mode: entry.mode ?? 0o644,
  }));

  // Sort deterministically by archive path.
  normalizedEntries.sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
  );

  const chunks: Buffer[] = [];
  for (const entry of normalizedEntries) {
    chunks.push(buildUstarHeader(entry.path, entry.data.length, entry.mode));
    if (entry.data.length > 0) {
      chunks.push(entry.data);
      const remainder = entry.data.length % TAR_BLOCK_SIZE;
      if (remainder !== 0) {
        chunks.push(Buffer.alloc(TAR_BLOCK_SIZE - remainder, 0));
      }
    }
  }

  // Two 512-byte zero blocks terminate a tar archive.
  chunks.push(Buffer.alloc(TAR_BLOCK_SIZE * 2, 0));

  const tarBuffer = Buffer.concat(chunks);
  // Deterministic gzip header: mtime = 0, OS = Unix (3)
  const gzipped = gzipSync(tarBuffer, { level: 9 });
  if (gzipped.length >= 10) {
    gzipped[4] = 0;
    gzipped[5] = 0;
    gzipped[6] = 0;
    gzipped[7] = 0;
    gzipped[9] = 3;
  }
  return gzipped;
}

function collectDirectoryFiles(
  rootDir: string,
  relDir: string,
  prefix: string | undefined,
  out: TarEntryInput[],
): void {
  const currentDir = relDir.length > 0 ? join(rootDir, relDir) : rootDir;
  const dirEntries = readdirSync(currentDir, { withFileTypes: true }).sort(
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  );

  for (const entry of dirEntries) {
    const nextRel = relDir.length > 0 ? `${relDir}/${entry.name}` : entry.name;
    const fullPath = join(rootDir, nextRel);
    if (entry.isDirectory()) {
      collectDirectoryFiles(rootDir, nextRel, prefix, out);
    } else if (entry.isFile()) {
      const archivePath = prefix ? `${prefix}/${nextRel}` : nextRel;
      out.push({
        path: archivePath,
        content: readFileSync(fullPath),
      });
    }
  }
}

export function packDirectoryToTarGz(args: PackDirectoryArgs): Buffer {
  const entries: TarEntryInput[] = [];
  const normalizedPrefix = args.prefix
    ? normalizeArchivePath(args.prefix)
    : undefined;
  collectDirectoryFiles(args.dir, "", normalizedPrefix, entries);
  return createTarGz({ entries });
}

function readNullTerminatedAscii(
  buf: Buffer,
  offset: number,
  length: number,
): string {
  let end = offset;
  const max = offset + length;
  while (end < max && buf[end] !== 0) {
    end += 1;
  }
  return buf.subarray(offset, end).toString("utf8");
}

function hasErrorCode(err: unknown, code: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    err.code === code
  );
}

export function readTarGzEntries(args: ReadTarGzArgs): Map<string, Buffer> {
  const maxOutputLength = args.maxOutputLength ?? MAX_GUNZIP_BYTES;
  if (!Number.isSafeInteger(maxOutputLength) || maxOutputLength <= 0) {
    throw new CliError(`Invalid maxOutputLength "${String(maxOutputLength)}".`);
  }

  let tarBuf: Buffer;
  try {
    tarBuf = gunzipSync(args.data, { maxOutputLength });
  } catch (err: unknown) {
    if (
      hasErrorCode(err, "ERR_BUFFER_TOO_LARGE") ||
      err instanceof RangeError
    ) {
      throw new CliError(
        `Decompressed tar archive exceeds maximum allowed size (${maxOutputLength} bytes).`,
      );
    }
    throw err;
  }

  const files = new Map<string, Buffer>();
  let offset = 0;

  while (offset + TAR_BLOCK_SIZE <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + TAR_BLOCK_SIZE);
    let allZero = true;
    for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      break;
    }

    const name = readNullTerminatedAscii(header, 0, 100);
    const prefix = readNullTerminatedAscii(header, 345, 155);
    const fullName = prefix.length > 0 ? `${prefix}/${name}` : name;
    const sizeText = readNullTerminatedAscii(header, 124, 12).trim();
    if (!/^[0-7]*$/.test(sizeText)) {
      throw new CliError(`Invalid octal size "${sizeText}" in tar header.`);
    }
    const size = sizeText.length > 0 ? Number.parseInt(sizeText, 8) : 0;
    const typeFlag = header[156] ?? 0;

    offset += TAR_BLOCK_SIZE;
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      size > tarBuf.length - offset
    ) {
      throw new CliError(`Truncated or invalid tar entry "${fullName}".`);
    }

    if (typeFlag === 0x30 || typeFlag === 0) {
      const content = Buffer.from(tarBuf.subarray(offset, offset + size));
      files.set(fullName, content);
    }

    const paddedSize = Math.ceil(size / TAR_BLOCK_SIZE) * TAR_BLOCK_SIZE;
    if (!Number.isSafeInteger(paddedSize) || paddedSize < 0) {
      throw new CliError(`Truncated or invalid tar entry "${fullName}".`);
    }
    offset += paddedSize;
  }

  return files;
}

export const tar = {
  createTarGz,
  packDirectoryToTarGz,
  readTarGzEntries,
};
