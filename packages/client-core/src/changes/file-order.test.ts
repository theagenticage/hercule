/** Tests the order Changed Files are drawn in and which start folded: `orderChangedFiles` and `startsFolded`. */
import { describe, expect, it } from "vitest";
import type { ChangedFile } from "@hercule/contract";
import { orderChangedFiles, startsFolded } from "./file-order";

const buildFile = (path: string, additions = 1, deletions = 0): ChangedFile => ({
  path,
  previousPath: null,
  change: "modified",
  additions,
  deletions,
  binary: false,
  revision: `r-${path}`,
});

describe("orderChangedFiles", () => {
  it("orders by path by code unit, whatever the order it was given, and leaves the input as it was", () => {
    const files = [buildFile("src/b.ts"), buildFile("README.md"), buildFile("src/a.ts")];
    expect(orderChangedFiles(files).map((file) => file.path)).toEqual([
      "README.md",
      "src/a.ts",
      "src/b.ts",
    ]);
    expect(files[0]!.path).toBe("src/b.ts");
  });
});

describe("startsFolded", () => {
  it("folds a file over 400 changed lines, and leaves one of exactly 400 open", () => {
    expect(startsFolded(buildFile("src/big.ts", 300, 101))).toBe(true);
    expect(startsFolded(buildFile("src/edge.ts", 300, 100))).toBe(false);
  });

  it("folds lockfiles and generated or minified files, in any folder", () => {
    for (const path of [
      "pnpm-lock.yaml",
      "web/package-lock.json",
      "yarn.lock",
      "crates/Cargo.lock",
      "go.sum",
      "apps/web/src/routeTree.gen.ts",
      "api/schema.generated.ts",
      "public/app.min.js",
    ]) {
      expect(startsFolded(buildFile(path)), path).toBe(true);
    }
  });

  it("leaves an ordinary file open, even one whose folder looks generated", () => {
    expect(startsFolded(buildFile("src/checkout/payment.ts"))).toBe(false);
    expect(startsFolded(buildFile("dist.min.js/index.ts"))).toBe(false);
    expect(startsFolded(buildFile("docs/lockfile.md"))).toBe(false);
  });
});
