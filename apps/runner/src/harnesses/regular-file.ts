/**
 * Reads a file another process may change, replace or remove at any time, such
 * as one a harness wrote or an agent looked at.
 */
import { constants, type BigIntStats } from "node:fs";
import { open } from "node:fs/promises";

/** How many bytes `readRegularFileBytes` asks for in one read. */
const READ_CHUNK = 64 * 1024;

/**
 * Reads at most `limit` bytes from the start of the regular file at `path`.
 * `isTruncated` is true when the file has more bytes than that. Fails (the
 * promise rejects) when the file cannot be opened, is a link, or is not a
 * regular file.
 *
 * The file is opened without following a link, so that a link put in its
 * place cannot send the read to another file. It is opened without blocking,
 * so that a FIFO put in its place cannot hang the runner: opening a FIFO for
 * reading otherwise waits for a writer. Whether it is a regular file is
 * checked on the open descriptor, which cannot change under the check. The
 * read stops one byte after the limit, so a file that grows or lies about its
 * size cannot make it read more. `stat` is the open file's, for a caller that
 * checks its number of names.
 */
export const readRegularFileBytes = async (
  path: string,
  limit: number,
): Promise<{
  readonly bytes: Buffer;
  readonly isTruncated: boolean;
  readonly stat: BigIntStats;
}> => {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    // Opening a link with O_NOFOLLOW fails with a message about "too many
    // symbolic links", which names the cause badly.
    throw (error as NodeJS.ErrnoException).code === "ELOOP" ? new Error("it is a link") : error;
  });
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw new Error("it is not a regular file");
    const chunks: Array<Buffer> = [];
    let length = 0;
    while (length <= limit) {
      const chunk = Buffer.alloc(Math.min(READ_CHUNK, limit + 1 - length));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      length += bytesRead;
    }
    return { bytes: Buffer.concat(chunks).subarray(0, limit), isTruncated: length > limit, stat };
  } finally {
    await file.close();
  }
};

/** Reads the start of a regular file like `readRegularFileBytes`, and returns it as UTF-8 text. */
export const readRegularFile = async (
  path: string,
  limit: number,
): Promise<{ readonly text: string; readonly isTruncated: boolean }> => {
  const { bytes, isTruncated } = await readRegularFileBytes(path, limit);
  return { text: bytes.toString("utf8"), isTruncated };
};
