import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRendererFileTable, findRendererFile, type RendererFileTable } from "./renderer-files";

// A scratch folder laid out like the renderer's build, next to files a
// request must never reach: one outside the build, and links pointing out.
let scratch: string;
let build: string;
let table: RendererFileTable;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "hercule-desktop-renderer-files-"));
  build = join(scratch, "renderer");
  mkdirSync(join(build, "assets"), { recursive: true });
  writeFileSync(join(build, "index.html"), "<!doctype html>");
  writeFileSync(join(build, "theme-init.js"), "");
  writeFileSync(join(build, "assets", "index-D6RJyTLH.js"), "");
  writeFileSync(join(build, "assets", "index-DcKzHjTh.css"), "");
  writeFileSync(join(build, "assets", "bricolage-grotesque-latin-C5Lc8Qmc.woff2"), "");
  writeFileSync(join(build, "notes.txt"), "");
  mkdirSync(join(build, "folder.js"));
  writeFileSync(join(scratch, "secret.js"), "");
  mkdirSync(join(scratch, "elsewhere"));
  writeFileSync(join(scratch, "elsewhere", "app.js"), "");
  symlinkSync(join(scratch, "secret.js"), join(build, "link.js"));
  symlinkSync(join(scratch, "elsewhere"), join(build, "linked"));
  table = buildRendererFileTable(build);
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

describe("buildRendererFileTable", () => {
  it("lists the build's files of the kinds it serves, and no link", () => {
    expect([...table.keys()].sort()).toEqual([
      "/assets/bricolage-grotesque-latin-C5Lc8Qmc.woff2",
      "/assets/index-D6RJyTLH.js",
      "/assets/index-DcKzHjTh.css",
      "/index.html",
      "/theme-init.js",
    ]);
  });
});

describe("findRendererFile", () => {
  it("serves allowed build files with expected content types", () => {
    const served: ReadonlyArray<readonly [string, string, string]> = [
      ["app://hercule/", "index.html", "text/html; charset=utf-8"],
      ["app://hercule/index.html", "index.html", "text/html; charset=utf-8"],
      ["app://hercule/theme-init.js", "theme-init.js", "text/javascript; charset=utf-8"],
      [
        "app://hercule/assets/index-D6RJyTLH.js?import",
        "assets/index-D6RJyTLH.js",
        "text/javascript; charset=utf-8",
      ],
      [
        "app://hercule/assets/index-DcKzHjTh.css",
        "assets/index-DcKzHjTh.css",
        "text/css; charset=utf-8",
      ],
      [
        "app://hercule/assets/bricolage-grotesque-latin-C5Lc8Qmc.woff2",
        "assets/bricolage-grotesque-latin-C5Lc8Qmc.woff2",
        "font/woff2",
      ],
    ];
    for (const [url, file, contentType] of served) {
      expect(findRendererFile(table, url), url).toEqual({ path: join(build, file), contentType });
    }
  });

  it("answers null (404) for foreign origins, traversal/encoding tricks, symlinks, folders, and unlisted files", () => {
    const rejected = [
      "app://elsewhere/index.html",
      "file:///etc/passwd",
      "app://hercule/assets/missing.js",
      "app://hercule/assets",
      "app://hercule/folder.js",
      "app://hercule/assets/",
      "app://hercule/notes.txt",
      "app://hercule/index.html/x.js",
      "app://hercule/assets/../../secret.js",
      "app://hercule/%2e%2e/secret.js",
      "app://hercule/..%2fsecret.js",
      "app://hercule/assets/%2e%2e%2f%2e%2e%2fsecret.js",
      "app://hercule/%252e%252e/secret.js",
      "app://hercule/..\\secret.js",
      "app://hercule/..%5csecret.js",
      "app://hercule/index.html%00.js",
      "app://hercule//etc/passwd.js",
      "app://hercule/link.js",
      "app://hercule/linked/app.js",
    ];
    for (const url of rejected) {
      expect(findRendererFile(table, url), url).toBeNull();
    }
  });
});
