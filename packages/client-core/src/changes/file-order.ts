/**
 * The order a checkout's Changed Files are drawn in, and which of them start
 * folded (spec 17 §Change views, Files).
 */
import type { ChangedFile } from "@hercule/contract";

/**
 * Returns `files` ordered by path, compared by UTF-16 code unit so the order
 * is the same on every machine and in every locale. The file list and the
 * diffs below it draw in this one order, so stepping with j and k follows
 * the list.
 */
export const orderChangedFiles = <File extends ChangedFile>(
  files: readonly File[],
): readonly File[] => files.toSorted((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

/** The most changed lines a file may have and still start unfolded. */
const MAX_UNFOLDED_LINES = 400;

/** The names of the lockfiles of common package managers, which nobody reads line by line. */
const LOCKFILE_NAMES: ReadonlySet<string> = new Set([
  "bun.lock",
  "bun.lockb",
  "Cargo.lock",
  "composer.lock",
  "Gemfile.lock",
  "go.sum",
  "package-lock.json",
  "pnpm-lock.yaml",
  "poetry.lock",
  "uv.lock",
  "yarn.lock",
]);

/**
 * A file name that marks generated or minified output: `routeTree.gen.ts`,
 * `schema.generated.ts`, `app.min.js`.
 */
const GENERATED_NAME = /\.(?:gen|generated|min)\.[^./]+$/;

/**
 * Checks whether `file` starts folded: it changes more than 400 lines, or
 * it is a lockfile or a generated file. Its header still shows, and one
 * press unfolds it.
 */
export const startsFolded = (file: ChangedFile): boolean => {
  if (file.additions + file.deletions > MAX_UNFOLDED_LINES) return true;
  const name = file.path.slice(file.path.lastIndexOf("/") + 1);
  return LOCKFILE_NAMES.has(name) || GENERATED_NAME.test(name);
};
