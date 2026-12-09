/**
 * Tests the mapping from the paths an adapter wrote to `editedFiles`
 * (spec 19 section 4.1), on a real temporary directory, because resolving
 * symbolic links and deleted files is part of what is under test.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { RegisteredCheckout } from "../workspaces/registry";
import {
  buildSessionCheckouts,
  convertEditedFiles,
  readDetailPaths,
  type SessionCheckout,
} from "./edited-files";

const roots: Array<string> = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Makes a directory whose own path has no symbolic link in it, because macOS puts `/tmp` behind one. */
const createRoot = (): string => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), "hercule-edited-")));
  roots.push(made);
  return made;
};

/** Returns only the files of a conversion. */
const listFiles = (...args: Parameters<typeof convertEditedFiles>) =>
  convertEditedFiles(...args).files;

/** Returns true when the temporary directory's filesystem treats `A` and `a` as one name. */
const isCaseInsensitive = (root: string): boolean => {
  writeFileSync(join(root, "Probe"), "");
  return existsSync(join(root, "probe"));
};

const REPO = "repo-resource";

/** A checkout of `resourceId` at `path`, as the workspace registry records one. */
const checkoutAt = (resourceId: string, path: string): RegisteredCheckout => ({
  checkoutId: `${resourceId}-checkout`,
  resourceId,
  remote: "github.com/acme/app",
  path,
});
const INNER = "inner-resource";

/** Builds the checkout `repo` under `root`, which holds `src/a.ts`. */
const buildRepo = (
  root: string,
): { readonly cwd: string; readonly checkouts: ReadonlyArray<SessionCheckout> } => {
  const cwd = join(root, "repo");
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "");
  return { cwd, checkouts: buildSessionCheckouts([checkoutAt(REPO, cwd)]) };
};

describe("convertEditedFiles", () => {
  it("resolves relative, normalized absolute, symlinked, and deleted paths and deduplicates in first-seen order", () => {
    const root = createRoot();
    const { cwd, checkouts } = buildRepo(root);
    const link = join(root, "link");
    symlinkSync(cwd, link);

    expect(listFiles(cwd, checkouts, ["src/a.ts"]), "relative").toEqual([
      { resourceId: REPO, path: "src/a.ts" },
    ]);
    expect(
      listFiles(cwd, checkouts, [join(cwd, "src", ".", "x", "..", "a.ts")]),
      "normalized",
    ).toEqual([{ resourceId: REPO, path: "src/a.ts" }]);
    expect(listFiles(cwd, checkouts, [join(link, "src", "a.ts")]), "via symlink").toEqual([
      { resourceId: REPO, path: "src/a.ts" },
    ]);
    expect(listFiles(link, checkouts, ["src/gone.ts"]), "deleted file").toEqual([
      { resourceId: REPO, path: "src/gone.ts" },
    ]);
    expect(listFiles(cwd, checkouts, ["removed/dir/gone.ts"]), "deleted dir").toEqual([
      { resourceId: REPO, path: "removed/dir/gone.ts" },
    ]);
    expect(
      listFiles(cwd, checkouts, ["b.ts", "src/a.ts", join(cwd, "b.ts"), "./src/a.ts"]),
      "dedup order",
    ).toEqual([
      { resourceId: REPO, path: "b.ts" },
      { resourceId: REPO, path: "src/a.ts" },
    ]);

    const linkedCheckouts = buildSessionCheckouts([checkoutAt(REPO, link)]);
    expect(
      listFiles(link, linkedCheckouts, [join(cwd, "src", "a.ts")]),
      "registered via link abs",
    ).toEqual([{ resourceId: REPO, path: "src/a.ts" }]);
    expect(listFiles(link, linkedCheckouts, ["src/a.ts"]), "registered via link rel").toEqual([
      { resourceId: REPO, path: "src/a.ts" },
    ]);
  });

  it("matches the longest nested checkout consistently across real and symlinked paths", () => {
    const root = createRoot();
    const { cwd } = buildRepo(root);
    writeFileSync(join(cwd, "src", "index.ts"), "");
    const inner = join(cwd, "src");

    const plainCheckouts = buildSessionCheckouts([checkoutAt(REPO, cwd), checkoutAt(INNER, inner)]);
    expect(listFiles(cwd, plainCheckouts, ["src/a.ts", "other.ts"]), "nested").toEqual([
      { resourceId: INNER, path: "a.ts" },
      { resourceId: REPO, path: "other.ts" },
    ]);

    const longLink = join(root, "a-long-link-name-that-is-longer-than-the-real-path");
    symlinkSync(cwd, longLink);
    const mixedCheckouts = buildSessionCheckouts([
      checkoutAt(REPO, longLink),
      checkoutAt(INNER, inner),
    ]);
    const expected = [{ resourceId: INNER, path: "index.ts" }];
    expect(listFiles(longLink, mixedCheckouts, ["src/index.ts"]), "link rel").toEqual(expected);
    expect(listFiles(longLink, mixedCheckouts, [join(cwd, "src", "index.ts")]), "real abs").toEqual(
      expected,
    );
    expect(
      listFiles(longLink, mixedCheckouts, [join(longLink, "src", "index.ts")]),
      "link abs",
    ).toEqual(expected);
  });

  it("drops outside, escaping, sibling-prefix, root, control/bidi, over-length, and checkout-less paths", () => {
    const root = createRoot();
    const { cwd, checkouts } = buildRepo(root);
    const exact = "a".repeat(1024);

    expect(
      listFiles(cwd, checkouts, [
        join(root, "other", "a.ts"),
        "/etc/hosts",
        "../outside.ts",
        "src/../../outside.ts",
        `${cwd}-other/a.ts`,
        ".",
        cwd,
        "src/a\nb.ts",
        "src/a\u0000.ts",
        "a\u202eb.ts",
        "a\u0085b.ts",
        "a\u2028b.ts",
        "a".repeat(1025),
        exact,
      ]),
    ).toEqual([{ resourceId: REPO, path: exact }]);

    expect(listFiles("/scratch", [], ["a.ts"]), "no checkouts").toEqual([]);
  });

  it("maps case variants of one file to one key on a case-insensitive filesystem", (context) => {
    const root = createRoot();
    if (!isCaseInsensitive(root)) context.skip();
    const { cwd, checkouts } = buildRepo(root);
    writeFileSync(join(cwd, "README.md"), "");
    expect(listFiles(cwd, checkouts, ["README.md", "readme.md", join(cwd, "ReadMe.MD")])).toEqual([
      { resourceId: REPO, path: "README.md" },
    ]);
  });

  it("enforces the 256-file cap and examination budget and reports unchecked counts", () => {
    const { cwd, checkouts } = buildRepo(createRoot());

    expect(convertEditedFiles(cwd, checkouts, ["a.ts", "a.ts"]), "within budget").toEqual({
      files: [{ resourceId: REPO, path: "a.ts" }],
      unchecked: 0,
    });

    const paths = Array.from({ length: 300 }, (_, index) => `gen/${index}.ts`);
    const capped = convertEditedFiles(cwd, checkouts, [...paths, ...paths]);
    expect(capped.files, "capped files").toHaveLength(256);
    expect(capped.unchecked, "capped unchecked").toBe(44);

    const outside = Array.from({ length: 2000 }, (_, index) => `/elsewhere/${index}.ts`);
    const flooded = convertEditedFiles(cwd, checkouts, [...outside, "a.ts"]);
    expect(flooded.files, "flooded files").toEqual([]);
    expect(flooded.unchecked, "flooded unchecked").toBe(2001 - 256 * 4);
  });
});

describe("readDetailPaths", () => {
  it("extracts string path/paths and ignores non-string or malformed detail shapes", () => {
    expect(readDetailPaths({ path: "a.ts", paths: ["b.ts", 3, null, "c.ts"] })).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
    ]);
    expect(readDetailPaths(undefined)).toEqual([]);
    expect(readDetailPaths("a.ts")).toEqual([]);
    expect(readDetailPaths({ path: 1, paths: "b.ts" })).toEqual([]);
  });
});
