/**
 * Tests the web bundle served on the same socket as the API: what a browser
 * gets for a page, for a fingerprinted file, and for anything else.
 *
 * The bundle here is a temporary directory rather than `vite build`'s output,
 * so the test controls exactly what is in it (one page, one fingerprinted
 * file) and needs no build to run. `e2e/web.test.ts` checks that the binary
 * embeds the real bundle.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Effect } from "effect";
import { webBundle } from "./server";
import { CONTENT_SECURITY_POLICY, type WebBundle } from "./static";
import { withServer } from "./testing";

const INDEX = '<!doctype html>\n<html><body><div id="root"></div></body></html>\n';
const CHUNK = "export const hercule = 1;\n";
const CHUNK_PATH = "/assets/index-CFSymTrk.js";

const directory = mkdtempSync(join(tmpdir(), "hercule-bundle-"));
mkdirSync(join(directory, "assets"));
writeFileSync(join(directory, "index.html"), INDEX);
writeFileSync(join(directory, CHUNK_PATH.slice(1)), CHUNK);

const bundle: WebBundle = {
  index: join(directory, "index.html"),
  files: new Map([
    ["/index.html", join(directory, "index.html")],
    [CHUNK_PATH, join(directory, CHUNK_PATH.slice(1))],
  ]),
};

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

/** Runs `body` against a controller serving the test bundle; every request here is a browser's. */
const withBundle = (body: (base: string) => Promise<void>): Promise<void> =>
  withServer(async ({ base }) => body(base), { bundle });

describe("with a web bundle", () => {
  it("serves index.html for root, deep links, setup, and HEAD; rejects non-GET/HEAD; serves fingerprinted assets with CSP and nosniff; keeps API routes", async () => {
    await withBundle(async (base) => {
      // Root page
      const root = await fetch(`${base}/`);
      expect(root.status, "root status").toBe(200);
      expect(root.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(root.headers.get("cache-control")).toBe("no-cache");
      expect(await root.text()).toBe(INDEX);

      // Deep link
      const settings = await fetch(`${base}/settings/profile`);
      expect(settings.status, "deep link status").toBe(200);
      expect(settings.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await settings.text()).toBe(INDEX);

      // Setup link before setup completes
      const setupLink = await fetch(`${base}/setup?token=a-setup-token`);
      expect(setupLink.status, "setup link status").toBe(200);
      expect(await setupLink.text()).toBe(INDEX);

      // HEAD returns headers and no body
      const head = await fetch(`${base}/`, { method: "HEAD" });
      expect(head.status, "HEAD status").toBe(200);
      expect(head.headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(await head.text()).toBe("");

      // Non-GET/HEAD on page path returns 404 envelope
      const postPage = await fetch(`${base}/settings/profile`, { method: "POST" });
      expect(postPage.status, "POST page status").toBe(404);
      expect(await postPage.json()).toMatchObject({ error: { code: "not_found" } });

      // Fingerprinted asset
      const chunk = await fetch(`${base}${CHUNK_PATH}`);
      expect(chunk.status, "chunk status").toBe(200);
      expect(chunk.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      expect(chunk.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await chunk.text()).toBe(CHUNK);

      // Missing fingerprinted asset returns 404, not index.html
      const missingChunk = await fetch(`${base}/assets/index-gone.js`);
      expect(missingChunk.status, "missing chunk status").toBe(404);
      expect(await missingChunk.json()).toMatchObject({ error: { code: "not_found" } });

      // CSP and X-Content-Type-Options on both page and chunk
      expect(root.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(chunk.headers.get("content-security-policy")).toBe(CONTENT_SECURITY_POLICY);
      expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self' 'wasm-unsafe-eval';");
      expect(CONTENT_SECURITY_POLICY).not.toContain("'unsafe-eval'");
      expect(
        CONTENT_SECURITY_POLICY.split("; ").filter((directive) =>
          directive.includes("unsafe-inline"),
        ),
      ).toEqual(["style-src 'self' 'unsafe-inline'"]);
      expect(CONTENT_SECURITY_POLICY).toContain(
        "connect-src 'self' http://127.0.0.1:4939 http://127.0.0.1:4940",
      );
      expect(CONTENT_SECURITY_POLICY).toContain("http://127.0.0.1:4948;");
      expect(CONTENT_SECURITY_POLICY).not.toContain("127.0.0.1:*");
      expect(root.headers.get("x-content-type-options")).toBe("nosniff");
      expect(chunk.headers.get("x-content-type-options")).toBe("nosniff");

      // API beside the bundle: unknown API path gets envelope, known API works
      const nope = await fetch(`${base}/api/v1/nope`);
      expect(nope.status, "unknown API status").toBe(404);
      expect(nope.headers.get("content-type")).toContain("application/json");
      expect(await nope.json()).toEqual({
        error: { code: "not_found", message: expect.any(String) as string },
      });

      const apiSetup = await fetch(`${base}/api/v1/setup`);
      expect(apiSetup.status, "API setup status").toBe(200);
      expect(await apiSetup.json()).toEqual({ complete: false });
    });
  });
});

describe("without a bundle", () => {
  it("returns 404 for every non-API path, like a checkout that was never built", async () => {
    await withServer(async ({ base }) => {
      const response = await fetch(`${base}/settings/profile`);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
    });
  });
});

describe("a generated bundle a test runner cannot evaluate", () => {
  it("is treated as no bundle rather than as a failure to start", async () => {
    // `./bundle.ts` refers to build output through Bun's own import
    // attributes, so this test runner cannot load it, whether or not a build
    // has run. That is the same as a stale bundle, tested here through the
    // effect the listener uses.
    expect(await Effect.runPromise(webBundle)).toBeUndefined();
  });
});
