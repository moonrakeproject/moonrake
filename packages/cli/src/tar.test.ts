import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { MAX_GUNZIP_BYTES, tar } from "./tar.ts";
import { CliError } from "./types.ts";

const TAR_BLOCK_SIZE = 512;

function buildRawTarHeader(args: {
  name: string;
  sizeField: string;
  typeFlag?: number;
}): Buffer {
  const header = Buffer.alloc(TAR_BLOCK_SIZE, 0);
  header.write(args.name, 0, 100, "utf8");
  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(args.sizeField, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header[156] = args.typeFlag ?? 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  return header;
}

describe("tar.readTarGzEntries", () => {
  it("round-trips valid tar.gz archives including empty, binary, and prefixed paths", () => {
    const longPath = `${"nested-directory-segment/".repeat(5)}deep-file.txt`;
    const binaryPayload = Buffer.from([0x00, 0x01, 0xfe, 0xff, 0x42]);
    const archive = tar.createTarGz({
      entries: [
        { path: "hello.txt", content: "hello world" },
        { path: "empty.txt", content: "" },
        { path: "bin/data.bin", content: binaryPayload },
        { path: longPath, content: "deep content" },
      ],
    });

    const entries = tar.readTarGzEntries({ data: archive });
    assert.equal(entries.size, 4);
    assert.equal(entries.get("hello.txt")?.toString("utf8"), "hello world");
    assert.equal(entries.get("empty.txt")?.length, 0);
    assert.deepEqual(entries.get("bin/data.bin"), binaryPayload);
    assert.equal(entries.get(longPath)?.toString("utf8"), "deep content");
  });

  it("handles blank octal size fields as zero-length entries", () => {
    const header = buildRawTarHeader({
      name: "blank-size.txt",
      sizeField: "           \0",
    });
    const tarBuf = Buffer.concat([header, Buffer.alloc(TAR_BLOCK_SIZE * 2, 0)]);
    const entries = tar.readTarGzEntries({ data: gzipSync(tarBuf) });
    assert.equal(entries.size, 1);
    assert.equal(entries.get("blank-size.txt")?.length, 0);
  });

  it("rejects negative octal sizes with CliError instead of infinite looping", () => {
    const header = buildRawTarHeader({
      name: "negative.txt",
      sizeField: "-1000\0",
    });
    const tarBuf = Buffer.concat([header, Buffer.alloc(TAR_BLOCK_SIZE * 2, 0)]);

    assert.throws(
      () => tar.readTarGzEntries({ data: gzipSync(tarBuf) }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.match(err.message, /Invalid octal size "-1000"/);
        return true;
      },
    );
  });

  it("rejects non-octal size fields with CliError", () => {
    for (const badSize of ["888", "abc", "+100", "10a", "0x10", "10 20"]) {
      const header = buildRawTarHeader({
        name: "bad-size.txt",
        sizeField: `${badSize}\0`,
      });
      const tarBuf = Buffer.concat([
        header,
        Buffer.alloc(TAR_BLOCK_SIZE * 2, 0),
      ]);

      assert.throws(
        () => tar.readTarGzEntries({ data: gzipSync(tarBuf) }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /Invalid octal size/);
          return true;
        },
      );
    }
  });

  it("rejects truncated regular entries whose size exceeds remaining archive bytes", () => {
    // 0o1000 = 512 bytes declared, but only 100 bytes follow the header.
    const header = buildRawTarHeader({
      name: "truncated.txt",
      sizeField: "00000001000\0",
    });
    const tarBuf = Buffer.concat([header, Buffer.alloc(100, 0x41)]);

    assert.throws(
      () => tar.readTarGzEntries({ data: gzipSync(tarBuf) }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.match(
          err.message,
          /Truncated or invalid tar entry "truncated\.txt"/,
        );
        return true;
      },
    );
  });

  it("rejects oversized valid octal sizes on non-regular entries", () => {
    const header = buildRawTarHeader({
      name: "huge-dir",
      sizeField: "77777777777\0",
      typeFlag: 0x35, // directory
    });
    const tarBuf = Buffer.concat([header, Buffer.alloc(TAR_BLOCK_SIZE * 2, 0)]);

    assert.throws(
      () => tar.readTarGzEntries({ data: gzipSync(tarBuf) }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.match(err.message, /Truncated or invalid tar entry "huge-dir"/);
        return true;
      },
    );
  });

  it("caps decompressed output size and wraps limit errors in CliError", () => {
    assert.equal(MAX_GUNZIP_BYTES, 128 * 1024 * 1024);

    // Highly compressible payload: 64 KiB of zeroes compresses to < 200 bytes.
    const gzipBomb = gzipSync(Buffer.alloc(64 * 1024, 0), { level: 9 });
    assert.ok(gzipBomb.length < 1024);

    assert.throws(
      () =>
        tar.readTarGzEntries({
          data: gzipBomb,
          maxOutputLength: 4096,
        }),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.match(
          err.message,
          /exceeds maximum allowed size \(4096 bytes\)/,
        );
        return true;
      },
    );

    // When the archive fits within maxOutputLength, reading succeeds.
    const smallArchive = tar.createTarGz({
      entries: [{ path: "ok.txt", content: "ok" }],
    });
    const entries = tar.readTarGzEntries({
      data: smallArchive,
      maxOutputLength: 4096,
    });
    assert.equal(entries.get("ok.txt")?.toString("utf8"), "ok");
  });

  it("rejects invalid maxOutputLength values with CliError", () => {
    const archive = tar.createTarGz({
      entries: [{ path: "ok.txt", content: "ok" }],
    });
    for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () =>
          tar.readTarGzEntries({
            data: archive,
            maxOutputLength: badLimit,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CliError);
          assert.match(err.message, /Invalid maxOutputLength/);
          return true;
        },
      );
    }
  });
});
