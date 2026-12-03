/**
 * The one function that reads a checkout's working files for a diff. No
 * working-tree byte reaches an answer unless this function read it.
 *
 * A file can be swapped while it is read: a regular file replaced by a link
 * to a secret outside the checkout, or a parent directory replaced by such a
 * link. So the file is opened without following a final link, and the open
 * descriptor itself is checked: it must be a regular file, and it must be the
 * file at the expected path inside the checkout. Only then are its bytes read,
 * from that descriptor. A path that fails any check is not read.
 *
 * Node offers no `openat` and no `F_GETPATH`. So:
 *
 * - On Linux the kernel names the descriptor's file, which anchors the check.
 * - Elsewhere, as on macOS, the path's real path and its device and inode are
 *   compared with the descriptor once, after the open and before the read:
 *   that narrows the window for a swapped path, it does not close it.
 * - A link is never opened: its target text is read only while its parent
 *   folder's real path is the folder itself, before and after `readlink`.
 *
 * Nor is a read atomic: a file that grows while it is read is reported as
 * `changed`, but a write in place that keeps or shortens its length is not
 * seen.
 */
import { constants } from "node:fs";
import { lstat, open, readlink, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BINARY_SNIFF_BYTES } from "./limits";

/** What one working file holds, as far as a diff may use it. */
export type WorkingFile =
  /** The path is gone, or a parent of it is no longer a directory. */
  | { readonly kind: "missing" }
  /** A directory is where the file was; the files under it are listed on their own. */
  | { readonly kind: "directory" }
  /** A symbolic link, never followed: its target text. */
  | { readonly kind: "link"; readonly target: Uint8Array }
  | { readonly kind: "file"; readonly executable: boolean; readonly bytes: Uint8Array }
  /**
   * A file whose content is left out: a FIFO, a socket, a device or a file
   * that failed a check is `binary`; a file over the size cap is `tooLarge`,
   * and `binary` when its first bytes hold a NUL.
   */
  | {
      readonly kind: "omitted";
      readonly reason: "binary" | "tooLarge";
      readonly binary: boolean;
      /** How many bytes were read to tell whether it is binary: at most `BINARY_SNIFF_BYTES`. */
      readonly readBytes: number;
    }
  /** The file grew while it was read, so the bytes read are not one version of it. */
  | { readonly kind: "changed" };

const OMITTED_BINARY: WorkingFile = {
  kind: "omitted",
  reason: "binary",
  binary: true,
  readBytes: 0,
};

const isGone = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * Checks that the open descriptor `fd` is the file at `path`, with no link on
 * the way. On Linux the kernel names the descriptor's file; elsewhere the
 * path must resolve to itself and to the descriptor's device and inode.
 */
const isDescriptorAt = async (
  fd: number,
  path: string,
  opened: { readonly dev: number; readonly ino: number },
): Promise<boolean> => {
  if (process.platform === "linux") return (await readlink(`/proc/self/fd/${String(fd)}`)) === path;
  if ((await realpath(path)) !== path) return false;
  const current = await stat(path);
  return current.dev === opened.dev && current.ino === opened.ino;
};

/**
 * Reads the working file at `relativePath` under `root`, which must be a real
 * path. A regular file over `maxBytes` is `tooLarge`; only its first
 * `BINARY_SNIFF_BYTES` (at most `maxBytes`) are read, to tell whether it is
 * binary. Never fails: a file that cannot be read safely is `omitted` as
 * binary, and one that grew while it was read is `changed`.
 */
export const readWorkingFile = async (
  root: string,
  relativePath: string,
  maxBytes: number,
): Promise<WorkingFile> => {
  const path = join(root, relativePath);
  try {
    const entry = await lstat(path);
    if (entry.isSymbolicLink()) {
      // A link's target is text, not content, but it is still read only when
      // its parent is the directory it should be.
      if ((await realpath(dirname(path))) !== dirname(path)) return OMITTED_BINARY;
      const target = await readlink(path, { encoding: "buffer" });
      if ((await realpath(dirname(path))) !== dirname(path)) return OMITTED_BINARY;
      return { kind: "link", target };
    }
    if (entry.isDirectory()) return { kind: "directory" };
    if (!entry.isFile()) return OMITTED_BINARY;
  } catch (error) {
    return isGone(error) ? { kind: "missing" } : OMITTED_BINARY;
  }
  let handle;
  try {
    // O_NONBLOCK keeps a file swapped for a FIFO since the lstat from
    // blocking the open; the fstat below then refuses it.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return isGone(error) ? { kind: "missing" } : OMITTED_BINARY;
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !(await isDescriptorAt(handle.fd, path, opened))) return OMITTED_BINARY;
    const oversized = opened.size > maxBytes;
    // One byte past the size shows a file that grew while it was read.
    const buffer = Buffer.alloc(
      oversized ? Math.min(BINARY_SNIFF_BYTES, maxBytes) : opened.size + 1,
    );
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    if (oversized)
      return {
        kind: "omitted",
        reason: "tooLarge",
        binary: buffer.subarray(0, filled).includes(0),
        readBytes: filled,
      };
    if (filled > opened.size) return { kind: "changed" };
    // Git keeps only the owner's execute bit.
    return {
      kind: "file",
      executable: (opened.mode & 0o100) !== 0,
      bytes: buffer.subarray(0, filled),
    };
  } catch {
    return OMITTED_BINARY;
  } finally {
    await handle.close();
  }
};
