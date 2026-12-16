import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listBundleFiles, WebBundleLayoutError } from "./gen-web-bundle";

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** Writes a web build folder holding `files`, paths relative to the folder, and returns its path. */
const createBuild = (files: ReadonlyArray<string>): string => {
  const folder = mkdtempSync(join(tmpdir(), "hercule-gen-web-bundle-"));
  folders.push(folder);
  for (const file of files) {
    mkdirSync(dirname(join(folder, file)), { recursive: true });
    writeFileSync(join(folder, file), "");
  }
  return folder;
};

/** The layout `vite build` writes for the web app today. */
const VITE_LAYOUT = [
  "index.html",
  "theme-init.js",
  "assets/index-Dk3x9a.js",
  "assets/index-B1c2d3.css",
  "assets/inter-latin-400-normal-a1b2.woff2",
];

describe("listBundleFiles", () => {
  it("lists every file of the layout Vite writes, as sorted URL paths", () => {
    expect(listBundleFiles(createBuild(VITE_LAYOUT))).toEqual([
      "/assets/index-B1c2d3.css",
      "/assets/index-Dk3x9a.js",
      "/assets/inter-latin-400-normal-a1b2.woff2",
      "/index.html",
      "/theme-init.js",
    ]);
  });

  it("returns no files when there is no build, so the controller serves the API alone", () => {
    expect(listBundleFiles(join(tmpdir(), "hercule-gen-web-bundle-missing"))).toEqual([]);
  });

  it.each([
    ["a source map beside its chunk", "assets/index-Dk3x9a.js.map", "/assets/index-Dk3x9a.js.map"],
    ["a dotfile at the top", ".DS_Store", "/.DS_Store"],
    ["a dotfile under assets/", "assets/.gitkeep", "/assets/.gitkeep"],
    ["a file in a dot folder", ".vite/manifest.json", "/.vite/manifest.json"],
    ["a folder other than assets/", "images/logo.png", "/images/logo.png"],
    ["a top-level file the app does not load", "robots.txt", "/robots.txt"],
  ])("refuses %s, naming it", (_case, file, urlPath) => {
    const build = createBuild([...VITE_LAYOUT, file]);
    expect(() => listBundleFiles(build)).toThrow(WebBundleLayoutError);
    expect(() => listBundleFiles(build)).toThrow(`\n  ${urlPath}\n`);
  });

  it("names every refused file, not only the first", () => {
    const build = createBuild([...VITE_LAYOUT, "assets/a.js.map", "notes.txt"]);
    expect(() => listBundleFiles(build)).toThrow(/\n {2}\/assets\/a\.js\.map\n {2}\/notes\.txt\n/);
  });
});
