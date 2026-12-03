/** Tests what the one safe reader of working files reads, and what it refuses. */
import { realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanTemporaries, createTemporaryDir } from "../testing";
import { BINARY_SNIFF_BYTES } from "./limits";
import { readWorkingFile } from "./safe-open";

afterAll(cleanTemporaries);

const MIB = 1024 * 1024;

describe("readWorkingFile", () => {
  it("reads at most the first 8 KiB of a file over the cap, to tell whether it is binary", async () => {
    const root = realpathSync(createTemporaryDir("safe-open-"));
    writeFileSync(join(root, "text.txt"), "x".repeat(2 * MIB));
    const binary = Buffer.alloc(2 * MIB, 0x61);
    binary[100] = 0;
    writeFileSync(join(root, "data.bin"), binary);

    expect(await readWorkingFile(root, "text.txt", MIB)).toEqual({
      kind: "omitted",
      reason: "tooLarge",
      binary: false,
      readBytes: BINARY_SNIFF_BYTES,
    });
    expect(await readWorkingFile(root, "data.bin", MIB)).toMatchObject({
      reason: "tooLarge",
      binary: true,
      readBytes: BINARY_SNIFF_BYTES,
    });
  });

  it("reads a file under the cap whole, and a link as its target text", async () => {
    const root = realpathSync(createTemporaryDir("safe-open-"));
    writeFileSync(join(root, "small.txt"), "small\n");
    symlinkSync("/etc/passwd", join(root, "link"));

    const small = await readWorkingFile(root, "small.txt", MIB);
    const link = await readWorkingFile(root, "link", MIB);

    expect(small.kind === "file" ? Buffer.from(small.bytes).toString() : small).toBe("small\n");
    expect(link.kind === "link" ? Buffer.from(link.target).toString() : link).toBe("/etc/passwd");
  });

  it("refuses a FIFO without opening it, and a file reached through a linked folder", async () => {
    const root = realpathSync(createTemporaryDir("safe-open-"));
    const outside = realpathSync(createTemporaryDir("safe-open-outside-"));
    writeFileSync(join(outside, "secret.txt"), "secret\n");
    symlinkSync(outside, join(root, "folder"));
    Bun.spawnSync(["mkfifo", join(root, "pipe")]);

    expect(await readWorkingFile(root, "pipe", MIB)).toMatchObject({
      kind: "omitted",
      binary: true,
    });
    expect(await readWorkingFile(root, "folder/secret.txt", MIB)).toMatchObject({
      kind: "omitted",
      binary: true,
    });
  });
});
